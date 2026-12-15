package housekeeping

import (
	"bytes"
	"context"
	"errors"
	"io"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/ipc"
)

// heldShared waits until a resume holds the session's fence.
func heldShared(t *testing.T, root, id string) {
	t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		lock, err := ipc.TryAcquireExclusivePath(resumeLockPath(root, id))
		if errors.Is(err, ipc.ErrHeld) {
			return
		}
		if err == nil {
			_ = lock.Release()
		}
		time.Sleep(5 * time.Millisecond)
	}
	t.Fatal("the resume never took its fence")
}

// Work that resumes a session after the last look but before the deletion
// (a message to the address it is the last session of) keeps the session:
// the decision and the resume are serialized on the session's fence.
func TestClaudeResumeDuringTheRunKeepsTheSession(t *testing.T) {
	root := t.TempDir()
	claudeSession(t, root, idOld, 40)
	claudeExtras(t, root, idOld, 40)
	before := homeTree(t, root)
	f := testServer()
	o := claudeOpts(root, f, func() liveSessions { return open() })
	returned := make(chan error, 1)
	var transcriptAtStart bool
	o.setAside = func() {
		go func() {
			release, err := HoldClaudeResume(context.Background(), root, []string{"--model", "opus", "--resume", idOld})
			if err == nil {
				_, statErr := os.Stat(filepath.Join(root, "projects/p", idOld+".jsonl"))
				transcriptAtStart = statErr == nil
				release()
			}
			returned <- err
		}()
		heldShared(t, root, idOld)
	}
	r, err := Run(context.Background(), o)
	if err != nil || r.Outcome != "completed" || r.Deleted != 0 {
		t.Fatalf("%+v %v", r, err)
	}
	if err := <-returned; err != nil {
		t.Fatal(err)
	}
	if !transcriptAtStart {
		t.Fatal("the resume went ahead while its session was set aside")
	}
	after := homeTree(t, root)
	for path, v := range before {
		if after[path] != v {
			t.Fatalf("%s changed or missing", path)
		}
	}
	noLeftovers(t, root)
}

// A deleted session's fence goes with it, also one a launch left behind.
func TestClaudeDeletionRemovesTheFence(t *testing.T) {
	root := t.TempDir()
	claudeSession(t, root, idOld, 40)
	if err := ensureRealDir(root, filepath.Dir(resumeLockPath(root, idOld))); err != nil {
		t.Fatal(err)
	}
	left, err := ipc.TryAcquireSharedPath(resumeLockPath(root, idOld))
	if err != nil {
		t.Fatal(err)
	}
	_ = left.Release()
	exists(t, resumeLockPath(root, idOld), true)
	r, err := Run(context.Background(), claudeOpts(root, testServer(), func() liveSessions { return open() }))
	if err != nil || r.Deleted != 1 {
		t.Fatalf("%+v %v", r, err)
	}
	exists(t, resumeLockPath(root, idOld), false)
}

// A resume that arrives while a decided deletion runs waits for it instead of
// racing it; a launch that names no session never waits.
func TestClaudeResumeWaitsForADecidedDeletion(t *testing.T) {
	root := t.TempDir()
	fence, err := ipc.TryAcquireExclusivePath(resumeLockPath(root, idOld))
	if err != nil {
		t.Fatal(err)
	}
	release, err := HoldClaudeResume(context.Background(), root, []string{"--print", "hi"})
	if err != nil {
		t.Fatal(err)
	}
	release()
	done := make(chan struct{})
	go func() {
		release, err := HoldClaudeResume(context.Background(), root, []string{"-r", idOld})
		if err == nil {
			release()
		}
		close(done)
	}()
	select {
	case <-done:
		t.Fatal("the resume did not wait for the deletion")
	case <-time.After(100 * time.Millisecond):
	}
	_ = fence.Release()
	select {
	case <-done:
	case <-time.After(5 * time.Second):
		t.Fatal("the resume did not continue after the deletion")
	}
}

