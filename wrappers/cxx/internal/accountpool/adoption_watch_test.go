package accountpool

import (
	"context"
	"errors"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

// watchClient records adoption reports; err answers each of them.
type watchClient struct {
	mu     sync.Mutex
	bodies []map[string]any
	err    error
}

func (c *watchClient) JSON(_ context.Context, _, path string, in, _ any, _ int) error {
	if path != "/auth/sessions/adopted" {
		return errors.New("unexpected path " + path)
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	c.bodies = append(c.bodies, in.(map[string]any))
	return c.err
}

func (c *watchClient) reports() []map[string]any {
	c.mu.Lock()
	defer c.mu.Unlock()
	return append([]map[string]any(nil), c.bodies...)
}

func fastWatch(pool *Context, client Client) *AdoptionWatch {
	return &AdoptionWatch{Pool: pool, Client: client, Every: 5 * time.Millisecond, RetryEvery: 5 * time.Millisecond, MaxWait: 5 * time.Second}
}

func waitFor(t *testing.T, what string, cond func() bool) {
	t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for !cond() {
		if time.Now().After(deadline) {
			t.Fatal(what)
		}
		time.Sleep(5 * time.Millisecond)
	}
}

func TestAdoptionWatchReportsOnceWhenTheSignalIsSeen(t *testing.T) {
	pool := &Context{Engine: "kimi", SessionID: "lease-1", AccountID: 9, BindingGeneration: 4}
	client := &watchClient{}
	w := fastWatch(pool, client)
	var signal atomic.Bool
	var polls atomic.Int32
	seen := func() bool { polls.Add(1); return signal.Load() }
	w.Arm(context.Background(), 9, 0, AdoptedResume, seen)
	waitFor(t, "signal not polled", func() bool { return polls.Load() >= 3 })
	if got := client.reports(); len(got) != 0 {
		t.Fatalf("reported without the signal: %v", got)
	}
	signal.Store(true)
	waitFor(t, "no report after the signal", func() bool { return len(client.reports()) == 1 })
	// The same binding again (a repeated Done, a repair) is not reported twice.
	w.Arm(context.Background(), 9, 4, AdoptedResume, seen)
	w.Stop()
	got := client.reports()
	if len(got) != 1 {
		t.Fatalf("reports: %v", got)
	}
	// generation 0 at Arm took the pool's binding generation.
	if b := got[0]; b["account_id"] != int64(9) || b["binding_generation"] != int64(4) || b["evidence"] != AdoptedResume || b["session_id"] != "lease-1" || b["engine"] != "kimi" {
		t.Fatalf("body: %v", b)
	}
}

func TestAdoptionWatchSendsNothingWithoutTheSignalOrAfterTheBindingMoved(t *testing.T) {
	pool := &Context{Engine: "claude", SessionID: "lease-1", AccountID: 9, BindingGeneration: 4}
	client := &watchClient{}
	w := fastWatch(pool, client)
	w.MaxWait = 50 * time.Millisecond
	w.Arm(context.Background(), 9, 4, AdoptedReload, func() bool { return false })
	time.Sleep(100 * time.Millisecond)
	w.Stop()
	if got := client.reports(); len(got) != 0 {
		t.Fatalf("reported without a signal: %v", got)
	}
	// A newer switch moved the binding before the signal came.
	w.MaxWait = 5 * time.Second
	var signal atomic.Bool
	w.Arm(context.Background(), 9, 4, AdoptedReload, signal.Load)
	pool.mu.Lock()
	pool.AccountID, pool.BindingGeneration = 11, 5
	pool.mu.Unlock()
	signal.Store(true)
	time.Sleep(50 * time.Millisecond)
	w.Stop()
	if got := client.reports(); len(got) != 0 {
		t.Fatalf("reported a binding that moved on: %v", got)
	}
	// A launch without a lease reports nothing.
	leaseless := fastWatch(&Context{Engine: "claude", AccountID: 9}, client)
	leaseless.Report(context.Background(), 9, 4, AdoptedReload)
	leaseless.Stop()
	if got := client.reports(); len(got) != 0 {
		t.Fatalf("lease-less launch reported: %v", got)
	}
}

func TestAdoptionWatchAsksAServerWithoutTheRouteOnce(t *testing.T) {
	pool := &Context{Engine: "grok", SessionID: "lease-1", AccountID: 9, BindingGeneration: 4}
	client := &watchClient{err: adoptedErr{404, `POST /auth/sessions/adopted -> 404: {"error":{"message":"Route not found"}}`}}
	w := fastWatch(pool, client)
	w.Report(context.Background(), 9, 4, AdoptedPrincipal)
	waitFor(t, "not asked", func() bool { return len(client.reports()) == 1 })
	w.Stop()
	pool.mu.Lock()
	pool.AccountID, pool.BindingGeneration = 11, 5
	pool.mu.Unlock()
	w.Report(context.Background(), 11, 5, AdoptedPrincipal)
	w.Stop()
	if got := client.reports(); len(got) != 1 {
		t.Fatalf("a server without the route was asked %d times", len(got))
	}
}

func TestAdoptionWatchRetriesAFailedReportABoundedNumberOfTimes(t *testing.T) {
	pool := &Context{Engine: "kimi", SessionID: "lease-1", AccountID: 9, BindingGeneration: 4}
	client := &watchClient{err: adoptedErr{503, "unavailable"}}
	w := fastWatch(pool, client)
	w.Report(context.Background(), 9, 4, AdoptedResume)
	waitFor(t, "report not retried", func() bool { return len(client.reports()) >= adoptionReportTries })
	time.Sleep(50 * time.Millisecond)
	w.Stop()
	if got := client.reports(); len(got) != adoptionReportTries {
		t.Fatalf("tries: %d", len(got))
	}
	// A refusal (4xx other than the missing route) is not retried.
	refused := &watchClient{err: adoptedErr{409, "account_switch_stale"}}
	w = fastWatch(pool, refused)
	w.Report(context.Background(), 9, 4, AdoptedResume)
	waitFor(t, "not asked", func() bool { return len(refused.reports()) == 1 })
	time.Sleep(50 * time.Millisecond)
	w.Stop()
	if got := refused.reports(); len(got) != 1 {
		t.Fatalf("refusal retried: %d", len(got))
	}
}

// plainHTTPErr is the Codex orchestrator client's error (used by Grok and
// Kimi): a status, and the body only in the error text.
type plainHTTPErr struct {
	status int
	body   string
}

func (e plainHTTPErr) Error() string   { return "POST /auth/sessions/adopted -> 404: " + e.body }
func (e plainHTTPErr) HTTPStatus() int { return e.status }

func TestReportAdoptedRecognisesAMissingRouteInAPlainClientError(t *testing.T) {
	c := &Context{Engine: "kimi", SessionID: "lease-1"}
	client := &adoptedClient{err: plainHTTPErr{404, `{"error":{"message":"Account session not found"}}`}}
	if err := c.ReportAdopted(context.Background(), client, 9, 4, AdoptedResume); err == nil || errors.Is(err, ErrAdoptedUnsupported) {
		t.Fatalf("session 404: %v", err)
	}
	client.err = plainHTTPErr{404, `{"error":{"message":"Route not found"}}`}
	if err := c.ReportAdopted(context.Background(), client, 9, 4, AdoptedResume); !errors.Is(err, ErrAdoptedUnsupported) {
		t.Fatalf("missing route: %v", err)
	}
}

func TestAdoptionWatchKeepsAPendingWatchForTheSameBinding(t *testing.T) {
	pool := &Context{Engine: "kimi", SessionID: "lease-1", AccountID: 9, BindingGeneration: 4}
	client := &watchClient{}
	w := fastWatch(pool, client)
	defer w.Stop()
	var signal atomic.Bool
	var polls atomic.Int32
	w.Arm(context.Background(), 9, 4, AdoptedResume, func() bool { polls.Add(1); return signal.Load() })
	waitFor(t, "first watch not polling", func() bool { return polls.Load() >= 2 })
	// A later arm for the same binding (Done after the gate) does not put
	// the running watch back to waiting for something else.
	w.Arm(context.Background(), 9, 4, AdoptedReload, func() bool { return false })
	signal.Store(true)
	waitFor(t, "the first watch was replaced", func() bool { return len(client.reports()) == 1 })
	if got := client.reports()[0]["evidence"]; got != AdoptedResume {
		t.Fatalf("evidence %v", got)
	}
	// An observed signal (Report) does replace a watch still waiting.
	pool.mu.Lock()
	pool.AccountID, pool.BindingGeneration = 11, 5
	pool.mu.Unlock()
	w.Arm(context.Background(), 11, 5, AdoptedResume, func() bool { return false })
	w.Report(context.Background(), 11, 5, AdoptedResume)
	waitFor(t, "an observed signal waited for the turn watch", func() bool { return len(client.reports()) == 2 })
}
