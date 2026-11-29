package lifecycle

import (
	"context"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/accountgate"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/accountpool"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/claude"
)

type fakeForcePool struct {
	mu    sync.Mutex
	due   bool
	gates []string
	lock  string
}

func (p *fakeForcePool) ForceDue(time.Time) (bool, string) {
	p.mu.Lock()
	defer p.mu.Unlock()
	return p.due, "test"
}
func (p *fakeForcePool) setDue(v bool) { p.mu.Lock(); p.due = v; p.mu.Unlock() }
func (p *fakeForcePool) ScopeGates() []string {
	p.mu.Lock()
	defer p.mu.Unlock()
	return append([]string(nil), p.gates...)
}
func (p *fakeForcePool) ForceLockPath() string { return p.lock }
func (p *fakeForcePool) Pause(time.Time) (accountpool.PauseCommand, time.Time, bool) {
	return accountpool.PauseCommand{}, time.Time{}, false
}

// gateFixture prepares gate directories: gated ones have run a hook (phase
// given), "ungated" ones never ran one.
func gateFixture(t *testing.T, phases ...string) (*fakeForcePool, []string) {
	t.Helper()
	root := t.TempDir()
	pool := &fakeForcePool{lock: filepath.Join(root, "force.lock")}
	for i, phase := range phases {
		dir := accountgate.Dir(root, "lease"+string(rune('a'+i)))
		if err := accountgate.Prepare(dir); err != nil {
			t.Fatal(err)
		}
		in := accountgate.HookInput{SessionID: "s" + string(rune('a'+i))}
		switch phase {
		case "model":
			in.Event = "UserPromptSubmit"
			accountgate.Hook(dir, in)
		case "tool":
			in.Event = "PreToolUse"
			accountgate.Hook(dir, in)
		case "idle":
			in.Event, in.Source = "SessionStart", "startup"
			accountgate.Hook(dir, in)
		case "ungated":
		}
		pool.gates = append(pool.gates, dir)
	}
	return pool, pool.gates
}

func pauseFileExists(dir string) bool {
	_, err := os.Stat(filepath.Join(dir, "pause.json"))
	return err == nil
}

// A sibling that is never idle between turns (it always has a turn running)
// still reaches its next hook: the forced boundary holds it there, and the
// switch goes through while it is held. A session without a gate is not
// waited for.
func TestForcedBoundaryHoldsBusySiblingAtItsNextHook(t *testing.T) {
	pool, dirs := gateFixture(t, "idle", "model", "ungated")
	force := newForcedBoundary(pool, nil)
	if force.Ready() || pauseFileExists(dirs[0]) {
		t.Fatal("not due: nothing may be held")
	}
	pool.setDue(true)
	if force.Ready() {
		t.Fatal("a sibling in a model request is not at a boundary")
	}
	for _, dir := range dirs {
		if !pauseFileExists(dir) {
			t.Fatalf("gate %s not held", dir)
		}
	}
	// The sibling's request ends; its next hook (PostToolBatch) is held.
	returned := make(chan struct{})
	go func() {
		accountgate.Hook(dirs[1], accountgate.HookInput{Event: "PostToolBatch", SessionID: "sb"})
		close(returned)
	}()
	deadline := time.Now().Add(3 * time.Second)
	for !force.Ready() {
		if time.Now().After(deadline) {
			t.Fatal("held sibling never counted as at the boundary")
		}
		time.Sleep(20 * time.Millisecond)
	}
	if !force.Active() || !force.Holding() {
		t.Fatal("boundary reached but not active")
	}
	select {
	case <-returned:
		t.Fatal("the held hook returned before the switch was done")
	case <-time.After(150 * time.Millisecond):
	}
	force.Release()
	select {
	case <-returned:
	case <-time.After(3 * time.Second):
		t.Fatal("release did not let the held hook go on")
	}
	for _, dir := range dirs {
		if pauseFileExists(dir) {
			t.Fatalf("pause left behind in %s", dir)
		}
	}
}

// A gated thread whose request never ends (nothing ever reaches a hook) does
// not hold the switch for good: rounds end, and past the hard bound the scope
// is taken as it is.
func TestForcedBoundaryGivesUpWaitingAfterTheHardBound(t *testing.T) {
	pool, dirs := gateFixture(t, "model")
	pool.due = true
	force := newForcedBoundary(pool, nil)
	force.firstWait, force.laterWait, force.cooldown, force.hard = 40*time.Millisecond, 40*time.Millisecond, 10*time.Millisecond, 300*time.Millisecond
	started := time.Now()
	released := false
	for !force.Ready() {
		if !force.Holding() {
			released = true
			if pauseFileExists(dirs[0]) {
				t.Fatal("a round that ran out kept the session held")
			}
		}
		if time.Since(started) > 3*time.Second {
			t.Fatal("never forced")
		}
		time.Sleep(5 * time.Millisecond)
	}
	if !released {
		t.Fatal("no round was released while waiting")
	}
	if elapsed := time.Since(started); elapsed < 300*time.Millisecond {
		t.Fatalf("forced before the hard bound: %v", elapsed)
	}
	force.Release()
}

