package communicator

import (
	"fmt"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/testhome"
)

func TestLifecycleStatsReportActualOwnerAndCurrentClientCounts(t *testing.T) {
	dir := testhome.SocketDir(t)
	var clients atomic.Int64
	clients.Store(3)
	socket := ownerSocket(t, dir, "status.sock", func(w http.ResponseWriter, r *http.Request) {
		if r.Method != "GET" || r.URL.Path != "/_comm/status" {
			t.Errorf("statistics attempted %s %s", r.Method, r.URL.Path)
		}
		fmt.Fprintf(w, `{"version":"test","pid":42,"owner_instance_id":"one","sessions":%d}`, clients.Load())
	})
	for _, tc := range []struct{ started bool }{{}, {started: true}} {
		t.Run(fmt.Sprint(tc), func(t *testing.T) {
			base := "https://lifecycle-stats.example"
			ep := &endpoint{base: base, socket: socket, startedPIDs: map[int]struct{}{99: {}}}
			if tc.started {
				ep.startedPIDs[42] = struct{}{}
			}
			registry.Store(base, ep)
			t.Cleanup(func() { registry.Delete(base) })
			stats := NewLifecycleStats(base)
			clients.Store(3)
			compact := "running"
			if tc.started {
				compact = "started"
			}
			if got, configured, ok := stats.StartSummary(); !configured || !ok || got != compact+" · pid 42 · ? sessions · 3 leases" {
				t.Fatalf("start summary=%q configured=%v ok=%v", got, configured, ok)
			}
			clients.Store(1)
			if got := stats.EndSummary(); got != "running · pid 42 · ? sessions · 1 lease" {
				t.Fatal(got)
			}
		})
	}
}

func TestLifecycleStatsExposeOwnerReplacementAndMissingCounts(t *testing.T) {
	dir := testhome.SocketDir(t)
	var body atomic.Value
	body.Store(`{"version":"old","pid":42,"owner_instance_id":"one","sessions":0}`)
	socket := ownerSocket(t, dir, "status.sock", func(w http.ResponseWriter, _ *http.Request) { fmt.Fprint(w, body.Load()) })
	base := "https://lifecycle-replacement.example"
	registry.Store(base, &endpoint{base: base, socket: socket})
	t.Cleanup(func() { registry.Delete(base) })
	stats := NewLifecycleStats(base)
	if got, _, _ := stats.StartSummary(); !strings.HasSuffix(got, "· ? sessions · 0 leases") {
		t.Fatal(got)
	}
	// Same PID with a different owner instance must still be identified.
	body.Store(`{"version":"new","pid":42,"owner_instance_id":"two"}`)
	if got := stats.EndSummary(); got != "owner changed · pid 42 · ? sessions · ? leases" {
		t.Fatal(got)
	}
	registry.Store(base, &endpoint{base: base, socket: filepath.Join(dir, "missing.sock")})
	if got := stats.EndSummary(); got != "unavailable" {
		t.Fatal(got)
	}
	if _, err := os.Stat(filepath.Join(dir, "missing.sock")); !os.IsNotExist(err) {
		t.Fatal("statistics started an owner")
	}
	if got, configured, ok := NewLifecycleStats("https://not-configured.example").StartSummary(); got != "" || configured || !ok {
		t.Fatalf("start summary=%q configured=%v ok=%v", got, configured, ok)
	}
}

func TestLifecycleStatsBoundAnUnresponsiveOwner(t *testing.T) {
	dir := testhome.SocketDir(t)
	socket := ownerSocket(t, dir, "slow.sock", func(_ http.ResponseWriter, r *http.Request) { <-r.Context().Done() })
	base := "https://lifecycle-slow.example"
	registry.Store(base, &endpoint{base: base, socket: socket})
	t.Cleanup(func() { registry.Delete(base) })
	started := time.Now()
	if got := NewLifecycleStats(base).EndSummary(); got != "unavailable" {
		t.Fatal(got)
	}
	if elapsed := time.Since(started); elapsed > time.Second {
		t.Fatalf("exit statistics blocked for %s", elapsed)
	}
}
