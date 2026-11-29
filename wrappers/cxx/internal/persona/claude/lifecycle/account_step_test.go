package lifecycle

import (
	"context"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/accountpool"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/claude"
)

// stepWiring builds the supervisor's idle check and write gate exactly as
// startAccountSwitcher does, over a recorder: the write records whether it
// ran without the turn gate. natural is the turn-boundary check (busy here).
func stepWiring(r *switchRecorder, deps *accountSwitchDeps, step *stepSwitch, gates *fakeForcePool, round func() (bool, bool), natural func() bool) *sync.Mutex {
	var mu sync.Mutex
	force := newForcedBoundary(gates, nil)
	deps.force = force
	boundary := switchBoundary(step, round, force, natural)
	deps.idle = func() bool {
		mu.Lock()
		defer mu.Unlock()
		r.steps = append(r.steps, "idle")
		return boundary()
	}
	recorded := deps.write
	deps.write = func(c context.Context, res *accountpool.LeaseResponse, expected claude.AuthGeneration) (claude.AuthGeneration, bool, error) {
		ungated, midTurn := writeBoundary(step, func() bool { _, ready := round(); return ready }, force)
		if !ungated {
			// The own turn gate: the session's turn runs, so it is busy.
			mu.Lock()
			r.steps = append(r.steps, "write:gated-busy")
			mu.Unlock()
			return claude.AuthGeneration{}, false, errTurnBusy
		}
		mu.Lock()
		generation, applied, err := recorded(c, res, expected)
		mu.Unlock()
		if midTurn {
			step.Record(err == nil && applied)
		}
		return generation, applied, err
	}
	return &mu
}

func noServerRound() (bool, bool) { return false, false }

func runUntil(t *testing.T, deps *accountSwitchDeps, pool *fakeSwitchPool, done <-chan struct{}, what string) {
	t.Helper()
	ctx, cancel := context.WithCancel(context.Background())
	finished := make(chan struct{})
	pool.wake <- struct{}{}
	go func() { runAccountSwitcher(ctx, deps); close(finished) }()
	select {
	case <-done:
	case <-time.After(5 * time.Second):
		cancel()
		<-finished
		t.Fatal(what)
	}
	cancel()
	<-finished
}

// The primary path: this session and a sibling are both inside a running
// turn (a model request in flight, tools running), the turn-boundary check
// never says idle, and nothing is due for a forced boundary. The switch is
// flushed, committed and written at once, and no session is held: no pause
// file is written anywhere.
func TestSwitchIsWrittenMidTurnWithoutHoldingAnySession(t *testing.T) {
	gates, dirs := gateFixture(t, "model", "tool")
	r := &switchRecorder{}
	pool := &fakeSwitchPool{pending: &directive, wake: make(chan struct{}, 1)}
	deps := r.deps(pool)
	deps.gateEvery = 20 * time.Millisecond
	step := &stepSwitch{now: time.Now}
	mu := stepWiring(r, deps, step, gates, noServerRound, func() bool { return false })
	committed := make(chan struct{})
	done := deps.done
	var once sync.Once
	deps.done = func(previousID int64, previousLabel string, res *accountpool.LeaseResponse, generation claude.AuthGeneration, reason string) {
		done(previousID, previousLabel, res, generation, reason)
		once.Do(func() { close(committed) })
	}
	runUntil(t, deps, pool, committed, "a busy scope was not switched mid-turn")
	mu.Lock()
	got := filterSteps(r.steps)
	mu.Unlock()
	if !strings.Contains(got, "flush,pause,commit,write:ok,apply,resume,done") || strings.Contains(got, "gated-busy") {
		t.Fatalf("order: %s", got)
	}
	for _, dir := range dirs {
		if pauseFileExists(dir) {
			t.Fatalf("a mid-turn switch held %s", dir)
		}
	}
	if !step.Enabled() {
		t.Fatal("a written switch counted as a failure")
	}
}

