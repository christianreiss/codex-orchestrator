package kimi

import (
	"bytes"
	"context"
	"errors"
	"sync/atomic"
	"testing"
	"time"
)

// A private home that cannot be prepared keeps kimi-code down and the
// launch alive; each Resume (the supervisor's next attempt) or the retry
// timer tries again, and kimi-code starts only after a prepare succeeded
// (audit K4: a failed Configure ended the launch; before that, the switch
// was announced).
func TestNativeRestartRetriesAPrepareThatFailed(t *testing.T) {
	oldRetry := switchPrepareRetry
	switchPrepareRetry = time.Hour // only Resume retries in this test
	defer func() { switchPrepareRetry = oldRetry }()
	restarts := newNativeRestart(func() string { return switchTestID })
	var runs, prepares atomic.Int32
	started := make(chan struct{}, 4)
	start := func(ctx context.Context, _ []string) int {
		n := runs.Add(1)
		started <- struct{}{}
		if n == 1 {
			<-ctx.Done()
			return 143
		}
		return 0
	}
	prepare := func([]string) error {
		if prepares.Add(1) <= 2 {
			return errors.New("config.toml not written")
		}
		return nil
	}
	done := make(chan error, 1)
	go func() {
		_, err := restarts.run(context.Background(), nil, start, prepare, &bytes.Buffer{})
		done <- err
	}()
	<-started
	if err := restarts.Stop(context.Background()); err != nil {
		t.Fatal(err)
	}
	for i := 1; i <= 3; i++ {
		restarts.Resume()
		deadline := time.Now().Add(5 * time.Second)
		for prepares.Load() < int32(i) && time.Now().Before(deadline) {
			time.Sleep(time.Millisecond)
		}
		if i < 3 && (runs.Load() != 1 || !restarts.Stopped()) {
			t.Fatalf("started on an unprepared home after %d prepares", i)
		}
	}
	select {
	case err := <-done:
		if err != nil {
			t.Fatal(err)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("restart loop did not finish")
	}
	if runs.Load() != 2 || prepares.Load() != 3 {
		t.Fatalf("runs %d prepares %d", runs.Load(), prepares.Load())
	}
}

// The attempts are bounded: a home that never becomes ready ends the
// launch with the error instead of starting kimi-code on it.
func TestNativeRestartGivesUpOnAHomeThatNeverPrepares(t *testing.T) {
	oldRetry, oldAttempts := switchPrepareRetry, switchPrepareAttempts
	switchPrepareRetry, switchPrepareAttempts = time.Millisecond, 3
	defer func() { switchPrepareRetry, switchPrepareAttempts = oldRetry, oldAttempts }()
	restarts := newNativeRestart(func() string { return switchTestID })
	var runs atomic.Int32
	started := make(chan struct{}, 2)
	start := func(ctx context.Context, _ []string) int {
		runs.Add(1)
		started <- struct{}{}
		<-ctx.Done()
		return 143
	}
	done := make(chan error, 1)
	go func() {
		_, err := restarts.run(context.Background(), nil, start, func([]string) error { return errors.New("incoherent") }, &bytes.Buffer{})
		done <- err
	}()
	<-started
	if err := restarts.Stop(context.Background()); err != nil {
		t.Fatal(err)
	}
	restarts.Resume()
	select {
	case err := <-done:
		if err == nil || runs.Load() != 1 {
			t.Fatalf("err %v runs %d", err, runs.Load())
		}
	case <-time.After(5 * time.Second):
		t.Fatal("did not give up")
	}
}

type fakeRestartRuntime struct {
	restoreErr, coherentErr error
	order                   []string
}

func (f *fakeRestartRuntime) RestoreProjection() error {
	f.order = append(f.order, "restore")
	return f.restoreErr
}
func (f *fakeRestartRuntime) CoherentForStart() error {
	f.order = append(f.order, "verify")
	return f.coherentErr
}

// prepareKimiRestart restores, configures and verifies, in that order, and
// fails on any step.
func TestPrepareKimiRestartVerifiesTheWholeSet(t *testing.T) {
	rt := &fakeRestartRuntime{}
	configure := func() error { rt.order = append(rt.order, "configure"); return nil }
	if err := prepareKimiRestart(rt, configure); err != nil || len(rt.order) != 3 || rt.order[0] != "restore" || rt.order[2] != "verify" {
		t.Fatal(err, rt.order)
	}
	for _, broken := range []*fakeRestartRuntime{{restoreErr: errors.New("x")}, {coherentErr: errors.New("x")}} {
		if err := prepareKimiRestart(broken, func() error { return nil }); err == nil {
			t.Fatal("a broken home prepared")
		}
	}
	if err := prepareKimiRestart(&fakeRestartRuntime{}, func() error { return errors.New("config") }); err == nil {
		t.Fatal("failed Configure prepared")
	}
}
