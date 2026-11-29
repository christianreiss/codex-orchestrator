package kimi

import (
	"context"
	"path/filepath"
	"sync"
	"testing"

	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/accountpool"
)

// leaseRecorder answers a lease restatement and records its bodies.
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

// A Kimi launch without the portal clears its adapter's modes: its lease
// must then state none, and a launch whose supervisor runs states restart
// (2026-11-29: the lease advertised restart at acquire and kept it).
func TestKimiLeaseStatesRestartOnlyWithARunningSupervisor(t *testing.T) {
	for _, tc := range []struct {
		name  string
		modes []string
	}{{"no portal", nil}, {"portal", []string{accountpool.SwitchModeRestart}}} {
		t.Run(tc.name, func(t *testing.T) {
			pool := accountpool.Load("kimi", filepath.Join(t.TempDir(), "auth.json"), "https://fleet")
			pool.AccountID, pool.SessionID, pool.SwitchModes = 3, "session-0123456789", []string{accountpool.SwitchModeRestart}
			client := &leaseRecorder{}
			adapter := &SwitchAdapter{Modes: tc.modes, Pool: pool, Client: client}
			stop := accountpool.StartArmedSupervisor(context.Background(), pool, client, UrgentOnly{SwitchPool: pool}, adapter, nil)
			stated := pool.StatedModes()
			stop()
			client.mu.Lock()
			defer client.mu.Unlock()
			if len(tc.modes) == 0 {
				if len(client.bodies) != 0 || len(stated) != 0 {
					t.Fatalf("a launch without a supervisor stated %v (%v)", stated, client.bodies)
				}
				return
			}
			if len(stated) != 1 || stated[0] != accountpool.SwitchModeRestart || len(client.bodies) != 1 {
				t.Fatalf("stated %v (%v)", stated, client.bodies)
			}
		})
	}
}