// A repair (the credentials file lags the binding, e.g. a refresh of the
// old account that was in flight wrote its tokens after the switch) is
// written mid-turn as well, without waiting for the scope to go quiet.
func TestRepairIsWrittenMidTurn(t *testing.T) {
	gates, dirs := gateFixture(t, "model")
	r := &switchRecorder{flag: true, flushSeq: []flushResult{boundHead(7)}}
	pool := &fakeSwitchPool{wake: make(chan struct{}, 1)}
	deps := r.deps(pool)
	deps.gateEvery = 20 * time.Millisecond
	step := &stepSwitch{now: time.Now}
	mu := stepWiring(r, deps, step, gates, noServerRound, func() bool { return false })
	cleared := make(chan struct{})
	clearRepair := deps.clearRepair
	var once sync.Once
	deps.clearRepair = func() { clearRepair(); once.Do(func() { close(cleared) }) }
	runUntil(t, deps, pool, cleared, "repair waited for an idle scope")
	mu.Lock()
	defer mu.Unlock()
	if r.flag || !strings.Contains(filterSteps(r.steps), "write:ok") {
		t.Fatalf("repair: flag=%v steps=%s", r.flag, filterSteps(r.steps))
	}
	if pauseFileExists(dirs[0]) {
		t.Fatal("a mid-turn repair held the session")
	}
}

// A pause round the server has begun wins: the switch does not commit
// beside it while the sessions come to rest, and runs in it once it is
// ready.
func TestMidTurnSwitchWaitsForAServerRoundThatHasBegun(t *testing.T) {
	gates, _ := gateFixture(t, "model")
	step := &stepSwitch{now: time.Now}
	force := newForcedBoundary(gates, nil)
	natural := func() bool { return false }
	forming := switchBoundary(step, func() (bool, bool) { return true, false }, force, natural)
	if forming() {
		t.Fatal("committed beside a forming server round")
	}
	ready := switchBoundary(step, func() (bool, bool) { return true, true }, force, natural)
	if !ready() {
		t.Fatal("a ready server round is not a boundary")
	}
	if ungated, midTurn := writeBoundary(step, func() bool { return true }, force); !ungated || midTurn {
		t.Fatal("a write inside a ready round needs no gate and is no mid-turn write")
	}
}

// Mid-turn writes that keep missing (the file changes under every write)
// fall back to the turn boundary and its forced hold for a while, then the
// mid-turn path comes back. A success resets the count.
func TestMidTurnPathFallsBackAfterRepeatedMissesAndComesBack(t *testing.T) {
	now := time.Unix(1_800_000_000, 0)
	step := &stepSwitch{now: func() time.Time { return now }}
	gates, dirs := gateFixture(t, "idle", "model")
	gates.due = true
	force := newForcedBoundary(gates, nil)
	boundary := switchBoundary(step, noServerRound, force, func() bool { return false })

	inPlace := func() bool { return true }
	for i := 0; i < 2*stepFallbackAfter; i++ {
		step.RecordWrite(false, inPlace) // a sibling wrote the same head first
	}
	if !step.Enabled() {
		t.Fatal("writes another writer had already done counted as misses")
	}
	step.Record(false)
	step.Record(false)
	step.Record(true)
	step.Record(false)
	step.Record(false)
	if !step.Enabled() || !boundary() {
		t.Fatal("misses separated by a success tripped the fallback")
	}
	step.Record(false)
	if step.Enabled() {
		t.Fatal("three misses in a row did not fall back")
	}
	if ungated, _ := writeBoundary(step, func() bool { return false }, force); ungated {
		t.Fatal("fallback write skipped the turn gate")
	}
	// The fallback is the forced boundary: a busy sibling is held.
	if boundary() {
		t.Fatal("fallback treated a busy scope as a boundary")
	}
	for _, dir := range dirs {
		if !pauseFileExists(dir) {
			t.Fatalf("fallback did not hold %s", dir)
		}
	}
	force.Release()
	now = now.Add(stepFallbackFor)
	if !step.Enabled() {
		t.Fatal("mid-turn path did not come back after the fallback period")
	}
}

// CXX_CLAUDE_SWITCH_AT=turn turns the mid-turn path off.
func TestMidTurnPathKillSwitch(t *testing.T) {
	t.Setenv(stepSwitchEnv, "turn")
	if newStepSwitch().Enabled() {
		t.Fatal("kill switch ignored")
	}
	t.Setenv(stepSwitchEnv, "")
	if !newStepSwitch().Enabled() {
		t.Fatal("mid-turn path off by default")
	}
	gates, _ := gateFixture(t, "model")
	off := &stepSwitch{disabled: true, now: time.Now}
	if switchBoundary(off, noServerRound, newForcedBoundary(gates, nil), func() bool { return false })() {
		t.Fatal("with the path off a busy scope counted as a boundary")
	}
}
