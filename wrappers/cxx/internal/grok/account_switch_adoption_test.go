package grok

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/accountpool"
	orchestrator "github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/persona/codex/orchestrator"
)

// adoptedSwitchServer is fakeSwitchServer plus the adoption route.
type adoptedSwitchServer struct {
	*fakeSwitchServer
	mu      sync.Mutex
	reports []map[string]any
}

func (f *adoptedSwitchServer) ServeHTTP(w http.ResponseWriter, req *http.Request) {
	if req.URL.Path != "/auth/sessions/adopted" {
		f.fakeSwitchServer.ServeHTTP(w, req)
		return
	}
	var body map[string]any
	_ = json.NewDecoder(req.Body).Decode(&body)
	f.mu.Lock()
	f.reports = append(f.reports, body)
	f.mu.Unlock()
	_, _ = w.Write([]byte(`{}`))
}

func (f *adoptedSwitchServer) adopted() []map[string]any {
	f.mu.Lock()
	defer f.mu.Unlock()
	return append([]map[string]any(nil), f.reports...)
}

func fastConfirm(t *testing.T, wait time.Duration) {
	t.Helper()
	w, p := switchConfirmWait, switchConfirmPoll
	switchConfirmWait, switchConfirmPoll = wait, 10*time.Millisecond
	t.Cleanup(func() { switchConfirmWait, switchConfirmPoll = w, p })
}

// adoptionSwitch runs a supervisor over a Grok launch whose leader answers
// with bearer; it returns the adapter, the server and a channel of Done.
func adoptionSwitch(t *testing.T, bearer func(*SwitchAdapter) (string, error)) (*SwitchAdapter, *adoptedSwitchServer, chan int64) {
	t.Helper()
	fastSwitchGate(t)
	r, pool := initializedFixture(t)
	fake := &adoptedSwitchServer{fakeSwitchServer: &fakeSwitchServer{pool: pool}}
	server := httptest.NewServer(fake)
	t.Cleanup(server.Close)
	client, err := orchestrator.New(orchestrator.Options{BaseURL: server.URL})
	if err != nil {
		t.Fatal(err)
	}
	client.Pool = pool
	r.Client = client
	a := NewSwitchAdapter(r, client, func(context.Context) (bool, error) { return true, nil }, nil, nil)
	a.LeaderBearer = func(context.Context) (string, error) { return bearer(a) }
	a.Adoption = &accountpool.AdoptionWatch{Pool: pool, Client: client, Every: 5 * time.Millisecond}
	done := make(chan int64, 4)
	a.OnDone = func(_ int64, _ string, res *accountpool.LeaseResponse, _ string) { done <- res.AccountID }
	ctx, cancel := context.WithCancel(context.Background())
	stopped := make(chan struct{})
	go func() {
		defer close(stopped)
		(&accountpool.Supervisor[string]{Pool: pool, Adapter: a, PollEvery: 50 * time.Millisecond, GateEvery: 20 * time.Millisecond, RetryEvery: 20 * time.Millisecond}).Run(ctx)
	}()
	t.Cleanup(func() { cancel(); <-stopped; a.Adoption.Stop() })
	return a, fake, done
}

func TestGrokSwitchCompletesAndReportsOnceTheLeaderServesTheNewBearer(t *testing.T) {
	fastConfirm(t, time.Second)
	var calls atomic.Int32
	var flagged atomic.Bool
	a, fake, done := adoptionSwitch(t, func(a *SwitchAdapter) (string, error) {
		// The leader's watcher swaps after its debounce: the first answers
		// still name the old bearer.
		if calls.Add(1) <= 3 {
			if !a.RepairSince().IsZero() {
				flagged.Store(true)
			}
			return tokenDigest("access-first"), nil
		}
		return tokenDigest("access-second"), nil
	})
	select {
	case account := <-done:
		if account != switchTarget {
			t.Fatalf("done for #%d", account)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("switch not completed after the leader confirmed")
	}
	if !flagged.Load() {
		t.Fatal("repair flag not held while the leader served the old bearer")
	}
	if a.RepairPending() {
		t.Fatal("repair left pending after confirmation")
	}
	deadline := time.Now().Add(5 * time.Second)
	for len(fake.adopted()) == 0 && time.Now().Before(deadline) {
		time.Sleep(5 * time.Millisecond)
	}
	time.Sleep(100 * time.Millisecond)
	got := fake.adopted()
	if len(got) != 1 {
		t.Fatalf("adoption reports: %v", got)
	}
	if b := got[0]; b["engine"] != "grok" || b["session_id"] != "fixture-lease" || b["account_id"] != float64(switchTarget) || b["binding_generation"] != float64(2) || b["evidence"] != accountpool.AdoptedPrincipal {
		t.Fatalf("report: %v", b)
	}
	select {
	case account := <-done:
		t.Fatalf("second done for #%d", account)
	default:
	}
}

func TestGrokSwitchIsNotDoneWhileTheLeaderServesTheOldBearer(t *testing.T) {
	fastConfirm(t, 30*time.Millisecond)
	a, fake, done := adoptionSwitch(t, func(*SwitchAdapter) (string, error) { return tokenDigest("access-first"), nil })
	select {
	case account := <-done:
		t.Fatalf("done for #%d without the leader's confirmation", account)
	case <-time.After(700 * time.Millisecond):
	}
	if digest, native, _ := a.rt.onDisk(); native != switchTarget || digest != tokenDigest("access-second") {
		t.Fatalf("switch not written: #%d", native)
	}
	if !a.RepairPending() {
		t.Fatal("repair flag cleared on the write alone")
	}
	if got := fake.adopted(); len(got) != 0 {
		t.Fatalf("adoption reported without confirmation: %v", got)
	}
}

func TestGrokSwitchCompletesWithoutAReportWhenTheLeaderCannotBeAsked(t *testing.T) {
	fastConfirm(t, time.Second)
	var calls atomic.Int32
	a, fake, done := adoptionSwitch(t, func(*SwitchAdapter) (string, error) {
		calls.Add(1)
		return "", ErrLeaderBearerUnsupported
	})
	select {
	case <-done:
	case <-time.After(5 * time.Second):
		t.Fatal("switch blocked by a leader that cannot be asked")
	}
	// Asked once per launch, also by a later repair check.
	if ready, err := a.SuccessorReady(context.Background(), 0); !ready || err != nil {
		t.Fatalf("later check: %v %v", ready, err)
	}
	time.Sleep(100 * time.Millisecond)
	if calls.Load() != 1 {
		t.Fatalf("leader asked %d times", calls.Load())
	}
	if got := fake.adopted(); len(got) != 0 {
		t.Fatalf("adoption reported without confirmation: %v", got)
	}
}

func TestGrokConfirmationIsBoundedByTheClockForASlowLeader(t *testing.T) {
	fastConfirm(t, 100*time.Millisecond)
	r, pool := initializedFixture(t)
	a := NewSwitchAdapter(r, nil, func(context.Context) (bool, error) { return true, nil }, nil, nil)
	a.Adoption = &accountpool.AdoptionWatch{Pool: pool}
	// A leader that answers only when the caller gives up.
	a.LeaderBearer = func(ctx context.Context) (string, error) {
		<-ctx.Done()
		return "", ctx.Err()
	}
	started := time.Now()
	if ready, err := a.SuccessorReady(context.Background(), 0); ready || err == nil {
		t.Fatalf("ready=%v err=%v", ready, err)
	}
	if took := time.Since(started); took > time.Second {
		t.Fatalf("a slow leader held the supervisor for %v", took)
	}
}
