package cron

import (
	"context"
	"encoding/json"
	"encoding/pem"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/config"
	coreupdate "github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/update"
)

func TestEnsureCronPathPrependsLocalBin(t *testing.T) {
	t.Setenv("PATH", "/usr/bin:/bin")
	ensureCronPath()
	got := strings.Split(os.Getenv("PATH"), ":")
	want := []string{"/usr/local/sbin", "/usr/local/bin", "/usr/bin", "/bin"}
	if strings.Join(got, ":") != strings.Join(want, ":") {
		t.Fatalf("PATH = %q, want %q", strings.Join(got, ":"), strings.Join(want, ":"))
	}
}

func TestTickHonorsConfiguredCAForCheckAndReport(t *testing.T) {
	t.Setenv("HOME", t.TempDir())
	t.Setenv("CODEX_HOME", t.TempDir())
	t.Setenv("CDX_CODEX_BIN", "/does/not/exist")
	t.Setenv("CXX_CRON_COORDINATED", "1")
	stubManagedSync(t)
	var checks, reports atomic.Int32
	server := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch r.URL.Path {
		case "/cron/check":
			checks.Add(1)
			_, _ = w.Write([]byte(`{"action":"no_update"}`))
		case "/cron/report":
			reports.Add(1)
			_, _ = w.Write([]byte(`{"recorded":true}`))
		default:
			t.Errorf("unexpected maintenance request %s", r.URL.Path)
			http.NotFound(w, r)
		}
	}))
	defer server.Close()
	bundle := filepath.Join(t.TempDir(), "ca.pem")
	if err := os.WriteFile(bundle, pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: server.Certificate().Raw}), 0o600); err != nil {
		t.Fatal(err)
	}
	cfg := minimalCfg(t, server.URL)
	cfg.Orchestrator.CABundlePath = &bundle
	res, err := TickWithOptions(context.Background(), cfg, false)
	if err != nil || !res.Reported || checks.Load() != 1 || reports.Load() != 1 {
		t.Fatalf("custom-CA maintenance=%+v checks=%d reports=%d err=%v", res, checks.Load(), reports.Load(), err)
	}
}

