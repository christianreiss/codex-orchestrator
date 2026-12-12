package grok

import (
	"testing"

	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/accountpool"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/communicator"
)

// A pushed account switch asks for a heartbeat at once, and only once.
func TestPushedAccountSwitchWakesTheSupervisor(t *testing.T) {
	pool := &accountpool.Context{}
	woken := func() bool {
		select {
		case <-pool.SwitchWake():
			return true
		default:
			return false
		}
	}
	ended := 0
	observe := authStatusObserver(pool, func() { ended++ })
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
	if ended != 0 {
		t.Fatal("a live session was ended")
	}
	if observe(communicator.AuthStatus{Fatal: true, SwitchSignal: 1}); ended != 1 {
		t.Fatal("a fatal status did not end the session")
	}
}