// A deletion that never ends (a frozen run) does not hang the launch: the
// wait honours the context and is bounded like the wait for a set-aside session.
func TestClaudeResumeWaitIsBounded(t *testing.T) {
	root := t.TempDir()
	if err := ensureRealDir(root, filepath.Dir(resumeLockPath(root, idOld))); err != nil {
		t.Fatal(err)
	}
	fence, err := ipc.TryAcquireExclusivePath(resumeLockPath(root, idOld))
	if err != nil {
		t.Fatal(err)
	}
	defer fence.Release()
	ctx, cancel := context.WithTimeout(context.Background(), 200*time.Millisecond)
	defer cancel()
	start := time.Now()
	if _, err := HoldClaudeResume(ctx, root, []string{"--resume", idOld}); !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("err %v", err)
	}
	if time.Since(start) > 3*time.Second {
		t.Fatal("the launch waited past its context")
	}
	defer func(limit time.Duration) { resumeWaitLimit = limit }(resumeWaitLimit)
	resumeWaitLimit = 300 * time.Millisecond
	release, err := HoldClaudeResume(context.Background(), root, []string{"--resume", idOld})
	if err != nil {
		t.Fatal(err)
	}
	release()
}

// The last launch to let go of a session's fence removes its file, so the
// fences of sessions resumed once do not pile up; one still held stays.
func TestClaudeResumeFenceFileGoesWithItsLastHolder(t *testing.T) {
	root := t.TempDir()
	first, err := HoldClaudeResume(context.Background(), root, []string{"--resume", idOld})
	if err != nil {
		t.Fatal(err)
	}
	second, err := HoldClaudeResume(context.Background(), root, []string{"-r", strings.ToUpper(idOld)})
	if err != nil {
		t.Fatal(err)
	}
	first()
	exists(t, resumeLockPath(root, idOld), true)
	second()
	exists(t, resumeLockPath(root, idOld), false)
	if left, _ := os.ReadDir(filepath.Dir(resumeLockPath(root, idOld))); len(left) != 0 {
		t.Fatalf("fences left behind: %v", left)
	}
}

// A fence that cannot be taken never refuses the launch: like a wait past its
// bound, the launch goes ahead without it and says so once.
func TestClaudeResumeWithoutAUsableFenceGoesAhead(t *testing.T) {
	for name, prepare := range map[string]func(t *testing.T, root string){
		"symlinked housekeeping directory": func(t *testing.T, root string) {
			if err := os.Symlink(t.TempDir(), filepath.Join(root, ".cxx-housekeeping")); err != nil {
				t.Fatal(err)
			}
		},
		"fence path is a directory": func(t *testing.T, root string) {
			if err := os.MkdirAll(resumeLockPath(root, idOld), 0o700); err != nil {
				t.Fatal(err)
			}
		},
	} {
		t.Run(name, func(t *testing.T) {
			root := t.TempDir()
			prepare(t, root)
			var warned bytes.Buffer
			defer func(w io.Writer) { resumeWarn = w }(resumeWarn)
			resumeWarn = &warned
			release, err := HoldClaudeResume(context.Background(), root, []string{"--resume", idOld, "--session-id", idKeep})
			if err != nil {
				t.Fatalf("the launch was refused: %v", err)
			}
			release()
			if n := strings.Count(warned.String(), "\n"); n != 1 || !strings.Contains(warned.String(), "fence") {
				t.Fatalf("want one warning, got %q", warned.String())
			}
		})
	}
}

// A launch that took its fence before the run (clx between HoldClaudeResume
// and exec, not yet visible as a process) has looked for the record already
// and will not wait. Its session is not moved at all: if it were, the resume
// would find no transcript, exit and let go, and the run would delete it.
func TestClaudeFenceHeldBeforeTheRunKeepsTheSessionInPlace(t *testing.T) {
	root := t.TempDir()
	claudeSession(t, root, idOld, 40)
	claudeSession(t, root, idOther, 40)
	release, err := HoldClaudeResume(context.Background(), root, []string{"--resume", idOld})
	if err != nil {
		t.Fatal(err)
	}
	o := claudeOpts(root, testServer(), func() liveSessions { return open() })
	movedWhileFenced := false
	o.setAside = func() {
		_, statErr := os.Stat(filepath.Join(root, "projects/p", idOld+".jsonl"))
		movedWhileFenced = statErr != nil
		release() // the resume ended
	}
	r, err := Run(context.Background(), o)
	if err != nil || movedWhileFenced || r.Deleted != 1 {
		t.Fatalf("run %+v %v, moved while fenced: %v", r, err, movedWhileFenced)
	}
	exists(t, filepath.Join(root, "projects/p", idOld+".jsonl"), true)
	exists(t, filepath.Join(root, "projects/p", idOther+".jsonl"), false)
	exists(t, asidePath(root), false)
}

