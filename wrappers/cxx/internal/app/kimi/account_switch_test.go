package kimi

import (
	"bytes"
	"context"
	"reflect"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

const switchTestID = "session_11111111-1111-4111-8111-111111111111"

func TestLaunchSwitchModesOnlyForInteractiveSessions(t *testing.T) {
	if got := launchSwitchModes(false, []string{"-m", "k3", "--yolo"}); !reflect.DeepEqual(got, []string{"restart"}) {
		t.Fatal(got)
	}
	if got := launchSwitchModes(true, nil); got != nil {
		t.Fatal("a headless run advertises", got)
	}
	if got := launchSwitchModes(false, []string{"export", "-o", "x"}); got != nil {
		t.Fatal("a utility command advertises", got)
	}
}

func TestResumeArgsKeepOptionsAndReplaceTheSession(t *testing.T) {
	for _, tc := range []struct{ in, want []string }{
		{nil, []string{"-S", switchTestID}},
		{[]string{"-m", "k3", "--yolo", "fix the tests"}, []string{"-m", "k3", "--yolo", "-S", switchTestID}},
		{[]string{"--session", "session_22222222-2222-4222-8222-222222222222", "--model=k3"}, []string{"--model=k3", "-S", switchTestID}},
		{[]string{"-r", "-c", "--plan"}, []string{"--plan", "-S", switchTestID}},
		{[]string{"--prompt", "hello", "--add-dir", "/srv"}, []string{"--add-dir", "/srv", "-S", switchTestID}},
		{[]string{"-yc"}, []string{"-y", "-S", switchTestID}},
		{[]string{"-ym", "k3"}, []string{"-ym", "k3", "-S", switchTestID}},
		{[]string{"--yolo", "--", "-p", "data"}, []string{"--yolo", "-S", switchTestID}},
		// Kimi 2.9.0 refuses -w/--worktree(-base) together with -S.
		{[]string{"-w", "fix", "--yolo"}, []string{"--yolo", "-S", switchTestID}},
		{[]string{"--worktree-base", "rc", "-w", "-m", "k3"}, []string{"-m", "k3", "-S", switchTestID}},
		{[]string{"--worktree=server", "-y"}, []string{"-y", "-S", switchTestID}},
		{[]string{"-yw", "fix"}, []string{"-y", "-S", switchTestID}},
	} {
		if got := resumeArgs(tc.in, switchTestID); !reflect.DeepEqual(got, tc.want) {
			t.Errorf("%q: got %q want %q", tc.in, got, tc.want)
		}
	}
}

// A restart stops kimi-code through its context, waits for Resume, prepares
// the private home and starts it again with `-S`; a normal exit ends the loop.
func TestNativeRestartResumesTheSameSession(t *testing.T) {
	nativeID := ""
	restarts := newNativeRestart(func() string { return nativeID })
	if err := restarts.Stop(context.Background()); err == nil || !strings.Contains(err.Error(), "not known") {
		t.Fatal("restart without a native session id", err)
	}
	nativeID = switchTestID
	if err := restarts.Stop(context.Background()); err == nil {
		t.Fatal("restart without a running process")
	}
	var runs [][]string
	var prepared atomic.Int32
	started := make(chan struct{}, 4)
	start := func(ctx context.Context, args []string) int {
		runs = append(runs, args)
		started <- struct{}{}
		if len(runs) == 1 {
			<-ctx.Done()
			if context.Cause(ctx) != errKimiSwitchRestart {
				t.Errorf("stop cause %v", context.Cause(ctx))
			}
			return 143
		}
		return 0
	}
	var stderr bytes.Buffer
	done := make(chan int, 1)
	go func() {
		code, err := restarts.run(context.Background(), []string{"--yolo", "start here"}, start, func([]string) error { prepared.Add(1); return nil }, &stderr)
		if err != nil {
			t.Error(err)
		}
		done <- code
	}()
	<-started
	if err := restarts.Stop(context.Background()); err != nil {
		t.Fatal(err)
	}
	if prepared.Load() != 0 || !restarts.Stopped() {
		t.Fatal("restarted before the switch finished")
	}
	restarts.Resume()
	select {
	case code := <-done:
		if code != 0 {
			t.Fatal(code)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("restart loop did not finish")
	}
	if restarts.Stopped() {
		t.Fatal("still reported stopped after the relaunch")
	}
	if len(runs) != 2 || !reflect.DeepEqual(runs[1], []string{"--yolo", "-S", switchTestID}) || prepared.Load() != 1 {
		t.Fatalf("runs %q prepared %d", runs, prepared.Load())
	}
	if !strings.Contains(stderr.String(), "resuming Kimi session "+switchTestID) {
		t.Fatal(stderr.String())
	}
}

// A process that exits on its own (the user quit) is never started again.
func TestNativeRestartEndsWithTheProcess(t *testing.T) {
	restarts := newNativeRestart(func() string { return switchTestID })
	calls := 0
	code, err := restarts.run(context.Background(), nil, func(context.Context, []string) int { calls++; return 3 }, func([]string) error { return nil }, &bytes.Buffer{})
	if err != nil || code != 3 || calls != 1 {
		t.Fatal(code, err, calls)
	}
}

func TestSyncWatchPausesAndRestartsOnTheNewBinding(t *testing.T) {
	var starts, stops int
	w := &syncWatch{start: func() func() { starts++; return func() { stops++ } }}
	w.Start()
	w.Pause()
	w.Pause()
	if starts != 1 || stops != 1 {
		t.Fatal(starts, stops)
	}
	w.Resume()
	w.Resume()
	if starts != 2 {
		t.Fatal("resume did not restart the watch once", starts)
	}
	w.Stop()
	w.Resume()
	if starts != 2 || stops != 2 {
		t.Fatal("a stopped watch started again", starts, stops)
	}
}
