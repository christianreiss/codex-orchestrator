package claude

import (
	"context"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/config"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/persona/claude/ui"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/testhome"
)

func TestCheckCLIUsesRunningWrapperVersion(t *testing.T) {
	t.Setenv("CLX_CLAUDE_BIN", "/does/not/exist")

	row := checkCLI(context.Background(), &config.Config{Wrapper: config.Wrapper{Version: "0.6.5"}}, "0.6.15")

	if row.Tone != ui.ToneFail {
		t.Fatalf("missing upstream CLI should fail, got tone %q", row.Tone)
	}
	if !strings.Contains(row.Value, "wrapper=0.6.15") {
		t.Fatalf("expected running wrapper version, got %q", row.Value)
	}
	if strings.Contains(row.Value, "wrapper=0.6.5") {
		t.Fatalf("doctor leaked stale config wrapper version: %q", row.Value)
	}
}

func TestCheckPathsFailsWhenUpstreamCLIIsMissing(t *testing.T) {
	t.Setenv("CLX_CLAUDE_BIN", "/does/not/exist")

	row := checkPaths()

	if row.Tone != ui.ToneFail || !strings.Contains(row.Value, "claude unavailable") {
		t.Fatalf("missing upstream CLI was not reported truthfully: %#v", row)
	}
}

func TestCheckCLIWarnsWhenVersionProbeFails(t *testing.T) {
	testhome.Isolate(t)
	bin := filepath.Join(t.TempDir(), "claude")
	if err := os.WriteFile(bin, []byte("not executable"), 0o600); err != nil {
		t.Fatal(err)
	}
	t.Setenv("CLX_CLAUDE_BIN", bin)

	row := checkCLI(context.Background(), nil, "0.6.15")

	if row.Tone != ui.ToneWarn || !strings.Contains(row.Value, "version probe failed") {
		t.Fatalf("failed version probe was not reported as a warning: %#v", row)
	}
}

func TestCheckCLIFallsBackToConfigWrapperVersion(t *testing.T) {
	t.Setenv("CLX_CLAUDE_BIN", "/does/not/exist")

	row := checkCLI(context.Background(), &config.Config{Wrapper: config.Wrapper{Version: "0.6.5"}}, "")

	if !strings.Contains(row.Value, "wrapper=0.6.5") {
		t.Fatalf("expected config fallback wrapper version, got %q", row.Value)
	}
}

func TestCheckAuthRejectsFreshInvalidCredentials(t *testing.T) {
	home := t.TempDir()
	t.Setenv("HOME", home)
	path := filepath.Join(home, ".claude", ".credentials.json")
	writeDoctorFixture(t, path, `{"last_refresh":"2099-01-01T00:00:00Z"}`)

	row := checkAuth()

	if row.Tone != ui.ToneFail || !strings.Contains(row.Value, "no usable Claude token") {
		t.Fatalf("fresh invalid credentials were not failed: %#v", row)
	}
}

func TestCheckConfigRejectsMalformedJSON(t *testing.T) {
	home := t.TempDir()
	t.Setenv("HOME", home)
	writeDoctorFixture(t, filepath.Join(home, ".claude", "settings.json"), `{"model":`)

	row := checkConfig()

	if row.Tone != ui.ToneFail || !strings.Contains(row.Value, "not a valid JSON object") {
		t.Fatalf("malformed settings.json was not failed: %#v", row)
	}
}

func TestCheckMCPRequiresExactManagedObject(t *testing.T) {
	home := t.TempDir()
	t.Setenv("HOME", home)
	path := filepath.Join(home, ".claude.json")
	// This contains every string the old substring check looked for, but there
	// is no mcpServers.clx object.
	writeDoctorFixture(t, path, `{"mcpServers":{"other":{"label":"clx"}},"codex-orchestrator":"noise"}`)

	row := checkMCP()

	if row.Tone == ui.ToneOK {
		t.Fatalf("MCP substring false positive was reported configured: %#v", row)
	}

	writeDoctorFixture(t, path, `{"mcpServers":{"clx":{"type":"http","url":"https://orchestrator.example/mcp"}}}`)
	row = checkMCP()
	if row.Tone != ui.ToneOK {
		t.Fatalf("exact mcpServers.clx object was not accepted: %#v", row)
	}
}

