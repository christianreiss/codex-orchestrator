package accountpool

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"testing"
	"time"
)

type refusal struct {
	status int
	code   string
}

func (r *refusal) Error() string     { return fmt.Sprintf("switch -> %d: %s", r.status, r.code) }
func (r *refusal) HTTPStatus() int   { return r.status }
func (r *refusal) ErrorCode() string { return r.code }

// refusingAdapter commits nothing: the server refuses with err.
type refusingAdapter struct {
	stepAdapter
	err error
}

func (a *refusingAdapter) Commit(context.Context, SwitchDirective) (*LeaseResponse, error) {
	a.add("commit")
	return nil, a.err
}

// Grok/Kimi (2026-11-29): the server refuses a commit to a target whose login
// is not proven right now (409 account_switch_target_unproven, the request is
// withdrawn) or unavailable, and a 401 used to count as retryable. None of
// them may loop: the directive is dropped and the session keeps its account.
func TestPerformDropsASwitchTheServerRefusedForGood(t *testing.T) {
	for _, tc := range []struct {
		err  error
		want SwitchOutcome
	}{
		{&refusal{http.StatusConflict, "account_switch_target_unproven"}, SwitchDropped},
		{&refusal{http.StatusConflict, "account_switch_target_unavailable"}, SwitchDropped},
		{&refusal{http.StatusConflict, "account_switch_stale"}, SwitchDropped},
		{&refusal{http.StatusConflict, "account_switch_unsupported_engine"}, SwitchDropped},
		{&refusal{http.StatusUnauthorized, ""}, SwitchDropped},
		{&refusal{http.StatusServiceUnavailable, "runner_unreachable"}, SwitchRetry},
		{errors.New("connection reset"), SwitchRetry},
	} {
		pool := &fakeSupervisorPool{pending: &SwitchDirective{AccountID: 7, BindingGeneration: 3}, wake: make(chan struct{}, 1)}
		adapter := &refusingAdapter{stepAdapter: stepAdapter{pool: pool, done: make(chan struct{})}, err: tc.err}
		s := &Supervisor[int]{Pool: pool, Adapter: adapter}
		outcome, committed, err := s.Perform(context.Background(), *pool.Pending())
		if outcome != tc.want || committed != nil || err == nil {
			t.Errorf("%v: outcome=%v committed=%v err=%v, want %v", tc.err, outcome, committed, err, tc.want)
		}
		if dropped := pool.Pending() == nil; dropped != (tc.want == SwitchDropped) {
			t.Errorf("%v: directive dropped=%v", tc.err, dropped)
		}
		if want := SwitchErrorCode(tc.err) == "account_switch_unsupported_engine"; (pool.unsupported == 1) != want {
			t.Errorf("%v: DropUnsupported calls=%d", tc.err, pool.unsupported)
		}
	}
}

// A heartbeat that repeats a refused request unchanged does not arm it again
// for SwitchDropHold. The same request issued again (new requested_at, e.g.
// once the target is proven) and a new binding generation arm at once.
func TestDroppedDirectiveIsNotReArmedByTheNextHeartbeat(t *testing.T) {
	c := boundContext(t)
	directive := `{"account_id":3,"binding_generation":2,"account_switch":{"account_id":7,"binding_generation":2,"reason":"policy","requested_at":"2026-11-29T08:00:00Z"}}`
	reissued := `{"account_id":3,"binding_generation":2,"account_switch":{"account_id":7,"binding_generation":2,"reason":"policy","requested_at":"2026-11-29T08:00:20Z"}}`
	client := &beatClient{responses: []string{directive, directive, reissued, reissued,
		`{"account_id":3,"binding_generation":3,"account_switch":{"account_id":7,"binding_generation":3,"reason":"policy"}}`}}
	_ = c.Heartbeat(context.Background(), client)
	d := c.Pending()
	if d == nil {
		t.Fatal("directive not armed")
	}
	c.DropPending(*d)
	_ = c.Heartbeat(context.Background(), client)
	if c.Pending() != nil {
		t.Fatalf("refused directive re-armed: %+v", c.Pending())
	}
	_ = c.Heartbeat(context.Background(), client)
	d = c.Pending()
	if d == nil || d.RequestedAt != "2026-11-29T08:00:20Z" {
		t.Fatalf("re-issued request held back: %+v", d)
	}
	c.DropPending(*d)
	_ = c.Heartbeat(context.Background(), client)
	if c.Pending() != nil {
		t.Fatalf("refused re-issue re-armed: %+v", c.Pending())
	}
	_ = c.Heartbeat(context.Background(), client)
	if d := c.Pending(); d == nil || d.BindingGeneration != 3 {
		t.Fatalf("new directive not armed: %+v", d)
	}
}

// An account_switch_unsupported_engine refusal while this launch is armed
// (a sibling may still be arming, which empties the scope's modes) holds
// the directive for SwitchUnarmedHold only; an unarmed launch keeps the
// full SwitchDropHold.
func TestUnsupportedRefusalOfAnArmedLaunchIsHeldBriefly(t *testing.T) {
	directive := `{"account_id":3,"binding_generation":2,"account_switch":{"account_id":7,"binding_generation":2,"reason":"policy","requested_at":"2026-11-29T08:00:00Z"}}`
	for _, armed := range []bool{true, false} {
		c := boundContext(t)
		if armed {
			c.armedModes = []string{SwitchModeRestart}
		}
		client := &beatClient{responses: []string{directive, directive, directive, directive, directive, directive, directive, directive}}
		_ = c.Heartbeat(context.Background(), client)
		d := c.Pending()
		if d == nil {
			t.Fatal("directive not armed")
		}
		c.DropUnsupported(*d)
		_ = c.Heartbeat(context.Background(), client)
		if c.Pending() != nil {
			t.Fatalf("armed=%v: re-armed at once", armed)
		}
		c.mu.Lock()
		c.dropped.At = c.dropped.At.Add(-SwitchUnarmedHold - time.Second)
		c.mu.Unlock()
		_ = c.Heartbeat(context.Background(), client)
		if got := c.Pending() != nil; got != armed {
			t.Fatalf("armed=%v: re-armed after %v = %v", armed, SwitchUnarmedHold, got)
		}
	}
}
