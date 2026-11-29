package accountpool

import (
	"context"
	"encoding/json"
	"errors"
	"strings"
	"sync"
	"testing"
	"time"
)

type fakeSupervisorPool struct {
	mu      sync.Mutex
	pending *SwitchDirective
	wake    chan struct{}
	// unsupported counts DropUnsupported calls.
	unsupported int
}

func (p *fakeSupervisorPool) Pending() *SwitchDirective {
	p.mu.Lock()
	defer p.mu.Unlock()
	return p.pending
}
func (p *fakeSupervisorPool) DropPending(SwitchDirective) {
	p.mu.Lock()
	p.pending = nil
	p.mu.Unlock()
}
func (p *fakeSupervisorPool) DropUnsupported(d SwitchDirective) {
	p.mu.Lock()
	p.unsupported++
	p.mu.Unlock()
	p.DropPending(d)
}
func (p *fakeSupervisorPool) SwitchWake() <-chan struct{} { return p.wake }

// stepAdapter records the order of the steps; generation is an int.
type stepAdapter struct {
	NoSwitchAdapter[int]
	mu     sync.Mutex
	steps  []string
	pool   *fakeSupervisorPool
	busy   int
	repair bool
	done   chan struct{}
}

func (a *stepAdapter) add(s string)                    { a.mu.Lock(); a.steps = append(a.steps, s); a.mu.Unlock() }
func (a *stepAdapter) SwitchModes() []string           { return []string{SwitchModeLive} }
func (a *stepAdapter) Heartbeat(context.Context) error { a.add("heartbeat"); return nil }
func (a *stepAdapter) Idle() bool                      { return true }
func (a *stepAdapter) Flush(context.Context, bool) (FlushResult[int], error) {
	a.add("flush")
	return FlushResult[int]{Generation: 1}, nil
}
func (a *stepAdapter) Commit(_ context.Context, d SwitchDirective) (*LeaseResponse, error) {
	a.add("commit")
	a.pool.DropPending(d)
	return &LeaseResponse{AccountID: d.AccountID, Auth: json.RawMessage(`{}`), VerificationState: "verified"}, nil
}
func (a *stepAdapter) MarkRepair()         { a.repair = true }
func (a *stepAdapter) ClearRepair()        { a.repair = false }
func (a *stepAdapter) RepairPending() bool { return a.repair }
func (a *stepAdapter) Apply(*LeaseResponse) (int64, string, error) {
	a.add("apply")
	return 3, "a", nil
}
func (a *stepAdapter) Write(_ context.Context, _ *LeaseResponse, expected int) (int, bool, error) {
	if a.busy > 0 {
		a.busy--
		a.add("write:busy")
		return 0, false, TurnBusyError("an engine turn started")
	}
	a.add("write")
	return expected + 1, true, nil
}
func (a *stepAdapter) Done(prev int64, _ string, res *LeaseResponse, gen int, _ string) {
	a.add("done")
	close(a.done)
}

func TestSupervisorRunsOneSwitchThroughAnAdapter(t *testing.T) {
	pool := &fakeSupervisorPool{pending: &SwitchDirective{AccountID: 7, BindingGeneration: 2, Reason: "policy"}, wake: make(chan struct{}, 1)}
	adapter := &stepAdapter{pool: pool, busy: 1, done: make(chan struct{})}
	pool.wake <- struct{}{}
	s := &Supervisor[int]{Pool: pool, Adapter: adapter, PollEvery: time.Hour, GateEvery: time.Millisecond, RetryEvery: time.Millisecond}
	ctx, cancel := context.WithCancel(context.Background())
	finished := make(chan struct{})
	go func() { s.Run(ctx); close(finished) }()
	select {
	case <-adapter.done:
	case <-time.After(5 * time.Second):
		t.Fatal("switch not performed")
	}
	cancel()
	<-finished
	if got := strings.Join(adapter.steps, ","); got != "heartbeat,flush,commit,write:busy,write,apply,done" {
		t.Fatalf("steps = %s", got)
	}
	if adapter.repair {
		t.Fatal("repair flag left set after the write")
	}
}

