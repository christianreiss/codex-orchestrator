package housekeeping

import (
	"context"
	"encoding/json"
	"errors"
	"io/fs"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"time"

	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/ipc"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/sessionguard"
	"github.com/google/uuid"
)

// Claude housekeeping works beside running sessions:
//
//  1. Pick idle, unprotected sessions that no running process has open.
//  2. Set them aside: move them into .cxx-housekeeping/quarantine.
//  3. Wait, then look again. A session that was opened, changed or newly
//     protected meanwhile moves back, byte for byte.
//  4. Delete the rest and its index entries.
//
// A crash in step 2 or 3 is undone by the next run, a crash in step 4 is
// finished by it. No launch is refused, neither locally nor on the server: a
// session gains a fleet binding from a process that has it open, or from new
// work for the address it is the last session of (a message, wake or
// watchdog), and step 3 asks for both again. A resume is fenced
// (claude_resume.go): a clx launch, and the host's message and wake
// deliveries, daemon operations and reboot continuations before they look
// for the transcript (agentbus). It waits while its session is set aside, and
// one that starts after step 3 either keeps its session or, once the deletion
// is decided, waits for it to end. Work that resumes a session only after
// that finds it gone and is settled dead (native_transcript_missing).

const (
	claudeSettle   = 20 * time.Second
	claudeIdentify = 15 * time.Second
)

type asideFile struct {
	Path     string    `json:"path"` // relative to the native home
	Size     int64     `json:"size"`
	Modified time.Time `json:"modified"`
}

// asideSession is one project folder's copy of a session. A session in
// several folders has one entry per folder; the first one carries the places
// outside projects/ and their bytes, the others are marked NoExtras.
type asideSession struct {
	ID       string      `json:"id"`
	Project  string      `json:"project"`
	Bytes    int64       `json:"bytes"`
	Files    []asideFile `json:"files"`
	NoExtras bool        `json:"no_extras,omitempty"`
}
type aside struct {
	Version  int            `json:"version"`
	Token    string         `json:"token"`
	Deleting bool           `json:"deleting"`
	Sessions []asideSession `json:"sessions"`
}

func asidePath(root string) string { return filepath.Join(root, ".cxx-housekeeping", "aside.json") }

func readAside(root string) (*aside, error) {
	raw, err := os.ReadFile(asidePath(root))
	if err != nil {
		return nil, err
	}
	var a aside
	if err = json.Unmarshal(raw, &a); err != nil {
		return nil, err
	}
	if a.Version != 1 || !uuidRE.MatchString(a.Token) {
		return nil, errors.New("invalid Claude housekeeping record")
	}
	for _, s := range a.Sessions {
		if !uuidRE.MatchString(s.ID) || s.Project == "" || s.Project == "." || s.Project == ".." || strings.ContainsRune(s.Project, filepath.Separator) {
			return nil, errors.New("invalid Claude housekeeping record")
		}
	}
	return &a, nil
}

func (a *aside) quarantine(root string) string {
	return filepath.Join(root, ".cxx-housekeeping", "quarantine", a.Token)
}

// parts are the transcript, the folder with subagents and tool results, and
// the session's other places (claudeExtraParts, its todo lists). The todo
// lists come from the record, so a run restores exactly what it moved.
func (s asideSession) parts() []string {
	base := filepath.Join("projects", s.Project, s.ID)
	parts := []string{base + ".jsonl", base}
	if s.NoExtras {
		return parts
	}
	parts = append(parts, claudeExtraParts(s.ID)...)
	for _, f := range s.Files {
		if filepath.Dir(f.Path) == "todos" && claudeTodo(filepath.Base(f.Path), s.ID) {
			parts = append(parts, f.Path)
		}
	}
	return parts
}

