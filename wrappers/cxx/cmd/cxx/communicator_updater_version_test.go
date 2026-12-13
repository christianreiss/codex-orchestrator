package main

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"testing"

	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/config"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/testhome"
)

// The communicator updater's probe names the installed native CLI, like
// `cxx update` does. An empty client_version reads as "not installed" to the
// server, which then plans a native update this probe never applies, and
// refuses the probe outright on a pfSense host without its package bakery.
func TestCommunicatorUpdaterReportsInstalledNativeVersion(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("POSIX shell fixture")
	}
	testhome.Isolate(t)
	cli := filepath.Join(t.TempDir(), "claude")
	if err := os.WriteFile(cli, []byte("#!/bin/sh\necho '2.1.9 (Claude Code)'\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	t.Setenv("CLX_CLAUDE_BIN", cli)
	var got map[string]any
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_ = json.NewDecoder(r.Body).Decode(&got)
		_, _ = w.Write([]byte(`{"action":"no_update"}`))
	}))
	defer srv.Close()
	cfg := &config.Config{Engine: config.EngineClaude, Orchestrator: config.Orchestrator{BaseURL: srv.URL, APIKey: "fixture-key"}}
	if _, err := newCommUpdater(&fakeUpdaterEnv{}).check(context.Background(), cfg); err != nil {
		t.Fatal(err)
	}
	if got["client_version"] != "2.1.9" || got["probe"] != true {
		t.Fatalf("probe body %v", got)
	}
}