func TestStartSupervisorSkipsAdapterWithoutSwitchMode(t *testing.T) {
	stop := StartSupervisor[int](context.Background(), &fakeSupervisorPool{}, NoSwitchAdapter[int]{}, nil)
	stop()
	stop()
}

func TestTurnBusyErrorKeepsMessage(t *testing.T) {
	err := TurnBusyError("a Claude turn started; credentials not written")
	if !errors.Is(err, ErrTurnBusy) || err.Error() != "a Claude turn started; credentials not written" {
		t.Fatalf("err = %v", err)
	}
}

func TestSwitchNoticeTextPerEngine(t *testing.T) {
	want := "The Claude account for this session was switched from a@example.com (#3) to #7 (reason: agent). Keep working; the next request runs on the new account and rebuilds the prompt cache once."
	if got := SwitchNotice("Claude", 3, "a@example.com", 7, "", "agent"); got != want {
		t.Fatalf("notice = %q", got)
	}
	for _, engine := range []string{"Codex", "Grok", "Kimi"} {
		if got := SwitchNotice(engine, 3, "", 7, "b", ""); !strings.HasPrefix(got, "The "+engine+" account") || !strings.Contains(got, "(reason: policy)") {
			t.Fatalf("%s notice = %q", engine, got)
		}
	}
}

// successorAdapter is a restart-mode adapter: the write succeeds, but the
// native successor (a restarted backend, a resumed session) confirms the new
// account only after notReady refusals.
type successorAdapter struct {
	stepAdapter
	notReady  int
	asked     []int64
	repairSet []bool
}

func (a *successorAdapter) MarkRepair()  { a.mu.Lock(); a.repair = true; a.mu.Unlock() }
func (a *successorAdapter) ClearRepair() { a.mu.Lock(); a.repair = false; a.mu.Unlock() }
func (a *successorAdapter) RepairPending() bool {
	a.mu.Lock()
	defer a.mu.Unlock()
	return a.repair
}

func (a *successorAdapter) SuccessorReady(_ context.Context, accountID int64) (bool, error) {
	a.mu.Lock()
	defer a.mu.Unlock()
	a.asked = append(a.asked, accountID)
	a.repairSet = append(a.repairSet, a.repair)
	if a.notReady > 0 {
		a.notReady--
		a.steps = append(a.steps, "successor:down")
		return false, errors.New("configure failed")
	}
	a.steps = append(a.steps, "successor:ready")
	return true, nil
}

// A restart-mode switch whose credentials were written but whose successor
// did not start is not done: no notice, the repair flag stays, and it
// completes once the successor confirms (2026-11-29, Kimi: Configure failed
// after a good write, the supervisor called Done anyway).
func TestRestartSwitchCompletesOnlyOnceTheSuccessorIsReady(t *testing.T) {
	pool := &fakeSupervisorPool{pending: &SwitchDirective{AccountID: 7, BindingGeneration: 2, Reason: "quota", Urgent: true}, wake: make(chan struct{}, 1)}
	adapter := &successorAdapter{stepAdapter: stepAdapter{pool: pool, done: make(chan struct{})}, notReady: 2}
	pool.wake <- struct{}{}
	s := &Supervisor[int]{Pool: pool, Adapter: adapter, PollEvery: time.Hour, GateEvery: time.Millisecond, RetryEvery: time.Millisecond}
	ctx, cancel := context.WithCancel(context.Background())
	finished := make(chan struct{})
	go func() { s.Run(ctx); close(finished) }()
	select {
	case <-adapter.done:
	case <-time.After(5 * time.Second):
		t.Fatal("switch never completed")
	}
	cancel()
	<-finished
	got := strings.Join(adapter.steps, ",")
	if strings.Count(got, "done") != 1 || !strings.HasSuffix(got, "successor:ready,done") || strings.Count(got, "successor:down") != 2 {
		t.Fatalf("steps = %s", got)
	}
	if strings.Index(got, "done") < strings.LastIndex(got, "successor:down") {
		t.Fatalf("announced before the successor was ready: %s", got)
	}
	for i, set := range adapter.repairSet {
		if !set {
			t.Fatalf("repair flag cleared before the successor confirmed (ask %d)", i)
		}
	}
	for _, id := range adapter.asked {
		if id != 7 {
			t.Fatalf("asked for account %d, want the committed 7", id)
		}
	}
	if adapter.RepairPending() {
		t.Fatal("repair flag left set after the successor confirmed")
	}
}

