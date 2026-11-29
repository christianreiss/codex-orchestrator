package kimi

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/accountpool"
	native "github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/kimi"
)

// fenceRuntime is a SwitchRuntime whose first write fails and that records
// every write.
type fenceRuntime struct {
	mu     sync.Mutex
	writes int
	fail   bool
}

func (f *fenceRuntime) Account() int64                               { return 7 }
func (f *fenceRuntime) CredentialDigest() string                     { return "digest-7" }
func (f *fenceRuntime) LiveCompatible(json.RawMessage) (bool, error) { return false, nil }
func (f *fenceRuntime) BoundProjection(context.Context) (*accountpool.LeaseResponse, error) {
	return nil, errors.New("unused")
}
func (f *fenceRuntime) RestoreProjection() error { return nil }
func (f *fenceRuntime) SwitchApply(context.Context, *accountpool.LeaseResponse, string) (string, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.writes++
	if f.fail {
		f.fail = false
		return "", errors.New("disk full")
	}
	return "digest-8", nil
}
func (f *fenceRuntime) count() int { f.mu.Lock(); defer f.mu.Unlock(); return f.writes }

// After a failed write resumes kimi-code, no switch write may touch the
// private home while the restart prepares or starts it; and a Resume while
// kimi-code runs leaves nothing that would let the next Stop restart early.
func TestKimiSwitchWritesNeverOverlapTheRestart(t *testing.T) {
	restarts := newNativeRestart(func() string { return switchTestID })
	now := time.Now()
	rt := &fenceRuntime{fail: true}
	adapter := &native.SwitchAdapter{Runtime: rt, Restarter: restarts, Now: time.Now,
		TurnIdle: func() (bool, bool, time.Time) { return true, true, now.Add(-time.Minute) }}
	var runs atomic.Int32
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
	preparing, release := make(chan struct{}, 1), make(chan struct{})
	var duringPrepare atomic.Int32
	prepare := func([]string) error {
		before := rt.count()
		preparing <- struct{}{}
		<-release
		duringPrepare.Store(int32(rt.count() - before))
		return nil
	}
	done := make(chan error, 1)
	go func() {
		_, err := restarts.run(context.Background(), nil, start, prepare, &bytes.Buffer{})
		done <- err
	}()
	<-started
	// A stray Resume on the running process must not pre-arm a restart.
	restarts.Resume()
	res := &accountpool.LeaseResponse{AccountID: 8, AccessTokenDigest: "digest-8"}
	if _, ok, err := adapter.Write(context.Background(), res, "digest-7"); ok || err == nil {
		t.Fatal("the failing write reported success")
	}
	select {
	case <-preparing:
	case <-time.After(5 * time.Second):
		t.Fatal("the failed write did not resume kimi-code")
	}
	// The supervisor retries at once: refused, nothing written.
	if _, ok, err := adapter.Write(context.Background(), res, "digest-7"); ok || err == nil {
		t.Fatal("a write went through while the restart prepared")
	}
	close(release)
	select {
	case err := <-done:
		if err != nil {
			t.Fatal(err)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("restart did not finish")
	}
	if duringPrepare.Load() != 0 || rt.count() != 1 {
		t.Fatalf("writes during prepare %d, total %d", duringPrepare.Load(), rt.count())
	}
}

// Resume is a no-op while kimi-code runs: the next Stop waits for its own.
func TestKimiResumeOnARunningProcessLeavesNoToken(t *testing.T) {
	restarts := newNativeRestart(func() string { return switchTestID })
	started := make(chan struct{}, 2)
	var prepared atomic.Int32
	ctx, cancel := context.WithCancel(context.Background())
	finished := make(chan struct{})
	defer func() { cancel(); <-finished }()
	go func() {
		defer close(finished)
		_, _ = restarts.run(ctx, nil, func(ctx context.Context, _ []string) int {
			started <- struct{}{}
			<-ctx.Done()
			return 143
		}, func([]string) error { prepared.Add(1); return nil }, &bytes.Buffer{})
	}()
	<-started
	restarts.Resume()
	if err := restarts.Stop(context.Background()); err != nil {
		t.Fatal(err)
	}
	time.Sleep(30 * time.Millisecond)
	if prepared.Load() != 0 || !restarts.Stopped() {
		t.Fatal("a Resume sent while kimi-code ran restarted it before the switch was written")
	}
	restarts.Resume()
	<-started
}
