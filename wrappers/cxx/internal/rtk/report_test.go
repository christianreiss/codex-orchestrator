package rtk

import (
	"context"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/config"
)

func reportServer(t *testing.T, status *atomic.Int32, release <-chan struct{}) (*httptest.Server, *atomic.Int32) {
	t.Helper()
	count := new(atomic.Int32)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/host/rtk/report" {
			http.NotFound(w, r)
			return
		}
		_, _ = io.Copy(io.Discard, r.Body)
		if release != nil {
			<-release
		}
		count.Add(1)
		w.WriteHeader(int(status.Load()))
	}))
	t.Cleanup(srv.Close)
	return srv, count
}

func disabledPolicy(base, revision string) *config.Config {
	return &config.Config{Engine: "codex", Orchestrator: config.Orchestrator{BaseURL: base, APIKey: "fixture-key"},
		RTK: &config.RTKPolicy{Enabled: false, Protocol: 1, Version: Version, PolicyRevision: &revision, AdapterMode: "instructions"}}
}

func launchDisabled(t *testing.T, cfg *config.Config) {
	t.Helper()
	s, err := Prepare(context.Background(), cfg, nil, nil, t.TempDir(), io.Discard, "1.0.0")
	if err != nil {
		t.Fatal(err)
	}
	s.Close()
	pendingReports.Wait()
}

// GOBUS-13: a launch reports readiness only when it differs from the last
// report the server acknowledged, or when that one is getting old.
func TestReportOnlyOnChange(t *testing.T) {
	t.Setenv("HOME", t.TempDir())
	status := new(atomic.Int32)
	status.Store(http.StatusOK)
	srv, count := reportServer(t, status, nil)
	cfg := disabledPolicy(srv.URL, "rev-1")
	launchDisabled(t, cfg)
	launchDisabled(t, cfg)
	if got := count.Load(); got != 1 {
		t.Fatalf("two launches with RTK off sent %d reports, want 1", got)
	}
	launchDisabled(t, disabledPolicy(srv.URL, "rev-2"))
	if got := count.Load(); got != 2 {
		t.Fatalf("a changed policy sent %d reports in total, want 2", got)
	}
	// Another engine keeps its own acknowledgement.
	other := disabledPolicy(srv.URL, "rev-2")
	other.Engine = "kimi"
	launchDisabled(t, other)
	launchDisabled(t, disabledPolicy(srv.URL, "rev-2"))
	if got := count.Load(); got != 3 {
		t.Fatalf("engines share an acknowledgement: %d reports, want 3", got)
	}
	// The console treats a report older than a day as unknown.
	stamp, err := reportStatePath("codex")
	if err != nil {
		t.Fatal(err)
	}
	old := time.Now().Add(-reportRefreshAfter - time.Minute)
	if err := os.Chtimes(stamp, old, old); err != nil {
		t.Fatal(err)
	}
	launchDisabled(t, disabledPolicy(srv.URL, "rev-2"))
	if got := count.Load(); got != 4 {
		t.Fatalf("an old acknowledgement was not refreshed: %d reports, want 4", got)
	}
}

// A report the server did not acknowledge is sent again on the next launch.
func TestUnacknowledgedReportIsRetried(t *testing.T) {
	t.Setenv("HOME", t.TempDir())
	status := new(atomic.Int32)
	status.Store(http.StatusServiceUnavailable)
	srv, count := reportServer(t, status, nil)
	cfg := disabledPolicy(srv.URL, "rev-1")
	launchDisabled(t, cfg)
	status.Store(http.StatusOK)
	launchDisabled(t, cfg)
	launchDisabled(t, cfg)
	if got := count.Load(); got != 2 {
		t.Fatalf("got %d reports, want the refused one retried once", got)
	}
	if _, err := os.Stat(filepath.Join(os.Getenv("HOME"), ".cxx", "rtk")); err != nil {
		t.Fatal(err)
	}
}

// The report does not hold up the launch.
func TestReportDoesNotDelayLaunch(t *testing.T) {
	t.Setenv("HOME", t.TempDir())
	status := new(atomic.Int32)
	status.Store(http.StatusOK)
	release := make(chan struct{})
	srv, count := reportServer(t, status, release)
	var once sync.Once
	unblock := func() { once.Do(func() { close(release) }) }
	t.Cleanup(unblock) // runs before the server's Close
	start := time.Now()
	s, err := Prepare(context.Background(), disabledPolicy(srv.URL, "rev-1"), nil, nil, t.TempDir(), io.Discard, "1.0.0")
	if err != nil {
		t.Fatal(err)
	}
	s.Close()
	if took := time.Since(start); took > time.Second {
		t.Fatalf("launch waited %s for the report", took)
	}
	unblock()
	pendingReports.Wait()
	if count.Load() != 1 {
		t.Fatal("background report was not sent")
	}
}
