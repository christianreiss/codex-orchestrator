//go:build !windows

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
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/config"
)

// A Mythos launch lands on a CVP-verified account or does not start: it
// waits while the scope moves, fails when it does not, and never falls back
// to another model when no such account has room (cxx 1.1.10).
func TestMythosLaunchLandsOnACapableAccount(t *testing.T) {
	for _, scenario := range []string{"refused", "timeout", "landed"} {
		t.Run(scenario, func(t *testing.T) { mythosLaunchFixture(t, scenario) })
	}
}

func mythosLaunchFixture(t *testing.T, scenario string) {
	oldEvery, oldWithin := modelLaunchPollEvery, modelLaunchWithin
	modelLaunchPollEvery, modelLaunchWithin = 20*time.Millisecond, 400*time.Millisecond
	t.Cleanup(func() { modelLaunchPollEvery, modelLaunchWithin = oldEvery, oldWithin })
	home := t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("CODEX_HOME", filepath.Join(home, ".codex"))
	t.Setenv("XDG_RUNTIME_DIR", filepath.Join(home, "run"))
	bin := filepath.Join(home, "bin")
	if err := os.MkdirAll(bin, 0o700); err != nil {
		t.Fatal(err)
	}
	marker := filepath.Join(home, "launched")
	t.Setenv("CXX_TEST_ACCOUNT_MARKER", marker)
	cli := filepath.Join(bin, "claude")
	script := "#!/bin/sh\ncase \"$1\" in --version|-V) echo 'claude 2.1.1';; *) printf '%s' \"$CXX_PROVIDER_ACCOUNT_ID\" > \"$CXX_TEST_ACCOUNT_MARKER\";; esac\n"
	if err := os.WriteFile(cli, []byte(script), 0o700); err != nil {
		t.Fatal(err)
	}
	t.Setenv("CLX_CLAUDE_BIN", cli)
	t.Setenv("PATH", bin)
	payload := json.RawMessage(fmt.Sprintf(`{"last_refresh":%q,"claudeAiOauth":{"accessToken":"selected-access","refreshToken":"selected-refresh","expiresAt":%d}}`, time.Now().UTC().Format(time.RFC3339Nano), time.Now().Add(time.Hour).UnixMilli()))
	var acquired, released atomic.Int32
	var mu sync.Mutex
	var acquireBodies, beatBodies []map[string]any
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch r.URL.Path {
		case "/sync/bootstrap":
			auth := map[string]any{"status": "missing", "account_pool": true, "host": map[string]any{"secure": true, "engines_list": []string{"claude"}}}
			_ = json.NewEncoder(w).Encode(map[string]any{"agents": "# fleet", "auth": auth})
		case "/auth/sessions":
			acquired.Add(1)
			var in map[string]any
			_ = json.NewDecoder(r.Body).Decode(&in)
			mu.Lock()
			acquireBodies = append(acquireBodies, in)
			mu.Unlock()
			if scenario == "refused" {
				w.WriteHeader(http.StatusConflict)
				_, _ = w.Write([]byte(`{"status":"error","code":"mythos_account_unavailable","message":"no enabled CVP-verified Claude account has room"}`))
				return
			}
			_ = json.NewEncoder(w).Encode(map[string]any{"account_id": 2, "account_label": "Selected", "session_id": in["session_id"], "auth": payload, "canonical_digest": strings.Repeat("b", 64), "verification_state": "verified", "binding_generation": 1,
				"model_access": map[string]any{"required": "mythos", "satisfied": false, "switch_requested": true}})
		case "/auth/sessions/heartbeat":
			var in map[string]any
			_ = json.NewDecoder(r.Body).Decode(&in)
			mu.Lock()
			beatBodies = append(beatBodies, in)
			n := len(beatBodies)
			mu.Unlock()
			// The scope's account becomes able to serve the model on the
			// third beat (the operator flagged it, or a sibling moved it).
			satisfied := scenario == "landed" && n >= 3
			_ = json.NewEncoder(w).Encode(map[string]any{"account_id": 2, "binding_generation": 1, "account_switch": nil,
				"model_access": map[string]any{"required": "mythos", "satisfied": satisfied, "switch_requested": !satisfied}})
		case "/auth":
			_ = json.NewEncoder(w).Encode(map[string]any{"status": "valid", "account_pool": true, "account_id": 2, "verification_state": "verified", "host": map[string]any{"secure": true, "engines_list": []string{"claude"}}})
		case "/auth/sessions/release":
			released.Add(1)
			_, _ = w.Write([]byte(`{"status":"ok"}`))
		case "/skills":
			_, _ = w.Write([]byte(`{"skills":[]}`))
		default:
			http.NotFound(w, r)
		}
	}))
	defer server.Close()
	cfg := &config.Config{Engine: "claude", Host: config.Host{Secure: true, EnginesList: []string{"claude"}}, Orchestrator: config.Orchestrator{BaseURL: server.URL, APIKey: "fixture"}}
	exit, err := Run(context.Background(), Options{Config: cfg, SkipBoot: true, Headless: true, WrapperVersion: "1.1.10", ExtraArgs: []string{"--model", "mythos", "-p", "hi"}, Logger: slog.New(slog.DiscardHandler)})
	_, launchErr := os.Stat(marker)
	launched := launchErr == nil
	mu.Lock()
	defer mu.Unlock()
	if len(acquireBodies) == 0 || acquireBodies[0]["model"] != "mythos" {
		t.Fatalf("acquire did not name the launch model: %v", acquireBodies)
	}
	switch scenario {
	case "refused":
		if exit != 1 || err == nil || !strings.Contains(err.Error(), "no enabled CVP-verified Claude account has room") {
			t.Fatalf("refused launch = %d, %v", exit, err)
		}
		if launched || acquired.Load() != 1 {
			t.Fatalf("refused launch started=%v after %d acquires", launched, acquired.Load())
		}
	case "timeout":
		if exit != 1 || err == nil || !strings.Contains(err.Error(), "did not move to a Mythos-capable") {
			t.Fatalf("timed-out launch = %d, %v", exit, err)
		}
		if launched {
			t.Fatal("started the native CLI on an account that cannot serve its model")
		}
		if released.Load() != 1 {
			t.Fatalf("lease releases = %d, want 1", released.Load())
		}
		if len(beatBodies) < 2 || beatBodies[0]["model"] != "mythos" {
			t.Fatalf("wait heartbeats = %v", beatBodies)
		}
	case "landed":
		if exit != 0 || err != nil {
			t.Fatalf("landed launch = %d, %v", exit, err)
		}
		if !launched {
			t.Fatal("native CLI not started after the scope landed")
		}
		if len(beatBodies) < 3 {
			t.Fatalf("launched before the server said the account serves the model: %d beats", len(beatBodies))
		}
		if released.Load() != 1 {
			t.Fatalf("lease releases = %d", released.Load())
		}
	}
}