func TestCheckAPITruthfulHTTPAndTransportTones(t *testing.T) {
	t.Setenv("HOME", t.TempDir())

	t.Run("connection refusal", func(t *testing.T) {
		// Nothing listens on port 1. A server started and closed here would
		// free an ephemeral port that a parallel test can bind before the
		// probe connects to it.
		baseURL := "http://127.0.0.1:1"

		ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
		defer cancel()
		api, latency, syncTone, _, _ := probeAPI(ctx, doctorConfig(baseURL))

		if api.Tone != ui.ToneFail || latency.Tone != ui.ToneFail || syncTone != ui.ToneFail {
			t.Fatalf("connection refusal tones = api:%q latency:%q sync:%q", api.Tone, latency.Tone, syncTone)
		}
	})

	t.Run("http 401", func(t *testing.T) {
		server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			w.WriteHeader(http.StatusUnauthorized)
		}))
		defer server.Close()

		api, latency, syncTone, _, _ := probeAPI(context.Background(), doctorConfig(server.URL))

		if api.Tone != ui.ToneFail || !strings.Contains(api.Value, "http 401") {
			t.Fatalf("401 API row was not failed: %#v", api)
		}
		if latency.Tone == ui.ToneFail {
			t.Fatalf("responsive 401 endpoint was mislabeled unreachable: %#v", latency)
		}
		if syncTone != ui.ToneFail {
			t.Fatalf("401 auth probe tone = %q, want fail", syncTone)
		}
	})

	t.Run("http 200", func(t *testing.T) {
		server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Content-Type", "application/json")
			if r.URL.Path == "/auth" {
				_, _ = w.Write([]byte(`{"status":"valid"}`))
				return
			}
			_, _ = w.Write([]byte(`{}`))
		}))
		defer server.Close()

		api, latency, syncTone, _, _ := probeAPI(context.Background(), doctorConfig(server.URL))

		if api.Tone != ui.ToneOK || latency.Tone != ui.ToneOK || syncTone != ui.ToneOK {
			t.Fatalf("healthy API tones = api:%q latency:%q sync:%q", api.Tone, latency.Tone, syncTone)
		}
	})
}

func TestDoctorReportsThePoolOnlyForRealProblems(t *testing.T) {
	t.Setenv("HOME", t.TempDir())
	t.Setenv("CXX_PROVIDER_SESSION_ID", "")
	accounts := `[{"id":1,"label":"a@example.com","state":"enabled","verified":true,"weekly_used_percent":87,"score":87},{"id":8,"label":"b@example.com","state":"enabled","verified":true,"score":null}]`
	serve := func(list string) *httptest.Server {
		return httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Content-Type", "application/json")
			switch r.URL.Path {
			case "/auth":
				_, _ = w.Write([]byte(`{"status":"valid","account_id":1,"quota_limit_percent":95,"quota_pool":{"accounts":` + list + `}}`))
			case "/auth/accounts":
				_, _ = w.Write([]byte(`{"engine":"claude","policy":{"mode":"auto","strategy":"balanced"},"bound_account_id":null,"accounts":` + list + `,"recommendation":{"action":"continue","message":"No account is bound."}}`))
			default:
				_, _ = w.Write([]byte(`{}`))
			}
		}))
	}
	healthy := serve(accounts)
	defer healthy.Close()
	_, _, _, _, pool := probeAPI(context.Background(), doctorConfig(healthy.URL))
	if pool == nil || pool.row.Label != "Accounts" || pool.row.Tone != ui.ToneOK || !strings.Contains(pool.row.Value, "2 accounts, 2 usable; policy auto/balanced") {
		t.Fatalf("one high account in a healthy pool: %+v", pool)
	}
	broken := serve(`[{"id":1,"label":"a","state":"paused","verified":true},{"id":8,"label":"b","state":"enabled","verified":false}]`)
	defer broken.Close()
	_, _, _, _, pool = probeAPI(context.Background(), doctorConfig(broken.URL))
	if pool == nil || pool.row.Tone != ui.ToneFail || !strings.Contains(pool.row.Value, "no usable account") || !strings.Contains(pool.hint, "clx accounts add") {
		t.Fatalf("no usable account: %+v", pool)
	}
	single := serve(`[{"id":1,"state":"enabled","verified":true}]`)
	defer single.Close()
	if _, _, _, _, pool = probeAPI(context.Background(), doctorConfig(single.URL)); pool != nil {
		t.Fatalf("single account added a row: %+v", pool)
	}
}

func doctorConfig(baseURL string) *config.Config {
	return &config.Config{Orchestrator: config.Orchestrator{BaseURL: baseURL, APIKey: "test-key"}}
}

func writeDoctorFixture(t *testing.T, path, body string) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte(body), 0o600); err != nil {
		t.Fatal(err)
	}
}
