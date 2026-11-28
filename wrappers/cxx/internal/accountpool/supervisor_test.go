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
