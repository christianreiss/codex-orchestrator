package grok

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/agentportal"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/config"
)

// A headless launch without an account leaves the usage limit and its end to
// the parent that started it; stderr alone says nothing a program can act on.
func TestLaunchRefusedByUsageLimitIsRecorded(t *testing.T) {
	dir := t.TempDir()
	t.Setenv("HOME", dir)
	t.Setenv("GROK_HOME", filepath.Join(dir, "grok"))
	t.Setenv("XDG_RUNTIME_DIR", dir)
	cli, marker := filepath.Join(dir, "grok-cli"), filepath.Join(dir, "started")
	if err := os.WriteFile(cli, []byte("#!/bin/sh\nif [ \"$1\" = --version ]; then echo 'grok 1.0.50'; exit 0; fi\n: > '"+marker+"'\n"), 0o700); err != nil {
		t.Fatal(err)
	}
	t.Setenv("CGX_GROK_BIN", cli)
	record, err := os.CreateTemp(dir, "startup")
	if err != nil {
		t.Fatal(err)
	}
	defer record.Close()
	t.Setenv(agentportal.StartupFailureEnv, record.Name())
	end := time.Now().Add(2 * time.Hour).UTC().Format(time.RFC3339)
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch r.URL.Path {
		case "/auth":
			_ = json.NewEncoder(w).Encode(map[string]any{"status": "available", "account_pool": true, "verification_state": "verified"})
		case "/auth/sessions":
			w.WriteHeader(http.StatusTooManyRequests)
			_ = json.NewEncoder(w).Encode(map[string]any{"status": "error", "code": "quota_emulation_limit", "message": "Emulated short quota exhausted", "source": "emulated", "retry_not_before": end})
		default:
			_, _ = w.Write([]byte(`{}`))
		}
	}))
	defer server.Close()
	cfg := &config.Config{Engine: config.EngineGrok, Host: config.Host{Secure: true}, Orchestrator: config.Orchestrator{BaseURL: server.URL, APIKey: "fixture-host-key"}}
	client, err := newClient(cfg)
	if err != nil {
		t.Fatal(err)
	}
	o, err := nativeOptions([]string{"--print", "Keep this prompt"})
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	var stdout, stderr bytes.Buffer
	code, err := run(ctx, cfg, client, o, &stdout, &stderr)
	if code == 0 || err == nil {
		t.Fatalf("launch = %d, %v", code, err)
	}
	if _, statErr := os.Stat(marker); !os.IsNotExist(statErr) {
		t.Fatal("started Grok without an account")
	}
	if got := agentportal.ReadStartupFailure(record); !got.UsageLimited() || got.RetryNotBefore != end {
		t.Fatalf("recorded %+v after %v", got, err)
	}
}
