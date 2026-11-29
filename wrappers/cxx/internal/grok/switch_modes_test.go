package grok

import (
	"context"
	"sync"
	"testing"

	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/accountpool"
)

type leaseRecorder struct {
	mu     sync.Mutex
	bodies []map[string]any
}

func (l *leaseRecorder) JSON(_ context.Context, _ string, path string, in, out any, _ int) error {
	body, _ := in.(map[string]any)
	l.mu.Lock()
	defer l.mu.Unlock()
	if path == "/auth/sessions" {
		l.bodies = append(l.bodies, body)
		*out.(*accountpool.LeaseResponse) = accountpool.LeaseResponse{AccountID: 3, SessionID: body["session_id"].(string), VerificationState: "verified"}
	}
	return nil
}

// A Grok launch capable of live switching states it with its lease only once
// the supervisor runs; one whose supervisor never starts (no private leader
// on the switcher's socket) states nothing.
func TestGrokLeaseStatesLiveOnlyWithARunningSupervisor(t *testing.T) {
	r, pool := runtimeFixture(t)
	pool.SessionID = "session-0123456789"
	client := &leaseRecorder{}
	a := NewSwitchAdapter(r, client, func(context.Context) (bool, error) { return false, nil }, nil, nil)
	if len(pool.StatedModes()) != 0 {
		t.Fatal("capability alone stated a mode")
	}
	stop := accountpool.StartArmedSupervisor[string](context.Background(), pool, client, pool, a, nil)
	stated := pool.StatedModes()
	stop()
	if len(stated) != 1 || stated[0] != accountpool.SwitchModeLive {
		t.Fatalf("stated %v", stated)
	}
}
