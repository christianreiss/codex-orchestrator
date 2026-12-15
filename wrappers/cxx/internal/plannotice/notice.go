// Package plannotice puts the server-rendered plan brief (PLAN/1, card #2)
// back in front of one session after it lost context or its plan changed.
//
// It runs on the sessionnotice mailbox, like authnotice and contentnotice, with
// one difference: a brief belongs to one agent address and its plan role, so
// every session has a mailbox of its own instead of one per engine home.
//
// The brief is rendered by the orchestrator, never here: cxx only stores the
// text the server sent and delivers it once per generation through the next
// prompt hook or cxx-agent tool result. A generation is the server's digest
// for a plan change, or that digest plus a context epoch after a compaction,
// resume or clear, so an unchanged plan is delivered again after context loss.
//
// Layout (read by every concurrently running cxx release, so it is frozen):
//
//	~/.cache/codex-orchestrator/plan-notices/<session>/<engine>-<scope digest>/current.json
//	                                                                          /<session>.seen
package plannotice

import (
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/posix"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/sessionnotice"
)

// Dir is the mailbox root below ~/.cache/codex-orchestrator.
const Dir = "plan-notices"

// maxBrief bounds what a session stores: the server caps a brief at 1,200
// characters, which is at most this many bytes of UTF-8.
const maxBrief = 4 * 1200

// lifetime is how long an untouched session mailbox survives Prune.
const lifetime = 7 * 24 * time.Hour

// Notice is the stored payload: the brief as the server rendered it.
type Notice struct {
	Generation string    `json:"generation"`
	Engine     string    `json:"engine"`
	UpdatedAt  time.Time `json:"updated_at"`
	// Digest is the server's plan_brief_digest of Brief.
	Digest string `json:"digest"`
	Brief  string `json:"brief"`
}

// Message is the model-facing text: one lead line, then the brief verbatim.
func (n Notice) Message() string {
	return "Your active plan, as the orchestrator renders it now (plan_next has the details):\n" + n.Brief
}

// Delivery reserves one session's pending brief while it is being written. It
// must be committed only after the output that carries it succeeded.
type Delivery = sessionnotice.Delivery[Notice]

func validSession(session string) bool {
	if len(session) == 0 || len(session) > 128 {
		return false
	}
	for _, r := range session {
		if !(r >= 'a' && r <= 'z' || r >= 'A' && r <= 'Z' || r >= '0' && r <= '9' || r == '-') {
			return false
		}
	}
	return true
}

func validDigest(digest string) bool {
	decoded, err := hex.DecodeString(digest)
	return err == nil && len(decoded) == sha256.Size && strings.ToLower(digest) == digest
}

func mailboxFor(session string) (*sessionnotice.Mailbox[Notice], error) {
	if !validSession(session) {
		return nil, errors.New("invalid plan notice session")
	}
	return &sessionnotice.Mailbox[Notice]{
		Dir:   filepath.Join(Dir, session),
		Label: "plan notice",
		Header: func(n Notice) sessionnotice.Header {
			return sessionnotice.Header{Generation: n.Generation, Engine: n.Engine, UpdatedAt: n.UpdatedAt}
		},
		Complete: func(n Notice) bool { return validDigest(n.Digest) && n.Brief != "" },
	}, nil
}

func generation(parts ...string) string {
	sum := sha256.Sum256([]byte("plan/1\n" + strings.Join(parts, "\n")))
	return hex.EncodeToString(sum[:])
}

func check(digest, brief string) error {
	if !validDigest(digest) {
		return errors.New("invalid plan brief digest")
	}
	if strings.TrimSpace(brief) == "" || len(brief) > maxBrief {
		return errors.New("invalid plan brief")
	}
	return nil
}

// Observe records the brief the server returned for this session. A digest
// the session's mailbox already holds is not published again, so the same
// plan is delivered once however often it is observed.
func Observe(engine, session, digest, brief string) error {
	if err := check(digest, brief); err != nil {
		return err
	}
	box, err := mailboxFor(session)
	if err != nil {
		return err
	}
	return box.Publish(engine, generation("observed", digest), func(previous Notice) Notice {
		if previous.Digest == digest && previous.Generation != "" {
			// Already pending or delivered under a context epoch: keep it.
			return previous
		}
		return Notice{Generation: generation("observed", digest), Engine: engine, UpdatedAt: time.Now().UTC(), Digest: digest, Brief: brief}
	})
}

// ContextLost records the brief after the session lost its context
// (compaction, resume, clear, a restart). epoch names that loss; a new epoch
// delivers the brief again even when the plan did not change.
func ContextLost(engine, session, digest, brief, epoch string) error {
	if err := check(digest, brief); err != nil {
		return err
	}
	if strings.TrimSpace(epoch) == "" {
		return errors.New("plan notice epoch missing")
	}
	box, err := mailboxFor(session)
	if err != nil {
		return err
	}
	gen := generation("context", digest, epoch)
	return box.Publish(engine, gen, func(Notice) Notice {
		return Notice{Generation: gen, Engine: engine, UpdatedAt: time.Now().UTC(), Digest: digest, Brief: brief}
	})
}

// Prepare reserves this session's pending brief, if any.
func Prepare(engine, session string) (*Delivery, error) {
	box, err := mailboxFor(session)
	if err != nil {
		return nil, err
	}
	return box.Prepare(engine, session)
}

// Prune removes session mailboxes nothing touched for a week. A session that
// is receiving its brief right now keeps its mailbox.
func Prune() error {
	home, err := os.UserHomeDir()
	if err != nil {
		return err
	}
	return pruneAt(filepath.Join(home, ".cache", "codex-orchestrator", Dir), time.Now().Add(-lifetime))
}

func pruneAt(root string, before time.Time) error {
	sessions, err := os.ReadDir(root)
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	if err != nil {
		return err
	}
	var failures []error
	for _, entry := range sessions {
		if !entry.IsDir() || !validSession(entry.Name()) {
			continue
		}
		failures = append(failures, pruneSession(filepath.Join(root, entry.Name()), before))
	}
	return errors.Join(failures...)
}

func pruneSession(dir string, before time.Time) error {
	var locks []*os.File
	defer func() {
		for _, lock := range locks {
			_ = lock.Close()
		}
	}()
	stale := true
	err := filepath.WalkDir(dir, func(path string, entry os.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if info, statErr := entry.Info(); statErr == nil && !info.ModTime().Before(before) {
			stale = false
			return filepath.SkipAll
		}
		if !entry.IsDir() && strings.HasSuffix(entry.Name(), ".delivery") {
			lock, openErr := os.OpenFile(path, os.O_RDWR, 0)
			if openErr != nil {
				return nil
			}
			locks = append(locks, lock)
			if posix.Flock(int(lock.Fd()), posix.LOCK_EX|posix.LOCK_NB) != nil {
				stale = false // being delivered right now
				return filepath.SkipAll
			}
		}
		return nil
	})
	if err != nil || !stale {
		return err
	}
	return os.RemoveAll(dir)
}
