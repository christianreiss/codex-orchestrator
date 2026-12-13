package housekeeping

import (
	"context"
	"errors"
	"os"
	"path/filepath"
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

// A deleted session's fence goes with it.
func TestClaudeDeletionRemovesTheFence(t *testing.T) {
	root := t.TempDir()
	claudeSession(t, root, idOld, 40)
	release, err := HoldClaudeResume(context.Background(), root, []string{"--resume", idOld})
	if err != nil {
		t.Fatal(err)
	}
	release()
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
