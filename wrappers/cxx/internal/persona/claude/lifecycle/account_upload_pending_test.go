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
	"sync/atomic"
	"testing"
	"time"

	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/claude"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/config"
)

// A launch-time account assignment writes the leased head over the native
// file. A natively rotated login the server neither stored nor refused is the
// only copy of that token pair, so the launch must fail instead.
func TestAccountAssignmentKeepsALoginTheServerHasNotStored(t *testing.T) {
	verified := map[string]any{"account_id": 1, "verification_state": "verified", "canonical_digest": strings.Repeat("a", 64)}
	with := func(status string, extra map[string]any) map[string]any {
		out := map[string]any{"status": status}
		for _, fields := range []map[string]any{verified, extra} {
			for key, value := range fields {
				out[key] = value
			}
		}
		return out
	}
	for _, scenario := range []struct {
		name string
		// bare leaves a native file without wrapper generation metadata.
		bare         bool
		bootstrap    map[string]any
		storeStatus  int
		storeBody    string
		leaseAccount int
		refused      bool
	}{
		{name: "upload_failed_other_account", bootstrap: with("upload_required", map[string]any{"action": "store"}), storeStatus: http.StatusServiceUnavailable, storeBody: `{"status":"error","code":"runner_unavailable","message":"runner unavailable"}`, leaseAccount: 2, refused: true},
		{name: "upload_failed_same_account_older_head", bootstrap: with("upload_required", map[string]any{"action": "store"}), storeStatus: http.StatusServiceUnavailable, storeBody: `{"status":"error","code":"runner_unavailable","message":"runner unavailable"}`, leaseAccount: 1, refused: true},
		{name: "unverified_head_without_upload", bootstrap: map[string]any{"status": "outdated", "account_id": 1, "verification_state": "unknown", "canonical_digest": strings.Repeat("a", 64)}, leaseAccount: 2, refused: true},
		{name: "accepted_without_generation_metadata", bare: true, bootstrap: with("valid", nil), leaseAccount: 2},
		{name: "accepted_rotation", bootstrap: with("updated", nil), leaseAccount: 2},
		{name: "rejected_for_good_by_bootstrap", bootstrap: map[string]any{"status": "outdated", "account_id": 1, "verification_state": "unknown", "candidate_credential_rejected": true}, leaseAccount: 2},
		{name: "rejected_for_good_by_store", bootstrap: with("upload_required", map[string]any{"action": "store"}), storeStatus: http.StatusUnprocessableEntity, storeBody: `{"status":"error","code":"validation_failed","message":"credential refresh token is expired"}`, leaseAccount: 2},
		{name: "retired_account", bootstrap: with("upload_required", map[string]any{"action": "store"}), storeStatus: http.StatusConflict, storeBody: `{"status":"error","code":"account_removed","message":"Account is retired"}`, leaseAccount: 2},
	} {
		t.Run(scenario.name, func(t *testing.T) {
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

			expires := time.Now().Add(time.Hour).UnixMilli()
			envelope := func(stamp time.Time, access, refresh string) json.RawMessage {
				return json.RawMessage(fmt.Sprintf(`{"last_refresh":%q,"claudeAiOauth":{"accessToken":%q,"refreshToken":%q,"expiresAt":%d}}`, stamp.UTC().Format(time.RFC3339Nano), access, refresh, expires))
			}
			heads := map[int]json.RawMessage{
				1: envelope(time.Now().Add(-2*time.Hour), "head-access", "head-refresh"),
				2: envelope(time.Now().Add(-time.Hour), "other-access", "other-refresh"),
			}
			path, err := claude.AuthPath()
			if err != nil {
				t.Fatal(err)
			}
			if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
				t.Fatal(err)
			}
			if !scenario.bare {
				// The wrapper installed account 1's head; Claude Code then
				// rotated the pair on its own.
				if err := claude.WriteAuth(heads[1]); err != nil {
					t.Fatal(err)
				}
			}
			rotated := []byte(fmt.Sprintf(`{"claudeAiOauth":{"accessToken":"rotated-access","refreshToken":"rotated-refresh","expiresAt":%d}}`, expires))
			if err := os.WriteFile(path, rotated, 0o600); err != nil {
				t.Fatal(err)
			}

			var acquired, released, stores atomic.Int32
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				w.Header().Set("Content-Type", "application/json")
				switch r.URL.Path {
				case "/sync/bootstrap":
					auth := map[string]any{"account_pool": true, "host": map[string]any{"secure": true, "engines_list": []string{"claude"}}, "versions": map[string]any{}}
					for key, value := range scenario.bootstrap {
						auth[key] = value
					}
					_ = json.NewEncoder(w).Encode(map[string]any{"agents": "# fleet", "auth": auth})
				case "/auth/sessions":
					acquired.Add(1)
					var in map[string]any
					_ = json.NewDecoder(r.Body).Decode(&in)
					_ = json.NewEncoder(w).Encode(map[string]any{"account_id": scenario.leaseAccount, "account_label": "Leased", "session_id": in["session_id"], "auth": heads[scenario.leaseAccount], "canonical_digest": strings.Repeat("b", 64), "verification_state": "verified"})
				case "/auth":
					var in map[string]any
					_ = json.NewDecoder(r.Body).Decode(&in)
					if in["command"] == "store" {
						stores.Add(1)
						if scenario.storeStatus == 0 {
							t.Error("unexpected credential upload")
						}
						w.WriteHeader(scenario.storeStatus)
						_, _ = w.Write([]byte(scenario.storeBody))
						return
					}
					_ = json.NewEncoder(w).Encode(map[string]any{"status": "valid", "account_pool": true, "account_id": scenario.leaseAccount, "verification_state": "verified", "host": map[string]any{"secure": true, "engines_list": []string{"claude"}}})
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
			exit, err := Run(context.Background(), Options{Config: cfg, SkipBoot: true, Headless: true, WrapperVersion: "0.9.7", Logger: slog.New(slog.DiscardHandler)})

			if (scenario.storeStatus != 0) != (stores.Load() > 0) {
				t.Fatalf("credential uploads = %d", stores.Load())
			}
			native, readErr := os.ReadFile(path)
			if readErr != nil {
				t.Fatal(readErr)
			}
			if scenario.refused {
				if err == nil || !strings.Contains(err.Error(), "upload pending") {
					t.Errorf("launch over an unstored login = %d, %v", exit, err)
				} else if scenario.storeStatus != 0 && !strings.Contains(err.Error(), "503 runner_unavailable") {
					t.Errorf("refusal does not name the failed upload: %v", err)
				}
				if string(native) != string(rotated) {
					t.Errorf("the only copy of the rotated login was replaced: %s", native)
				}
				if _, statErr := os.Stat(marker); !os.IsNotExist(statErr) {
					t.Error("started Claude although the account assignment was refused")
				}
				if acquired.Load() != 1 || released.Load() != 1 {
					t.Errorf("leases: acquire=%d, release=%d", acquired.Load(), released.Load())
				}
				return
			}
			if exit != 0 || err != nil {
				t.Fatalf("launch = %d, %v", exit, err)
			}
			want := "other-access"
			if scenario.leaseAccount == 1 {
				want = "head-access"
			}
			if !strings.Contains(string(native), want) {
				t.Fatalf("leased head was not written: %s", native)
			}
			if raw, err := os.ReadFile(marker); err != nil || string(raw) != fmt.Sprint(scenario.leaseAccount) {
				t.Fatalf("launched account = %q, %v", raw, err)
			}
			if acquired.Load() != 1 || released.Load() != 1 {
				t.Fatalf("leases: acquire=%d, release=%d", acquired.Load(), released.Load())
			}
		})
	}
}