func runClaude(ctx context.Context, o Options, r Result) (Result, error) {
	if o.Settle == 0 {
		o.Settle = claudeSettle
	}
	if o.Identify == 0 {
		o.Identify = claudeIdentify
	}
	if _, err := os.Lstat(asidePath(o.Root)); err == nil {
		r.Outcome = "recovery_required"
		if o.DryRun {
			r.Reason = "run housekeeping without --dry-run to finish an interrupted run"
			return r, nil
		}
		if err = recoverAside(ctx, o.Root, &r); err != nil {
			return r, err
		}
		r.Outcome = "recovered"
		return r, nil
	} else if !os.IsNotExist(err) {
		return r, err
	}
	if o.Automatic && o.Now.Sub(lastRun(o.Root)) < 24*time.Hour {
		r.Outcome = "not_due"
		return r, nil
	}
	p, err := o.Server.Inspect(ctx)
	if err != nil {
		r.Outcome, r.Reason = "skipped", "protection_unavailable"
		return r, err
	}
	r.Policy = p.Policy
	if err = p.Policy.validate(); err != nil {
		return r, err
	}
	if err = preflightIndexes(o.Root, o.Engine); err != nil {
		r.Outcome, r.Reason = "skipped", "unsupported_native_index"
		return r, err
	}
	sessions, err := scanBesideSessions(o.Root)
	if err != nil {
		return r, err
	}
	if o.DryRun {
		o.Identify = 0
	}
	live, err := o.identifiedLive(ctx)
	if err != nil {
		return r, err
	}
	if sessions, err = protectClaude(o.Root, sessions, p.IDs, live); err != nil {
		return r, err
	}
	chosen, total, n := selectSessions(sessions, p.Policy, o.Now)
	r.BytesBefore, r.BytesAfter, r.Protected, r.Candidates = total, total, n, len(chosen)
	r.Held = holds(sessions, chosen, p.Policy, o.Now)
	for _, s := range chosen {
		r.IDs = append(r.IDs, s.ID)
		r.CandidateBytes += s.Bytes
	}
	if o.DryRun {
		r.Outcome = "dry_run"
		if len(live.unknown) > 0 {
			r.Reason = "native_session_unidentified; deletion deferred"
			r.Detail = strings.Join(live.unknown, ", ")
		}
		return r, nil
	}
	if !p.Policy.Enabled {
		r.Outcome = "disabled"
		return r, nil
	}
	if len(chosen) > 0 {
		if len(live.unknown) > 0 {
			return unidentified(r, live), nil
		}
		a := &aside{Version: 1, Token: uuid.NewString()}
		for _, s := range chosen {
			a.Sessions = append(a.Sessions, newAsideSessions(o.Root, s)...)
		}
		if err = writeJSON(asidePath(o.Root), a); err != nil {
			return r, err
		}
		if err = a.spareFenced(o.Root); err != nil {
			return r, errors.Join(err, os.Remove(asidePath(o.Root)))
		}
		if len(a.Sessions) == 0 {
			return complete(ctx, o, r)
		}
		keep, err := a.settle(ctx, o, p.Policy, &r)
		if err != nil || r.Outcome == "skipped" {
			return r, errors.Join(err, a.undo(o.Root))
		}
		// From here to the end of the deletion a resume of these sessions waits;
		// one that took its fence first keeps its session (claude_resume.go).
		fences, err := fenceDeletions(o.Root, a.Sessions, keep)
		defer func() {
			for _, fence := range fences {
				_ = fence.Release()
			}
		}()
		if err != nil {
			return r, errors.Join(err, a.undo(o.Root))
		}
		// Move back what must stay while the record still says "undo", so a
		// crash in between restores rather than deletes.
		var gone []asideSession
		for _, s := range a.Sessions {
			if !keep[s.ID] {
				gone = append(gone, s)
				continue
			}
			if err = a.restore(o.Root, s); err != nil {
				return r, err
			}
		}
		a.Sessions, a.Deleting = gone, true
		if err = writeJSON(asidePath(o.Root), a); err != nil {
			return r, err
		}
		if err = a.finish(ctx, o.Root, &r); err != nil {
			return r, err
		}
		// Still held: a waiting resume opens the path again (ipc) and finds no session.
		for _, s := range gone {
			_ = os.Remove(resumeLockPath(o.Root, strings.ToLower(s.ID)))
		}
		r.BytesAfter = total - r.FreedBytes
	}
	return complete(ctx, o, r)
}

func unidentified(r Result, live liveSessions) Result {
	r.Outcome, r.Reason = "skipped", "native_session_unidentified"
	r.Detail = strings.Join(live.unknown, ", ")
	return r
}

// scanBesideSessions repeats a scan that lost a race against a running session
// replacing or removing one of its files.
func scanBesideSessions(root string) (sessions []session, err error) {
	for range 3 {
		if sessions, err = scan(root, "claude"); !errors.Is(err, fs.ErrNotExist) {
			break
		}
	}
	return sessions, err
}

func protectClaude(root string, sessions []session, remote []string, live liveSessions) ([]session, error) {
	sessions, err := protect(root, sessions, remote)
	if err != nil {
		return nil, err
	}
	jobs, err := claudeJobs(root)
	if err != nil {
		return nil, err
	}
	for i := range sessions {
		id := strings.ToLower(sessions[i].ID)
		switch {
		case live.ids[id]:
			sessions[i].Protected, sessions[i].Reason = true, "open_in_running_process"
		case jobs[id] && !sessions[i].Protected:
			sessions[i].Protected, sessions[i].Reason = true, "background_job"
		}
	}
	return sessions, nil
}

