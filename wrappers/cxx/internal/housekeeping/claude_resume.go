package housekeeping

import (
	"context"
	"errors"
	"path/filepath"
	"slices"
	"strings"
	"time"

	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/ipc"
)

// The resume fence serializes a launch that resumes a named Claude session
// with the run's decision to delete it. A launch holds the session's fence
// shared for its life and first waits while the session is set aside; the
// run takes the fence of every session it is about to delete exclusively
// after its last look and keeps it through the deletion. So work that
// resumes a session after that look (a message, wake or watchdog for the
// address it is the last session of) either holds the fence first, and the
// session moves back, or waits until the deletion has ended.

// resumeWaitLimit bounds the wait of a launch for a session set aside: the
// settle wait, identification and a server answer fit well inside it.
var resumeWaitLimit = 2 * time.Minute

func resumeLockPath(root, id string) string {
	return filepath.Join(root, ".cxx-housekeeping", "resume", id+".lock")
}

// HoldClaudeResume takes the fence of every session the Claude arguments
// resume (--resume, -r, --session-id), waiting while a run deletes one, and
// then waits while one of them is set aside by a housekeeping run; both waits
// together end at resumeWaitLimit or with ctx. --continue names no session
// and is not fenced. The returned release ends the hold; call it
// when the native process has ended. A launch that names no session returns
// at once.
func HoldClaudeResume(ctx context.Context, root string, args []string) (func(), error) {
	ids := argvSessions(append([]string{"claude"}, args...))
	slices.Sort(ids)
	ids = slices.Compact(ids)
	var held []*ipc.Lock
	release := func() {
		for _, lock := range held {
			_ = lock.Release()
		}
	}
	if len(ids) == 0 {
		return release, nil
	}
	if err := ensureRealDir(root, filepath.Dir(resumeLockPath(root, ids[0]))); err != nil {
		return release, err
	}
	// Both waits share one bound: a run that never finishes (a frozen
	// process) must not hang the launch. Past it the launch goes ahead
	// without the fence it could not get, as it did before fences existed.
	deadline := time.Now().Add(resumeWaitLimit)
	for _, id := range ids {
		for {
			lock, err := ipc.TryAcquireSharedPath(resumeLockPath(root, id))
			if err == nil {
				held = append(held, lock)
				break
			}
			if !errors.Is(err, ipc.ErrHeld) {
				release()
				return func() {}, err
			}
			if !time.Now().Before(deadline) {
				break
			}
			if err = pause(ctx, min(200*time.Millisecond, time.Until(deadline))); err != nil {
				release()
				return func() {}, err
			}
		}
	}
	for setAside(root, ids) && time.Now().Before(deadline) {
		if err := pause(ctx, min(200*time.Millisecond, time.Until(deadline))); err != nil {
			release()
			return func() {}, err
		}
	}
	return release, nil
}

// setAside reports whether a run holds one of the sessions in quarantine and
// may still move it back.
func setAside(root string, ids []string) bool {
	a, err := readAside(root) // none, or one only a run can recover
	if err != nil || a.Deleting {
		return false
	}
	for _, s := range a.Sessions {
		if slices.Contains(ids, strings.ToLower(s.ID)) {
			return true
		}
	}
	return false
}

// fenceDeletions takes the resume fence of every session the run is about to
// delete. A session whose fence a launch holds is kept instead.
func fenceDeletions(root string, sessions []asideSession, keep map[string]bool) ([]*ipc.Lock, error) {
	var fences []*ipc.Lock
	for _, s := range sessions {
		if keep[s.ID] {
			continue
		}
		if err := ensureRealDir(root, filepath.Dir(resumeLockPath(root, s.ID))); err != nil {
			return fences, err
		}
		lock, err := ipc.TryAcquireExclusivePath(resumeLockPath(root, strings.ToLower(s.ID)))
		if errors.Is(err, ipc.ErrHeld) {
			keep[s.ID] = true
			continue
		}
		if err != nil {
			return fences, err
		}
		fences = append(fences, lock)
	}
	return fences, nil
}
