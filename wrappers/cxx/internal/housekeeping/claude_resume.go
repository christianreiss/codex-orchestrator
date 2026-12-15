package housekeeping

import (
	"context"
	"errors"
	"fmt"
	"io"
	"os"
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
// session moves back, or waits until the deletion has ended. clx takes the
// fence at launch; the host's deliveries, daemon operations and reboot
// continuations take it before they look for the transcript, so a session
// set aside is not taken for a missing one (agentbus holdNativeResume).

// resumeWaitLimit bounds the wait of a launch for a session set aside: the
// settle wait, identification and a server answer fit well inside it.
var resumeWaitLimit = 2 * time.Minute

// resumeWarn receives the one line of a launch that goes ahead unfenced.
var resumeWarn io.Writer = os.Stderr

func resumeLockPath(root, id string) string {
	return filepath.Join(root, ".cxx-housekeeping", "resume", id+".lock")
}

// HoldClaudeResume takes the fence of every session the Claude arguments
// resume (--resume, -r, --session-id), waiting while a run deletes one, and
// then waits while one of them is set aside by a housekeeping run (a run
// that died is undone at once, RestoreAside); both waits
// together end at resumeWaitLimit or with ctx. --continue names no session
// and is not fenced. The returned release ends the hold; call it
// when the native process has ended. A launch that names no session returns
// at once. Only ctx ends it with an error: a fence that cannot be taken (its
// directory is a symlink or not writable) lets the launch go ahead without
// one, as a wait past its bound does, with one line on resumeWarn.
func HoldClaudeResume(ctx context.Context, root string, args []string) (func(), error) {
	ids := argvSessions(append([]string{"claude"}, args...))
	slices.Sort(ids)
	ids = slices.Compact(ids)
	held := map[string]*ipc.Lock{}
	release := func() {
		for id, lock := range held {
			releaseFence(resumeLockPath(root, id), lock)
		}
		clear(held)
	}
	if len(ids) == 0 {
		return release, nil
	}
	// Both waits share one bound: a run that never finishes (a frozen
	// process) must not hang the launch. Past it the launch goes ahead
	// without the fence it could not get, as it did before fences existed.
	deadline := time.Now().Add(resumeWaitLimit)
	unfenced := func(err error) {
		release()
		fmt.Fprintf(resumeWarn, "cxx: resuming without the housekeeping fence: %v\n", err)
	}
	fence := ids
	if err := ensureRealDir(root, filepath.Dir(resumeLockPath(root, ids[0]))); err != nil {
		unfenced(err)
		fence = nil
	}
fences:
	for _, id := range fence {
		for {
			lock, err := ipc.TryAcquireSharedPath(resumeLockPath(root, id))
			if err == nil {
				held[id] = lock
				break
			}
			if !errors.Is(err, ipc.ErrHeld) {
				unfenced(err)
				break fences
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
		// A run holds pins.lock for its whole life. A record without that
		// holder was left by a run that died, and only the next maintenance
		// tick would move its sessions back: do that now. While a run lives
		// this fails at once and the launch keeps waiting.
		if RestoreAside(ctx, root) == nil {
			continue
		}
		if err := pause(ctx, min(200*time.Millisecond, time.Until(deadline))); err != nil {
			release()
			return func() {}, err
		}
	}
	return release, nil
}

// releaseFence lets go of a launch's fence and removes its file when no one
// else holds it, so fences of sessions resumed once do not pile up. The file
// goes only under the exclusive lock: whoever opened it before then finds the
// path gone or replaced and opens it again (ipc), so nobody is left holding a
// fence a run cannot see.
func releaseFence(path string, lock *ipc.Lock) {
	_ = lock.Release()
	if _, err := os.Lstat(path); err != nil {
		return
	}
	last, err := ipc.TryAcquireExclusivePath(path)
	if err != nil {
		return // held by another launch or a run; the last one removes it
	}
	_ = os.Remove(path) // a system that cannot remove an open file keeps it
	_ = last.Release()
}

// ClaudeSessionSetAside reports whether a housekeeping run holds the session
// in quarantine and may still move it back. A session missing from its place
// while that holds is not proven gone.
func ClaudeSessionSetAside(root, id string) bool {
	return setAside(root, []string{strings.ToLower(id)})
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

// spareFenced drops the sessions whose fence a launch holds before any of
// them is moved. A launch takes its fence and then looks for the record, so
// one that holds it now may have looked before the record existed and will
// not wait; one that takes it after this look finds the record and waits.
// The look takes each fence exclusively for a moment and removes the file,
// as the last holder of a fence does (releaseFence). With every session
// dropped the record is removed.
func (a *aside) spareFenced(root string) error {
	held, looked := map[string]bool{}, map[string]bool{}
	for _, s := range a.Sessions {
		id := strings.ToLower(s.ID)
		if looked[id] {
			continue
		}
		looked[id] = true
		path := resumeLockPath(root, id)
		if err := ensureRealDir(root, filepath.Dir(path)); err != nil {
			return err
		}
		lock, err := ipc.TryAcquireExclusivePath(path)
		if errors.Is(err, ipc.ErrHeld) {
			held[id] = true
			continue
		}
		if err != nil {
			return err
		}
		_ = os.Remove(path)
		_ = lock.Release()
	}
	if len(held) == 0 {
		return nil
	}
	var kept []asideSession
	for _, s := range a.Sessions {
		if !held[strings.ToLower(s.ID)] {
			kept = append(kept, s)
		}
	}
	a.Sessions = kept
	if len(kept) == 0 {
		return os.Remove(asidePath(root))
	}
	return writeJSON(asidePath(root), a)
}

// fenceDeletions takes the resume fence of every session the run is about to
// delete. A session whose fence a launch holds is kept instead.
func fenceDeletions(root string, sessions []asideSession, keep map[string]bool) ([]*ipc.Lock, error) {
	var fences []*ipc.Lock
	fenced := map[string]bool{}
	for _, s := range sessions {
		// One fence per session: a second try from this process on the
		// same file would find it held and keep the session forever.
		if keep[s.ID] || fenced[s.ID] {
			continue
		}
		fenced[s.ID] = true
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
