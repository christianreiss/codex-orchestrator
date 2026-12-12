package lifecycle

import (
	"context"
	"encoding/json"
	"fmt"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/agentportal"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/codex"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/config"
)

// A headless launch without an account leaves the usage limit and its end to
// the parent that started it; stderr alone says nothing a program can act on.
func TestLaunchRefusedByUsageLimitIsRecorded(t *testing.T) {
	home := t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("CODEX_HOME", filepath.Join(home, ".codex"))
	t.Setenv("XDG_RUNTIME_DIR", filepath.Join(home, "run"))
	bin, marker := filepath.Join(home, "bin"), filepath.Join(home, "launched")
	if err := os.MkdirAll(bin, 0o700); err != nil {
		t.Fatal(err)
	}
	cli := filepath.Join(bin, "codex")
	if err := os.WriteFile(cli, []byte("#!/bin/sh\ncase \"$1\" in --version|-V) echo 'codex 2.1.1';; *) : > '"+marker+"';; esac\n"), 0o700); err != nil {
		t.Fatal(err)
	}
	t.Setenv("CDX_CODEX_BIN", cli)
	t.Setenv("PATH", bin)
	if err := codex.WriteAuth(json.RawMessage(fmt.Sprintf(`{"last_refresh":%q,"tokens":{"access_token":"access","refresh_token":"refresh"}}`, time.Now().UTC().Format(time.RFC3339Nano)))); err != nil {
		t.Fatal(err)
	}
	record, err := os.CreateTemp(home, "startup")
	if err != nil {
		t.Fatal(err)
	}
	defer record.Close()
	t.Setenv(agentportal.StartupFailureEnv, record.Name())
	end := time.Now().Add(2 * time.Hour).UTC().Format(time.RFC3339)
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		host := map[string]any{"secure": true, "engines_list": []string{"codex"}}
		switch r.URL.Path {
		case "/sync/bootstrap":
			_ = json.NewEncoder(w).Encode(map[string]any{"agents": "# fleet", "auth": map[string]any{"status": "valid", "account_pool": true, "account_id": 1, "verification_state": "verified", "host": host, "versions": map[string]any{}}})
		case "/auth/sessions":
			w.WriteHeader(http.StatusTooManyRequests)
			_ = json.NewEncoder(w).Encode(map[string]any{"status": "error", "code": "quota_emulation_limit", "message": "Emulated short quota exhausted", "source": "emulated", "retry_not_before": end})
		case "/skills":
			_, _ = w.Write([]byte(`{"skills":[]}`))
		default:
			http.NotFound(w, r)
		}
	}))
	defer server.Close()
	cfg := &config.Config{Engine: "codex", Host: config.Host{Secure: true, EnginesList: []string{"codex"}}, Orchestrator: config.Orchestrator{BaseURL: server.URL, APIKey: "fixture"}}
	exit, err := Run(context.Background(), Options{Config: cfg, SkipBoot: true, Headless: true, WrapperVersion: "0.9.7", Logger: slog.New(slog.DiscardHandler)})
	if exit == 0 || err == nil {
		t.Fatalf("launch = %d, %v", exit, err)
	}
	if _, statErr := os.Stat(marker); !os.IsNotExist(statErr) {
		t.Fatal("started Codex without an account")
	}
	if got := agentportal.ReadStartupFailure(record); !got.UsageLimited() || got.RetryNotBefore != end {
		t.Fatalf("recorded %+v after %v", got, err)
	}
}
