package lifecycle

import (
	"context"
	"testing"

	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/accountpool"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/communicator"
)

// A pushed account switch asks for a heartbeat at once, and only once.
func TestPushedAccountSwitchWakesTheSupervisor(t *testing.T) {
	t.Setenv("HOME", t.TempDir())
	t.Setenv("CODEX_HOME", t.TempDir())
	pool := &accountpool.Context{}
	woken := func() bool {
		select {
		case <-pool.SwitchWake():
			return true
		default:
			return false
		}
	}
	observe := authStatusObserver(context.Background(), pool)
	observe(communicator.AuthStatus{})
	if woken() {
		t.Fatal("a status without a switch woke the supervisor")
	}
	observe(communicator.AuthStatus{SwitchSignal: 1})
	if !woken() {
		t.Fatal("a pushed switch did not wake the supervisor")
	}
	observe(communicator.AuthStatus{SwitchSignal: 1})
	if woken() {
		t.Fatal("a repeated status woke the supervisor again")
	}
}
