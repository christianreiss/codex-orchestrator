package lifecycle

import (
	"context"
	"io"
	"log/slog"
	"path/filepath"
	"sync"
	"testing"
	"time"

	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/accountpool"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/agentportal"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/persona/claude/orchestrator"
)

// A lease-less launch joins the pool only when its switch supervisor can
// start: a Claude lease is the claim that this launch executes the scope's
// switches (cxx 0.9.222).
func TestLateJoinHoldsALeaseOnlyWithASupervisor(t *testing.T) {
	oldFirst, oldEvery, oldWanted, oldJoin, oldSwitcher, oldReady := lateJoinFirst, lateJoinEvery, lateJoinWanted, lateJoin, lateSwitcher, lateSwitcherReady
	defer func() {
		lateJoinFirst, lateJoinEvery, lateJoinWanted, lateJoin, lateSwitcher, lateSwitcherReady = oldFirst, oldEvery, oldWanted, oldJoin, oldSwitcher, oldReady
	}()
	lateJoinFirst, lateJoinEvery = time.Millisecond, time.Millisecond
	lateJoinWanted = func(context.Context, *orchestrator.Client) bool { return true }
	var mu sync.Mutex
	ready, joins, switchers := false, 0, 0
	lateSwitcherReady = func() bool { mu.Lock(); defer mu.Unlock(); return ready }
	lateJoin = func(context.Context, *orchestrator.Client) (func(), *accountpool.LeaseResponse, error) {
		mu.Lock()
		defer mu.Unlock()
		joins++
		if !ready {
			t.Error("joined while no supervisor could start")
		}
		return func() {}, &accountpool.LeaseResponse{AccountID: 3}, nil
	}
	lateSwitcher = func(context.Context, *orchestrator.Client, *agentportal.ConnectionRuntime, *restartableAuthWatch, *slog.Logger) func() {
		mu.Lock()
		switchers++
		mu.Unlock()
		return func() {}
	}
	client := &orchestrator.Client{Pool: accountpool.Load("claude", filepath.Join(t.TempDir(), ".credentials.json"), "https://fleet")}
	logger := slog.New(slog.NewTextHandler(io.Discard, nil))
	stop := startLateJoin(context.Background(), client, nil, &restartableAuthWatch{start: func() func() { return func() {} }}, logger)
	time.Sleep(30 * time.Millisecond)
	mu.Lock()
	if joins != 0 {
		mu.Unlock()
		t.Fatalf("joined %d times without a supervisor", joins)
	}
	ready = true
	mu.Unlock()
	deadline := time.Now().Add(2 * time.Second)
	for {
		mu.Lock()
		done := switchers == 1
		mu.Unlock()
		if done || time.Now().After(deadline) {
			break
		}
		time.Sleep(time.Millisecond)
	}
	stop()
	mu.Lock()
	defer mu.Unlock()
	if joins != 1 || switchers != 1 {
		t.Fatalf("joins=%d switchers=%d", joins, switchers)
	}
}