// With every candidate fenced nothing is set aside and the run completes.
func TestClaudeRunWithEveryCandidateFencedMovesNothing(t *testing.T) {
	root := t.TempDir()
	claudeSession(t, root, idOld, 40)
	release, err := HoldClaudeResume(context.Background(), root, []string{"--resume", idOld})
	if err != nil {
		t.Fatal(err)
	}
	defer release()
	r, err := Run(context.Background(), claudeOpts(root, testServer(), func() liveSessions { return open() }))
	if err != nil || r.Outcome != "completed" || r.Deleted != 0 {
		t.Fatalf("run %+v %v", r, err)
	}
	exists(t, filepath.Join(root, "projects/p", idOld+".jsonl"), true)
	exists(t, asidePath(root), false)
}

// crashedRun leaves a record and the sessions in quarantine, as a run that
// died between moving them and deciding leaves them.
func crashedRun(t *testing.T, root string, ids ...string) {
	t.Helper()
	sessions, err := scan(root, "claude")
	if err != nil {
		t.Fatal(err)
	}
	a := &aside{Version: 1, Token: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"}
	for _, s := range sessions {
		for _, id := range ids {
			if s.ID == id {
				a.Sessions = append(a.Sessions, newAsideSessions(root, s)...)
			}
		}
	}
	if err = writeJSON(asidePath(root), a); err != nil {
		t.Fatal(err)
	}
	if err = a.move(root); err != nil {
		t.Fatal(err)
	}
}

// A run that died leaves its sessions set aside until the next maintenance
// tick. A resume of one of them does not wait out its bound for that (and a
// delivery does not fail after it): it moves them back at once.
func TestClaudeResumeUndoesARunThatDied(t *testing.T) {
	root := t.TempDir()
	claudeSession(t, root, idOld, 40)
	claudeSession(t, root, idOther, 40)
	crashedRun(t, root, idOld, idOther)
	exists(t, filepath.Join(root, "projects/p", idOld+".jsonl"), false)
	start := time.Now()
	release, err := HoldClaudeResume(context.Background(), root, []string{"--resume", idOld})
	if err != nil {
		t.Fatal(err)
	}
	defer release()
	if waited := time.Since(start); waited > 5*time.Second {
		t.Fatalf("the resume waited %v", waited)
	}
	exists(t, filepath.Join(root, "projects/p", idOld+".jsonl"), true)
	exists(t, filepath.Join(root, "projects/p", idOther+".jsonl"), true)
	exists(t, asidePath(root), false)
}

// A run that is alive holds pins.lock: its record is left alone and the
// resume waits as before.
func TestClaudeResumeLeavesALiveRunAlone(t *testing.T) {
	root := t.TempDir()
	claudeSession(t, root, idOld, 40)
	crashedRun(t, root, idOld)
	run, err := ipc.TryAcquireExclusivePath(filepath.Join(root, ".cxx-housekeeping", "pins.lock"))
	if err != nil {
		t.Fatal(err)
	}
	defer run.Release()
	defer func(limit time.Duration) { resumeWaitLimit = limit }(resumeWaitLimit)
	resumeWaitLimit = 300 * time.Millisecond
	var warned bytes.Buffer
	defer func(w io.Writer) { resumeWarn = w }(resumeWarn)
	resumeWarn = &warned
	release, err := HoldClaudeResume(context.Background(), root, []string{"--resume", idOld})
	if err != nil {
		t.Fatal(err)
	}
	release()
	exists(t, filepath.Join(root, "projects/p", idOld+".jsonl"), false)
	exists(t, asidePath(root), true)
}