func TestTickRejectsNativeUpdateWithoutTarget(t *testing.T) {
	t.Setenv("HOME", t.TempDir())
	t.Setenv("CDX_CODEX_BIN", "/does/not/exist")
	stubManagedSync(t)
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/cron/check" {
			t.Errorf("malformed update continued to %s", r.URL.Path)
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"action":"update"}`))
	}))
	defer server.Close()
	res, err := TickWithOptions(context.Background(), minimalCfg(t, server.URL), false)
	if err == nil || !strings.Contains(err.Error(), "without target") || res.CodexAction == "updated" || res.Reported {
		t.Fatalf("missing native target=%+v err=%v", res, err)
	}
}

// minimalCfg is a hand-crafted config struct that bypasses the loader and
// signature verification — it's only used to drive Tick against an httptest
// server.
func minimalCfg(t *testing.T, baseURL string) *config.Config {
	t.Helper()
	home := t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("CODEX_HOME", filepath.Join(home, ".codex"))
	t.Setenv("XDG_RUNTIME_DIR", filepath.Join(home, "run"))
	return &config.Config{
		SchemaVersion: config.SchemaVersion,
		Engine:        config.EngineCodex,
		Orchestrator: config.Orchestrator{
			BaseURL: baseURL,
			APIKey:  "sk-cdx-test-12345",
		},
		Host: config.Host{ID: 1, FQDN: "h.test"},
		Wrapper: config.Wrapper{
			Version:      "dev",
			BinaryURL:    "https://example.invalid/x",
			BinarySHA256: strings.Repeat("a", 64),
		},
	}
}

func TestTickNoUpdateReportsAndReturns(t *testing.T) {
	t.Setenv("CDX_CODEX_BIN", "/does/not/exist") // codex.Version() returns "unknown"
	t.Setenv("PATH", "")

	var checkCalls, reportCalls int32
	mux := http.NewServeMux()
	mux.HandleFunc("/cron/check", func(w http.ResponseWriter, r *http.Request) {
		atomic.AddInt32(&checkCalls, 1)
		_ = json.NewEncoder(w).Encode(map[string]any{
			"action": "no_update",
			"wrapper": map[string]any{
				"action": "no_update",
			},
		})
	})
	mux.HandleFunc("/cron/report", func(w http.ResponseWriter, r *http.Request) {
		atomic.AddInt32(&reportCalls, 1)
		body, _ := readAll(r)
		if !strings.Contains(body, `"engine":"codex"`) {
			t.Errorf("report missing engine: %s", body)
		}
		_, _ = w.Write([]byte(`{"recorded":true}`))
	})
	srv := httptest.NewServer(mux)
	t.Cleanup(srv.Close)

	cfg := minimalCfg(t, srv.URL)
	stubManagedSync(t)
	res, err := TickWithOptions(context.Background(), cfg, false)
	if err != nil {
		t.Fatalf("Tick: %v", err)
	}
	if !res.Reported {
		t.Errorf("expected Reported=true; got %+v", res)
	}
	if checkCalls != 1 || reportCalls != 1 {
		t.Errorf("calls: check=%d report=%d", checkCalls, reportCalls)
	}
}

func TestTickDisableStillSyncsAndReportsWithoutRemovingSchedule(t *testing.T) {
	t.Setenv("CDX_CODEX_BIN", "/does/not/exist")
	t.Setenv("PATH", "")

	mux := http.NewServeMux()
	mux.HandleFunc("/cron/check", func(w http.ResponseWriter, r *http.Request) {
		_ = json.NewEncoder(w).Encode(map[string]any{
			"action": "disable",
			"wrapper": map[string]any{
				"action": "no_update",
			},
		})
	})
	mux.HandleFunc("/cron/report", func(w http.ResponseWriter, r *http.Request) {
		_, _ = w.Write([]byte(`{"recorded":true}`))
	})
	srv := httptest.NewServer(mux)
	t.Cleanup(srv.Close)

	cfg := minimalCfg(t, srv.URL)
	stubManagedSync(t)
	res, err := TickWithOptions(context.Background(), cfg, false)
	if err != nil {
		t.Fatalf("Tick disable: %v", err)
	}
	if res.WrapperAction != "disable" || res.CodexAction != "disable" {
		t.Errorf("expected disabled actions; got %+v", res)
	}
	if !res.Reported {
		t.Fatal("disabled engine did not report its content maintenance")
	}
}

func TestTickWrapperUpdateLoopGuard(t *testing.T) {
	t.Setenv("CODEX_WRAPPER_RESTARTED", "1")
	t.Setenv("CDX_CODEX_BIN", "/does/not/exist")
	t.Setenv("PATH", "")

	mux := http.NewServeMux()
	mux.HandleFunc("/cron/check", func(w http.ResponseWriter, r *http.Request) {
		_ = json.NewEncoder(w).Encode(map[string]any{
			"action": "no_update",
			"wrapper": map[string]any{
				"action":         "update",
				"target_version": "9.9.9",
				"sha256":         strings.Repeat("a", 64),
				"url":            "/wrapper/v2/download/cdx",
			},
		})
	})
	srv := httptest.NewServer(mux)
	t.Cleanup(srv.Close)

	cfg := minimalCfg(t, srv.URL)
	stubManagedSync(t)
	_, err := TickWithOptions(context.Background(), cfg, false)
	if err == nil {
		t.Fatal("expected loop-detected error")
	}
	if !strings.Contains(err.Error(), "wrapper update loop detected") {
		t.Errorf("unexpected err: %v", err)
	}
}

func TestTickWrapperUpdateRefusesIncompleteMetadata(t *testing.T) {
	t.Setenv("CODEX_WRAPPER_RESTARTED", "")
	t.Setenv("CDX_CODEX_BIN", "/does/not/exist")
	t.Setenv("PATH", "")

	mux := http.NewServeMux()
	mux.HandleFunc("/cron/check", func(w http.ResponseWriter, r *http.Request) {
		_ = json.NewEncoder(w).Encode(map[string]any{
			"action": "no_update",
			"wrapper": map[string]any{
				"action":         "update",
				"target_version": "9.9.9",
				// missing sha256/url on purpose
			},
		})
	})
	srv := httptest.NewServer(mux)
	t.Cleanup(srv.Close)

	cfg := minimalCfg(t, srv.URL)
	stubManagedSync(t)
	_, err := TickWithOptions(context.Background(), cfg, false)
	if err == nil {
		t.Fatal("expected metadata-incomplete error")
	}
	if !strings.Contains(err.Error(), "metadata incomplete") {
		t.Errorf("unexpected err: %v", err)
	}
}

func TestTickReportRetriesThenFails(t *testing.T) {
	t.Setenv("CODEX_WRAPPER_RESTARTED", "")
	t.Setenv("CDX_CODEX_BIN", "/does/not/exist")
	t.Setenv("PATH", "")

	var reportCalls int32
	mux := http.NewServeMux()
	mux.HandleFunc("/cron/check", func(w http.ResponseWriter, r *http.Request) {
		_ = json.NewEncoder(w).Encode(map[string]any{
			"action": "no_update",
			"wrapper": map[string]any{
				"action": "no_update",
			},
		})
	})
	mux.HandleFunc("/cron/report", func(w http.ResponseWriter, r *http.Request) {
		atomic.AddInt32(&reportCalls, 1)
		w.WriteHeader(500)
	})
	srv := httptest.NewServer(mux)
	t.Cleanup(srv.Close)

	cfg := minimalCfg(t, srv.URL)
	// Shorten time.After by using a cancellable context that completes after
	// the second attempt. The 2s retry sleep will be cut short by ctx.
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	go func() {
		// Wait long enough for at least one /cron/check + first /cron/report.
		// Then cancel during the 2s backoff before the second report attempt.
		for atomic.LoadInt32(&reportCalls) < 1 {
		}
		cancel()
	}()
	stubManagedSync(t)
	_, err := TickWithOptions(ctx, cfg, false)
	if err == nil {
		t.Fatal("expected report failure error")
	}
}

func readAll(r *http.Request) (string, error) {
	b := make([]byte, 4096)
	n, _ := r.Body.Read(b)
	return string(b[:n]), nil
}

// stubManagedSync keeps a tick's content-sync step out of the test process:
// lifecycle.Run would take the host's real cdx lock and talk to an orchestrator
// these tests do not stand up. Tests that care about the step swap it themselves.
func stubManagedSync(t *testing.T) {
	t.Helper()
	previous := syncManagedContent
	syncManagedContent = func(context.Context, *config.Config, bool) error { return nil }
	t.Cleanup(func() { syncManagedContent = previous })
}

// TestTickSyncsManagedContentAfterEngineUpdate pins the reason this exists: an
// idle host that never launches an engine still has to converge on fleet config.
func TestTickSyncsManagedContentAfterEngineUpdate(t *testing.T) {
	t.Setenv("CDX_CODEX_BIN", "/does/not/exist")
	t.Setenv("PATH", "")
	previous := syncManagedContent
	calls := 0
	reported := false
	syncManagedContent = func(context.Context, *config.Config, bool) error {
		calls++
		if !reported {
			t.Error("managed config sync ran before the installed native version was reported")
		}
		return nil
	}
	t.Cleanup(func() { syncManagedContent = previous })

	mux := http.NewServeMux()
	mux.HandleFunc("/cron/check", func(w http.ResponseWriter, _ *http.Request) {
		_ = json.NewEncoder(w).Encode(map[string]any{
			"action":  "no_update",
			"wrapper": map[string]any{"action": "no_update"},
		})
	})
	mux.HandleFunc("/cron/report", func(w http.ResponseWriter, _ *http.Request) {
		reported = true
		_, _ = w.Write([]byte(`{"recorded":true}`))
	})
	srv := httptest.NewServer(mux)
	t.Cleanup(srv.Close)

	res, err := TickWithOptions(context.Background(), minimalCfg(t, srv.URL), false)
	if err != nil {
		t.Fatalf("Tick: %v", err)
	}
	if calls != 1 {
		t.Fatalf("managed content sync ran %d times, want 1", calls)
	}
	if res.SyncAction != "" {
		t.Fatalf("healthy sync reported %q", res.SyncAction)
	}
}

// A failed content sync must be retryable while installed versions are still reported.
func TestTickReportsVersionsAndFailsWhenContentSyncFails(t *testing.T) {
	t.Setenv("CDX_CODEX_BIN", "/does/not/exist")
	t.Setenv("PATH", "")
	previous := syncManagedContent
	syncManagedContent = func(context.Context, *config.Config, bool) error {
		return errors.New("launch refused: host disabled")
	}
	t.Cleanup(func() { syncManagedContent = previous })

	var reported int32
	mux := http.NewServeMux()
	mux.HandleFunc("/cron/check", func(w http.ResponseWriter, _ *http.Request) {
		_ = json.NewEncoder(w).Encode(map[string]any{
			"action":  "no_update",
			"wrapper": map[string]any{"action": "no_update"},
		})
	})
	mux.HandleFunc("/cron/report", func(w http.ResponseWriter, _ *http.Request) {
		atomic.AddInt32(&reported, 1)
		_, _ = w.Write([]byte(`{"recorded":true}`))
	})
	srv := httptest.NewServer(mux)
	t.Cleanup(srv.Close)

	res, err := TickWithOptions(context.Background(), minimalCfg(t, srv.URL), false)
	if err == nil || !strings.Contains(err.Error(), "Configuration sync") {
		t.Fatalf("failed content sync reported success: %v", err)
	}
	if res.SyncAction != "failed" {
		t.Fatalf("SyncAction = %q, want failed", res.SyncAction)
	}
	if !res.Reported || atomic.LoadInt32(&reported) != 1 {
		t.Fatalf("tick stopped reporting after a sync failure: %+v", res)
	}
}

// TestTickSkipsSyncWhenWrapperUpdatePathTaken: the wrapper-update branch execs
// or fails; either way this tick must not sync with the code it just replaced.
func TestTickSkipsSyncWhenWrapperUpdatePathTaken(t *testing.T) {
	t.Setenv("CODEX_WRAPPER_RESTARTED", "1")
	t.Setenv("CDX_CODEX_BIN", "/does/not/exist")
	t.Setenv("PATH", "")
	previous := syncManagedContent
	calls := 0
	syncManagedContent = func(context.Context, *config.Config, bool) error {
		calls++
		return nil
	}
	t.Cleanup(func() { syncManagedContent = previous })

	mux := http.NewServeMux()
	mux.HandleFunc("/cron/check", func(w http.ResponseWriter, _ *http.Request) {
		_ = json.NewEncoder(w).Encode(map[string]any{
			"action": "no_update",
			"wrapper": map[string]any{
				"action":         "update",
				"target_version": "9.9.9",
				"url":            "/wrapper/v2/download",
				"sha256":         strings.Repeat("a", 64),
			},
		})
	})
	srv := httptest.NewServer(mux)
	t.Cleanup(srv.Close)

	if _, err := TickWithOptions(context.Background(), minimalCfg(t, srv.URL), false); err == nil {
		t.Fatal("expected the restart-loop guard to fail the tick")
	}
	if calls != 0 {
		t.Fatalf("synced %d times on the wrapper-update path", calls)
	}
}

// TestSyncManagedContentNeverRequestsCredentials pins the cron→lifecycle wiring
// itself, which every other test in this file stubs away: an unattended tick
// must ask for content and nothing else, so it can never open an insecure
// approval nobody is there to answer.
func TestSyncManagedContentNeverRequestsCredentials(t *testing.T) {
	home := t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("CODEX_HOME", filepath.Join(home, ".codex"))
	t.Setenv("XDG_RUNTIME_DIR", filepath.Join(home, "run"))
	t.Setenv("CODEX_ALLOW_FQDN_MISMATCH", "1")

	var body map[string]any
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		if r.URL.Path == "/skills" {
			_, _ = w.Write([]byte(`{"skills":[]}`))
			return
		}
		if r.URL.Path != "/sync/bootstrap" {
			http.NotFound(w, r)
			return
		}
		_ = json.NewDecoder(r.Body).Decode(&body)
		_, _ = w.Write([]byte(`{"status":"ok","agents":"# fleet agents\n"}`))
	}))
	defer server.Close()

	cfg := &config.Config{Orchestrator: config.Orchestrator{BaseURL: server.URL, APIKey: "test-key"}}
	if err := syncManagedContent(context.Background(), cfg, true); err != nil {
		t.Fatalf("cron managed sync failed: %v", err)
	}
	if body == nil {
		t.Fatal("cron tick never reached /sync/bootstrap")
	}
	if body["include_auth"] != false {
		t.Fatalf("cron tick asked for credentials: include_auth=%v", body["include_auth"])
	}
	if _, ok := body["auth_candidate"]; ok {
		t.Fatal("cron tick offered a credential candidate")
	}
}

// TestEnsureEngineCurrentRespectsDisable exercises the path `cdx sync` takes
// after a `cdx update` re-exec: when the server has binary updates disabled,
// EnsureEngineCurrent must not attempt an install and must not report.
func TestEnsureEngineCurrentRespectsDisable(t *testing.T) {
	t.Setenv("CDX_CODEX_BIN", "/does/not/exist")
	var reportCalls, probeSeen int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch r.URL.Path {
		case "/cron/check":
			body, _ := readAll(r)
			if strings.Contains(body, `"probe":true`) {
				atomic.AddInt32(&probeSeen, 1)
			}
			_, _ = w.Write([]byte(`{"action":"disable","wrapper":{"action":"no_update"}}`))
		case "/cron/report":
			atomic.AddInt32(&reportCalls, 1)
			_, _ = w.Write([]byte(`{"recorded":true}`))
		default:
			t.Errorf("unexpected request %s", r.URL.Path)
			http.NotFound(w, r)
		}
	}))
	defer server.Close()

	res, err := EnsureEngineCurrent(context.Background(), minimalCfg(t, server.URL), nil)
	if err != nil || res.CodexAction != "disable" {
		t.Fatalf("EnsureEngineCurrent disable: result=%+v err=%v", res, err)
	}
	if reportCalls != 0 {
		t.Fatalf("expected no /cron/report while disabled; got %d", reportCalls)
	}
	if probeSeen != 1 {
		t.Fatal("EnsureEngineCurrent must mark itself as a probe, not a cron tick")
	}
}

// TestEnsureEngineCurrentNoUpdate covers the common case: server says the
// installed version is already current, so EnsureEngineCurrent is a no-op.
func TestEnsureEngineCurrentNoUpdate(t *testing.T) {
	t.Setenv("CDX_CODEX_BIN", "/does/not/exist")
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		if r.URL.Path != "/cron/check" {
			t.Errorf("unexpected request %s", r.URL.Path)
			http.NotFound(w, r)
			return
		}
		_, _ = w.Write([]byte(`{"action":"no_update","wrapper":{"action":"no_update"}}`))
	}))
	defer server.Close()

	res, err := EnsureEngineCurrent(context.Background(), minimalCfg(t, server.URL), nil)
	if err != nil || res.CodexAction != "no_update" || res.Reported {
		t.Fatalf("EnsureEngineCurrent no_update: result=%+v err=%v", res, err)
	}
}

// The server's answer alone never installs a release. A refused offer keeps the
// installed version, which still maintains the host.
func TestTickRefusesUnsignedWrapperOffer(t *testing.T) {
	t.Setenv("HOME", t.TempDir())
	t.Setenv("CDX_CODEX_BIN", "/does/not/exist")
	t.Setenv("PATH", "")
	t.Setenv("CODEX_WRAPPER_RESTARTED", "")
	oldVersion := WrapperVersion
	WrapperVersion = "0.9.900"
	t.Cleanup(func() { WrapperVersion = oldVersion })
	previous := syncManagedContent
	synced := 0
	syncManagedContent = func(context.Context, *config.Config, bool) error { synced++; return nil }
	t.Cleanup(func() { syncManagedContent = previous })

	mux := http.NewServeMux()
	mux.HandleFunc("/cron/check", func(w http.ResponseWriter, r *http.Request) {
		_ = json.NewEncoder(w).Encode(map[string]any{"action": "no_update", "wrapper": map[string]any{
			"action": "update", "target_version": "0.9.901", "sha256": strings.Repeat("b", 64), "url": "http://" + r.Host + "/offered"}})
	})
	mux.HandleFunc("/offered", func(http.ResponseWriter, *http.Request) { t.Error("unsigned release was downloaded") })
	mux.HandleFunc("/cron/report", func(w http.ResponseWriter, _ *http.Request) { _, _ = w.Write([]byte(`{"recorded":true}`)) })
	srv := httptest.NewServer(mux)
	t.Cleanup(srv.Close)

	res, err := TickWithOptions(context.Background(), minimalCfg(t, srv.URL), false)
	if !errors.As(err, new(*coreupdate.RefusedError)) {
		t.Fatalf("refusal not reported: %v", err)
	}
	if res.WrapperAction != "refused" || !res.Reported || synced != 1 {
		t.Fatalf("host maintenance stopped: %+v synced=%d", res, synced)
	}
}