// A pause round of the server (or another wrapper) wins over a forced one.
func TestForcedBoundaryYieldsToAnotherRound(t *testing.T) {
	pool, dirs := gateFixture(t, "idle", "idle")
	pool.due = true
	if err := accountgate.Activate(dirs[1], accountgate.Pause{Round: "server-round", Deadline: time.Now().Add(time.Minute)}); err != nil {
		t.Fatal(err)
	}
	force := newForcedBoundary(pool, nil)
	if force.Ready() || force.Holding() {
		t.Fatal("forced round ran beside the server's")
	}
	if pauseFileExists(dirs[0]) {
		t.Fatal("own gate left held after yielding")
	}
	if p, ok := accountgate.Active(dirs[1], time.Now()); !ok || p.Round != "server-round" {
		t.Fatal("the server's round was ended by the forced one")
	}
}

// Only one wrapper of a scope forces at a time.
func TestForcedBoundaryIsOnePerScope(t *testing.T) {
	pool, _ := gateFixture(t, "idle")
	pool.due = true
	first, second := newForcedBoundary(pool, nil), newForcedBoundary(pool, nil)
	if !first.Ready() {
		t.Fatal("idle scope not forced")
	}
	if second.Ready() || second.Holding() {
		t.Fatal("two wrappers forced the same scope")
	}
	first.Release()
	if !second.Ready() {
		t.Fatal("lock not released")
	}
	second.Release()
}

// The supervisor end to end: the natural check never finds a quiet scope (a
// sibling always runs), yet the urgent switch commits and writes once the
// forced boundary holds the sibling, and releases it afterwards.
func TestSupervisorSwitchesAPerpetuallyBusyScopeAtTheForcedBoundary(t *testing.T) {
	gates, dirs := gateFixture(t, "idle", "model")
	gates.due = true
	r := &switchRecorder{}
	pool := &fakeSwitchPool{pending: &directive, wake: make(chan struct{}, 1)}
	deps := r.deps(pool)
	force := newForcedBoundary(gates, nil)
	deps.force = force
	deps.gateEvery = 20 * time.Millisecond
	var mu sync.Mutex
	deps.idle = func() bool {
		mu.Lock()
		defer mu.Unlock()
		r.steps = append(r.steps, "idle")
		return force.Ready() // the natural check: always busy
	}
	committed := make(chan struct{}, 1)
	done := deps.done
	deps.done = func(previousID int64, previousLabel string, res *accountpool.LeaseResponse, generation claude.AuthGeneration, reason string) {
		done(previousID, previousLabel, res, generation, reason)
		gates.setDue(false)
		select {
		case committed <- struct{}{}:
		default:
		}
	}
	held := make(chan struct{})
	go func() {
		// The sibling's model request ends a moment later; its next hook
		// is held until the switch is written.
		time.Sleep(100 * time.Millisecond)
		accountgate.Hook(dirs[1], accountgate.HookInput{Event: "PostToolBatch", SessionID: "sb"})
		close(held)
	}()
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	finished := make(chan struct{})
	pool.wake <- struct{}{}
	go func() { runAccountSwitcher(ctx, deps); close(finished) }()
	select {
	case <-committed:
	case <-time.After(5 * time.Second):
		t.Fatal("perpetually busy scope never switched")
	}
	select {
	case <-held:
	case <-time.After(3 * time.Second):
		t.Fatal("held sibling not released after the switch")
	}
	cancel()
	<-finished
	mu.Lock()
	got := filterSteps(r.steps)
	mu.Unlock()
	if !strings.Contains(got, "flush,pause,commit,write:ok,apply,resume,done") {
		t.Fatalf("order: %s", got)
	}
	for _, dir := range dirs {
		if pauseFileExists(dir) {
			t.Fatalf("pause left behind in %s", dir)
		}
	}
}

// A repair that a busy scope kept from completing (the credentials file lags
// a committed binding) completes at the forced boundary.
func TestRepairCompletesAtTheForcedBoundary(t *testing.T) {
	gates, _ := gateFixture(t, "idle", "tool")
	gates.due = true
	r := &switchRecorder{flag: true, flushSeq: []flushResult{boundHead(7)}}
	pool := &fakeSwitchPool{wake: make(chan struct{}, 1)}
	deps := r.deps(pool)
	force := newForcedBoundary(gates, nil)
	deps.force = force
	deps.gateEvery = 20 * time.Millisecond
	deps.idle = func() bool { return force.Ready() }
	cleared := make(chan struct{}, 1)
	clearRepair := deps.clearRepair
	deps.clearRepair = func() {
		clearRepair()
		gates.setDue(false)
		select {
		case cleared <- struct{}{}:
		default:
		}
	}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	finished := make(chan struct{})
	pool.wake <- struct{}{}
	go func() { runAccountSwitcher(ctx, deps); close(finished) }()
	select {
	case <-cleared:
	case <-time.After(5 * time.Second):
		t.Fatal("repair never completed")
	}
	cancel()
	<-finished
	if r.flag || !strings.Contains(filterSteps(r.steps), "write:ok") {
		t.Fatalf("repair: flag=%v steps=%s", r.flag, filterSteps(r.steps))
	}
	if force.Holding() {
		t.Fatal("sessions still held after the repair")
	}
}
