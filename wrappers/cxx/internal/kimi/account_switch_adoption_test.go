package kimi

import (
	"context"
	"errors"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/accountpool"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/testhome"
)

type adoptionRecorder struct {
	mu     sync.Mutex
	bodies []map[string]any
}

func (c *adoptionRecorder) JSON(_ context.Context, _, path string, in, _ any, _ int) error {
	if path != "/auth/sessions/adopted" {
		return errors.New("unexpected " + path)
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	c.bodies = append(c.bodies, in.(map[string]any))
	return nil
}

func (c *adoptionRecorder) reports() []map[string]any {
	c.mu.Lock()
	defer c.mu.Unlock()
	return append([]map[string]any(nil), c.bodies...)
}

// turn is hook evidence the test moves: idle since boot until started.
type turn struct{ started atomic.Int64 }

func (tr *turn) idle() (bool, bool, time.Time) {
	if at := tr.started.Load(); at > 0 {
		return false, true, time.Unix(0, at)
	}
	return true, true, time.Now().Add(-time.Hour)
}

func TestKimiAdoptionIsReportedAtTheFirstTurnAfterTheSwitchNotAtTheWrite(t *testing.T) {
	testhome.Isolate(t)
	generation := int64(3)
	res := &accountpool.LeaseResponse{AccountID: 8, AccountLabel: "b", AccessTokenDigest: "digest-8", BindingGeneration: &generation}
	for _, tc := range []struct {
		name     string
		live     bool
		evidence string
	}{
		{"restart", false, accountpool.AdoptedResume},
		{"in place", true, accountpool.AdoptedReload},
	} {
		t.Run(tc.name, func(t *testing.T) {
			pool := &accountpool.Context{Engine: "kimi", SessionID: "lease-k", AccountID: 8, BindingGeneration: generation}
			client := &adoptionRecorder{}
			tr := &turn{}
			rs := &fakeRestarter{}
			a := &SwitchAdapter{Pool: pool, Client: client, Runtime: &fakeSwitchRuntime{account: 7, digest: "digest-7", live: tc.live}, Restarter: rs, TurnIdle: tr.idle,
				Adoption: &accountpool.AdoptionWatch{Pool: pool, Client: client, Every: 5 * time.Millisecond}}
			defer a.Adoption.Stop()
			// Hook evidence of the old process: settled idle.
			if _, ok, err := a.Write(context.Background(), res, "digest-7"); err != nil || !ok {
				t.Fatal(ok, err)
			}
			a.Done(7, "a", res, "digest-8", "quota_exhausted")
			if tc.live != (rs.stops == 0) {
				t.Fatalf("stops %d", rs.stops)
			}
			time.Sleep(60 * time.Millisecond)
			if got := client.reports(); len(got) != 0 {
				t.Fatalf("reported on the write: %v", got)
			}
			// The first turn of the (resumed) kimi-code.
			tr.started.Store(time.Now().UnixNano())
			deadline := time.Now().Add(5 * time.Second)
			for len(client.reports()) == 0 && time.Now().Before(deadline) {
				time.Sleep(5 * time.Millisecond)
			}
			a.ReportAdoptedAfter(res, tc.evidence, time.Now().Add(-time.Minute))
			time.Sleep(60 * time.Millisecond)
			got := client.reports()
			if len(got) != 1 {
				t.Fatalf("reports: %v", got)
			}
			if b := got[0]; b["account_id"] != int64(8) || b["binding_generation"] != int64(3) || b["evidence"] != tc.evidence || b["engine"] != "kimi" {
				t.Fatalf("report: %v", b)
			}
		})
	}
}

func TestKimiAdoptionReportedNowReplacesTheTurnWatch(t *testing.T) {
	testhome.Isolate(t)
	generation := int64(3)
	res := &accountpool.LeaseResponse{AccountID: 8, AccessTokenDigest: "digest-8", BindingGeneration: &generation}
	pool := &accountpool.Context{Engine: "kimi", SessionID: "lease-k", AccountID: 8, BindingGeneration: generation}
	client := &adoptionRecorder{}
	tr := &turn{}
	a := &SwitchAdapter{Pool: pool, Client: client, TurnIdle: tr.idle, Adoption: &accountpool.AdoptionWatch{Pool: pool, Client: client, Every: 5 * time.Millisecond}}
	defer a.Adoption.Stop()
	a.ReportAdoptedAfter(res, accountpool.AdoptedResume, time.Now())
	// The successor gate saw the resumed process ready.
	a.ReportAdoptedNow(res, accountpool.AdoptedResume)
	deadline := time.Now().Add(5 * time.Second)
	for len(client.reports()) == 0 && time.Now().Before(deadline) {
		time.Sleep(5 * time.Millisecond)
	}
	if len(client.reports()) != 1 {
		t.Fatal("an observed resume waited for the next turn")
	}
	// Done's turn watch for the same binding afterwards changes nothing.
	a.ReportAdoptedAfter(res, accountpool.AdoptedResume, time.Now())
	tr.started.Store(time.Now().Add(time.Second).UnixNano())
	time.Sleep(60 * time.Millisecond)
	if got := client.reports(); len(got) != 1 || got[0]["evidence"] != accountpool.AdoptedResume {
		t.Fatalf("reports: %v", got)
	}
}