// newAsideSessions records a session per project folder it is in (scan
// merges the copies of one id).
func newAsideSessions(root string, s session) []asideSession {
	var out, extras []asideSession
	at := map[string]int{}
	for _, f := range s.Files {
		rel, _ := filepath.Rel(root, f.Path)
		file := asideFile{Path: rel, Size: f.Size, Modified: f.Modified}
		dirs := strings.Split(rel, string(filepath.Separator))
		if len(dirs) < 3 || dirs[0] != "projects" {
			extras = append(extras, asideSession{Bytes: f.Size, Files: []asideFile{file}})
			continue
		}
		i, ok := at[dirs[1]]
		if !ok {
			i = len(out)
			at[dirs[1]] = i
			out = append(out, asideSession{ID: s.ID, Project: dirs[1], NoExtras: i > 0})
		}
		out[i].Files = append(out[i].Files, file)
		out[i].Bytes += f.Size
	}
	// scan puts a transcript first, so there is a first folder.
	for _, e := range extras {
		out[0].Files = append(out[0].Files, e.Files...)
		out[0].Bytes += e.Bytes
	}
	return out
}

// settle moves the sessions away, waits and returns those that must move back.
// On an error, or when the run has to be skipped, all of them must.
func (a *aside) settle(ctx context.Context, o Options, policy Policy, r *Result) (map[string]bool, error) {
	if err := a.move(o.Root); err != nil {
		return nil, err
	}
	if o.setAside != nil {
		o.setAside()
	}
	if err := pause(ctx, o.Settle); err != nil {
		return nil, err
	}
	p, err := o.Server.Inspect(ctx)
	if err != nil {
		r.Outcome, r.Reason = "skipped", "protection_unavailable"
		return nil, err
	}
	p.Policy.Source = policy.Source
	if p.Policy != policy {
		r.Outcome, r.Reason = "skipped", "policy_changed"
		return nil, nil
	}
	live, err := o.identifiedLive(ctx)
	if err != nil {
		return nil, err
	}
	if len(live.unknown) > 0 {
		*r = unidentified(*r, live)
		return nil, nil
	}
	moved := make([]session, len(a.Sessions))
	for i, s := range a.Sessions {
		moved[i] = session{ID: s.ID}
	}
	if moved, err = protectClaude(o.Root, moved, p.IDs, live); err != nil {
		return nil, err
	}
	keep := map[string]bool{}
	for i, s := range a.Sessions {
		same, err := a.unchanged(o.Root, s)
		if err != nil {
			return nil, err
		}
		// Copies of one session move back together.
		keep[s.ID] = keep[s.ID] || moved[i].Protected || !same
	}
	return keep, nil
}

func (a *aside) move(root string) error {
	for _, s := range a.Sessions {
		for _, part := range usableClaudeParts(root, s.parts()) {
			from, to := filepath.Join(root, part), filepath.Join(a.quarantine(root), part)
			if _, err := os.Lstat(from); os.IsNotExist(err) {
				continue
			}
			if err := safePath(root, from); err != nil {
				return err
			}
			if err := ensureRealDir(root, filepath.Dir(to)); err != nil {
				return err
			}
			if err := os.Rename(from, to); err != nil {
				return err
			}
		}
	}
	return nil
}

// unchanged reports whether a session set aside is exactly the one selected
// and nothing has been written in its old place.
func (a *aside) unchanged(root string, s asideSession) (bool, error) {
	want := map[string]asideFile{}
	for _, f := range s.Files {
		want[f.Path] = f
	}
	same := true
	for _, part := range usableClaudeParts(root, s.parts()) {
		if _, err := os.Lstat(filepath.Join(root, part)); err == nil {
			return false, nil
		} else if !os.IsNotExist(err) {
			return false, err
		}
		err := filepath.WalkDir(filepath.Join(a.quarantine(root), part), func(path string, d fs.DirEntry, err error) error {
			if err != nil || d.IsDir() {
				return err
			}
			st, err := d.Info()
			if err != nil {
				return err
			}
			rel, err := filepath.Rel(a.quarantine(root), path)
			if err != nil {
				return err
			}
			f, ok := want[rel]
			same = same && ok && st.Mode().IsRegular() && st.Size() == f.Size && st.ModTime().Equal(f.Modified)
			delete(want, rel)
			return nil
		})
		if err != nil && !os.IsNotExist(err) {
			return false, err
		}
	}
	return same && len(want) == 0, nil
}

// undo moves every session back and forgets the run.
func (a *aside) undo(root string) error {
	for _, s := range a.Sessions {
		if err := a.restore(root, s); err != nil {
			return err
		}
	}
	return os.Remove(asidePath(root))
}