// The repair check does not clear the flag while the file follows the
// binding but the successor is not running on it.
func TestRepairWaitsForTheSuccessor(t *testing.T) {
	pool := &fakeSupervisorPool{wake: make(chan struct{}, 1)}
	adapter := &successorAdapter{stepAdapter: stepAdapter{pool: pool, done: make(chan struct{}), repair: true}, notReady: 1}
	s := &Supervisor[int]{Pool: pool, Adapter: adapter, PollEvery: 5 * time.Millisecond, GateEvery: time.Millisecond, RetryEvery: time.Millisecond}
	ctx, cancel := context.WithCancel(context.Background())
	finished := make(chan struct{})
	go func() { s.Run(ctx); close(finished) }()
	deadline := time.Now().Add(5 * time.Second)
	for {
		adapter.mu.Lock()
		cleared, asked := !adapter.repair, len(adapter.asked)
		adapter.mu.Unlock()
		if cleared {
			if asked < 2 {
				t.Fatalf("repair cleared after %d successor checks", asked)
			}
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("repair never cleared")
		}
		time.Sleep(2 * time.Millisecond)
	}
	cancel()
	<-finished
	adapter.mu.Lock()
	defer adapter.mu.Unlock()
	if adapter.asked[0] != 0 {
		t.Fatalf("repair asked for account %d, want 0 (the bound one)", adapter.asked[0])
	}
}

// downBackendAdapter is a restart engine whose backend stays down after the
// write: it never reads idle again, but the file holds the committed head.
type downBackendAdapter struct {
	successorAdapter
	written bool
}

func (a *downBackendAdapter) Idle() bool {
	a.mu.Lock()
	defer a.mu.Unlock()
	return !a.written
}
func (a *downBackendAdapter) Write(_ context.Context, _ *LeaseResponse, expected int) (int, bool, error) {
	a.mu.Lock()
	defer a.mu.Unlock()
	a.written = true
	a.steps = append(a.steps, "write")
	return expected + 1, true, nil
}
func (a *downBackendAdapter) Matches(context.Context, *LeaseResponse) (int, bool) {
	a.mu.Lock()
	defer a.mu.Unlock()
	return 2, a.written
}

// A retry that finds the committed head in the file goes straight to the
// successor check, also while the backend is down and the scope never reads
// idle (audit follow-up: the retries stopped at Idle and only a heartbeat
// could recover the backend).
func TestRetryOfAWrittenSwitchAsksTheSuccessorWithoutIdle(t *testing.T) {
	pool := &fakeSupervisorPool{pending: &SwitchDirective{AccountID: 7, BindingGeneration: 2, Reason: "quota", Urgent: true}, wake: make(chan struct{}, 1)}
	adapter := &downBackendAdapter{successorAdapter: successorAdapter{stepAdapter: stepAdapter{pool: pool, done: make(chan struct{})}, notReady: 2}}
	pool.wake <- struct{}{}
	s := &Supervisor[int]{Pool: pool, Adapter: adapter, PollEvery: time.Hour, GateEvery: time.Millisecond, RetryEvery: time.Millisecond}
	ctx, cancel := context.WithCancel(context.Background())
	finished := make(chan struct{})
	go func() { s.Run(ctx); close(finished) }()
	select {
	case <-adapter.done:
	case <-time.After(5 * time.Second):
		cancel()
		<-finished
		t.Fatalf("written switch never reached the successor check: %s", strings.Join(adapter.steps, ","))
	}
	cancel()
	<-finished
	if got := strings.Join(adapter.steps, ","); strings.Count(got, "write") != 1 || !strings.HasSuffix(got, "successor:ready,done") {
		t.Fatalf("steps = %s", got)
	}
}