// restore moves one session back. It never replaces a file: where a process
// wrote a new one meanwhile, the original stays in quarantine and a receipt
// names it.
func (a *aside) restore(root string, s asideSession) error {
	quarantine := a.quarantine(root)
	var retained []string
	for _, part := range s.parts() {
		top := filepath.Join(quarantine, part)
		if _, err := os.Lstat(top); os.IsNotExist(err) {
			continue
		}
		if err := safePath(root, top); err != nil {
			return err
		}
		var dirs []string
		err := filepath.WalkDir(top, func(from string, d fs.DirEntry, err error) error {
			if err != nil {
				return err
			}
			rel, err := filepath.Rel(quarantine, from)
			if err != nil {
				return err
			}
			to := filepath.Join(root, rel)
			if d.IsDir() {
				dirs = append(dirs, from)
				return ensureRealDir(root, to)
			}
			if err = ensureRealDir(root, filepath.Dir(to)); err != nil {
				return err
			}
			moved, err := moveNoReplace(from, to)
			if err == nil && !moved {
				retained = append(retained, from)
			}
			return err
		})
		if err != nil {
			return err
		}
		for i := len(dirs) - 1; i >= 0; i-- {
			_ = os.Remove(dirs[i]) // only empty ones go
		}
		removeEmptyParents(root, filepath.Dir(top))
	}
	if len(retained) == 0 {
		return nil
	}
	receipts := filepath.Join(root, ".cxx-housekeeping", "recovered")
	if err := ensureRealDir(root, receipts); err != nil {
		return err
	}
	// A session in several project folders restores each copy on its own:
	// the receipt of the session keeps what every one of them retained.
	path := filepath.Join(receipts, a.Token+"-"+s.ID+".json")
	var earlier struct {
		Copies []string `json:"retained_copies"`
	}
	if raw, err := os.ReadFile(path); err == nil {
		if err = json.Unmarshal(raw, &earlier); err != nil {
			return err
		}
	} else if !os.IsNotExist(err) {
		return err
	}
	for _, kept := range retained {
		if !slices.Contains(earlier.Copies, kept) {
			earlier.Copies = append(earlier.Copies, kept)
		}
	}
	return writeJSON(path, map[string]any{"token": a.Token, "retained_copies": earlier.Copies})
}

// moveNoReplace moves a file unless another one took its place. A hard link is
// the atomic way; a file system without links gets a checked rename.
func moveNoReplace(from, to string) (bool, error) {
	if err := os.Link(from, to); err != nil {
		existing, statErr := os.Lstat(to)
		if os.IsNotExist(statErr) {
			return true, os.Rename(from, to)
		}
		if statErr != nil {
			return false, statErr
		}
		original, statErr := os.Lstat(from)
		if statErr != nil {
			return false, statErr
		}
		if !os.SameFile(existing, original) {
			return false, nil
		}
	}
	return true, os.Remove(from)
}

// finish deletes the sessions that stayed aside. Repeating it is harmless.
func (a *aside) finish(ctx context.Context, root string, r *Result) error {
	ids := map[string]bool{}
	for _, s := range a.Sessions {
		if !ids[s.ID] {
			r.Deleted++ // a session, however many folders it was in
		}
		ids[s.ID] = true
		for _, part := range s.parts() {
			top := filepath.Join(a.quarantine(root), part)
			if _, err := os.Lstat(top); os.IsNotExist(err) {
				continue
			}
			if err := safePath(root, top); err != nil {
				return err
			}
			if err := os.RemoveAll(top); err != nil {
				return err
			}
			removeEmptyParents(root, filepath.Dir(top))
		}
		r.FreedBytes += s.Bytes
	}
	if len(ids) > 0 {
		if err := cleanClaudeIndexes(ctx, root, ids); err != nil {
			return err
		}
	}
	return os.Remove(asidePath(root))
}

func recoverAside(ctx context.Context, root string, r *Result) error {
	a, err := readAside(root)
	if err != nil {
		return err
	}
	if a.Deleting {
		return a.finish(ctx, root, r)
	}
	return a.undo(root)
}

// RestoreAside ends an interrupted Claude run without the server: sessions
// still set aside move back. It is for callers after which no housekeeping
// run follows (uninstall, housekeeping switched off), and for a resume that
// finds its session set aside by a run that died (HoldClaudeResume). It
// fails while a run holds pins.lock.
func RestoreAside(ctx context.Context, root string) error {
	if _, err := os.Lstat(asidePath(root)); os.IsNotExist(err) {
		return nil
	}
	lock, err := sessionguard.LaunchAt(root)
	if err != nil {
		return err
	}
	defer lock.Release()
	pins, err := ipc.TryAcquireExclusivePath(filepath.Join(root, ".cxx-housekeeping", "pins.lock"))
	if err != nil {
		return err
	}
	defer pins.Release()
	err = recoverAside(ctx, root, &Result{})
	if os.IsNotExist(err) {
		return nil // another run ended it first
	}
	return err
}
