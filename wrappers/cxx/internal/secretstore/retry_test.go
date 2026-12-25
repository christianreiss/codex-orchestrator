package secretstore

import (
	"bytes"
	"context"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

const (
	// What a host's communicator owner answers while the API restarts.
	restarting = `{"error":{"code":"communicator_unavailable","message":"communicator_unavailable: communicator handshake rejected: HTTP 502"},"connection":{"cause":"handshake_rejected","handshake_http_status":502,"failed_attempts":2}}`
	draining   = `{"error":"Service Unavailable","message":"Service Unavailable","statusCode":503}`
	killSwitch = `{"status":"error","message":"API disabled by administrator","code":"api_disabled"}`
)

// answers replies with each entry in turn and then with success.
type answer struct {
	status     int
	body       string
	retryAfter string
}

func answering(t *testing.T, success string, answers ...answer) (*httptest.Server, *int) {
	t.Helper()
	calls := new(int)
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		*calls++
		if *calls > len(answers) {
			_, _ = w.Write([]byte(success))
			return
		}
		a := answers[*calls-1]
		if a.retryAfter != "" {
			w.Header().Set("Retry-After", a.retryAfter)
		}
		w.WriteHeader(a.status)
		_, _ = w.Write([]byte(a.body))
	}))
	t.Cleanup(server.Close)
	return server, calls
}

// patience replaces the wall clock waits of one test and records them.
func patience(t *testing.T, budget time.Duration) *[]time.Duration {
	t.Helper()
	waits := &[]time.Duration{}
	oldBudget, oldPause := retryBudget, pause
	t.Cleanup(func() { retryBudget, pause = oldBudget, oldPause })
	retryBudget = budget
	pause = func(ctx context.Context, d time.Duration) bool {
		*waits = append(*waits, d)
		return ctx.Err() == nil
	}
	return waits
}

func execAgainst(t *testing.T, server *httptest.Server) (int, int, string) {
	t.Helper()
	_, runs, _ := harness(t, vault(nil), nil)
	connectFleet = func(context.Context, string) (*http.Client, string, string, error) {
		return server.Client(), server.URL, "test", nil
	}
	var out, errOut bytes.Buffer
	code := Command([]string{"exec", "--env", "CXX_TEST_SECRET_TOKEN=api-token", "--", "sh"}, "claude", nil, &out, &errOut)
	if out.Len() != 0 {
		t.Fatalf("stdout=%q", out.String())
	}
	return code, len(*runs), errOut.String()
}

func TestExecWaitsOutARestartAndStartsTheCommandOnce(t *testing.T) {
	for name, first := range map[string]answer{
		"communicator reconnecting": {503, restarting, ""},
		"server draining":           {503, draining, ""},
		"owner not ready":           {503, `{"status":"error","message":"Response authority unavailable","code":"owner_unavailable"}`, ""},
		"proxy without an upstream": {502, "", ""},
		"in-flight cap":             {429, `{"code":"communicator_busy","message":"busy"}`, "1"},
		"reply lost":                {409, `{"error":{"code":"communicator_outcome_unknown","message":"x"}}`, ""},
	} {
		t.Run(name, func(t *testing.T) {
			waits := patience(t, time.Minute)
			server, calls := answering(t, payload("api-token", "tok_123"), first, first)
			code, runs, stderr := execAgainst(t, server)
			if code != 0 || runs != 1 || *calls != 3 || len(*waits) != 2 || stderr != "" {
				t.Fatalf("code=%d runs=%d calls=%d waits=%v stderr=%q", code, runs, *calls, *waits, stderr)
			}
		})
	}
}

func TestExecFailsAtOnceWhenWaitingCannotHelp(t *testing.T) {
	for name, tc := range map[string]struct {
		answer answer
		want   string
	}{
		"kill switch":                {answer{503, killSwitch, ""}, "HTTP 503 api_disabled: API disabled by administrator"},
		"kill switch at the channel": {answer{503, `{"error":{"code":"communicator_unavailable","message":"communicator_unavailable: communicator handshake rejected: HTTP 503 api_disabled (API disabled by administrator)"},"connection":{"cause":"handshake_rejected","handshake_http_status":503}}`, ""}, "api_disabled: API disabled by administrator"},
		"channel refused":            {answer{503, `{"error":{"code":"communicator_unavailable","message":"x"},"connection":{"cause":"handshake_rejected","handshake_http_status":403}}`, ""}, "HTTP 403"},
		"untrusted certificate":      {answer{503, `{"error":{"code":"communicator_unavailable","message":"x"},"connection":{"cause":"tls_unknown_authority"}}`, ""}, "not trusted"},
		"another 503":                {answer{503, `{"status":"error","message":"Feature is off","code":"feature_disabled"}`, ""}, "HTTP 503 feature_disabled: Feature is off"},
		"credential":                 {answer{401, `{"status":"error","message":"Invalid MCP credential","code":"invalid_mcp_credential"}`, ""}, "HTTP 401 invalid_mcp_credential"},
		"Retry-After too long":       {answer{503, draining, "120"}, "asks to wait 2m0s"},
	} {
		t.Run(name, func(t *testing.T) {
			waits := patience(t, 30*time.Second)
			server, calls := answering(t, payload("api-token", "tok_123"), tc.answer)
			code, runs, stderr := execAgainst(t, server)
			if code != exitNotStarted || runs != 0 || *calls != 1 || len(*waits) != 0 || !strings.Contains(stderr, tc.want) || !strings.Contains(stderr, "the command was not started") {
				t.Fatalf("code=%d runs=%d calls=%d waits=%v stderr=%q", code, runs, *calls, *waits, stderr)
			}
		})
	}
}

func TestRetryHonoursRetryAfter(t *testing.T) {
	waits := patience(t, time.Minute)
	server, _ := answering(t, payload("api-token", "tok_123"), answer{503, draining, "7"})
	if code, runs, stderr := execAgainst(t, server); code != 0 || runs != 1 {
		t.Fatalf("code=%d runs=%d stderr=%q", code, runs, stderr)
	}
	if len(*waits) != 1 || (*waits)[0] < 7*time.Second || (*waits)[0] > 9*time.Second {
		t.Fatalf("waits=%v", *waits)
	}
}

// The wait ends: the last refusal and its cause are reported.
func TestRetryGivesUpWhenTheBudgetIsSpent(t *testing.T) {
	oldBudget := retryBudget
	t.Cleanup(func() { retryBudget = oldBudget })
	retryBudget = 600 * time.Millisecond
	var always []answer
	for range 100 {
		always = append(always, answer{503, restarting, ""})
	}
	server, calls := answering(t, "", always...)
	began := time.Now()
	code, runs, stderr := execAgainst(t, server)
	if code != exitNotStarted || runs != 0 || *calls < 2 || time.Since(began) > 5*time.Second {
		t.Fatalf("code=%d runs=%d calls=%d took=%s", code, runs, *calls, time.Since(began))
	}
	if !strings.Contains(stderr, "HTTP 503 (still so after retrying for 600ms, try again later) communicator_unavailable: ") || !strings.Contains(stderr, "handshake with HTTP 502 (its API is restarting") {
		t.Fatalf("stderr=%q", stderr)
	}
}

func TestRetryAfterReadsSecondsAndDates(t *testing.T) {
	for value, want := range map[string]time.Duration{
		"":     0,
		"soon": 0,
		"-3":   0,
		"12":   12 * time.Second,
		time.Now().Add(-time.Hour).UTC().Format(http.TimeFormat): 0,
	} {
		if got := retryAfter(http.Header{"Retry-After": {value}}); got != want {
			t.Errorf("%q=%s, want %s", value, got, want)
		}
	}
	if got := retryAfter(http.Header{"Retry-After": {time.Now().Add(time.Minute).UTC().Format(http.TimeFormat)}}); got < 55*time.Second || got > time.Minute {
		t.Errorf("date=%s", got)
	}
}

func TestRetryStopsWhenInterrupted(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	server, calls := answering(t, payload("demo", "v"), answer{503, restarting, "20"})
	time.AfterFunc(100*time.Millisecond, cancel)
	began := time.Now()
	if _, err := get(ctx, server.Client(), server.URL, "test", "codex", "demo", time.Now().Add(time.Minute)); err == nil || *calls != 1 || time.Since(began) > 5*time.Second {
		t.Fatalf("err=%v calls=%d took=%s", err, *calls, time.Since(began))
	}
}

// A store is repeated only when the refusal proves that it never ran: after a
// lost reply the receipt of a repeat would say "unchanged" for a rotation.
func TestStoreRepeatsOnlyWhatWasNeverSent(t *testing.T) {
	for name, tc := range map[string]struct {
		answer answer
		calls  int
	}{
		"communicator reconnecting": {answer{503, restarting, ""}, 2},
		"in-flight cap":             {answer{429, `{"code":"communicator_busy"}`, "1"}, 2},
		"proxy error":               {answer{502, "", ""}, 1},
		"reply lost":                {answer{409, `{"error":{"code":"communicator_outcome_unknown"}}`, ""}, 1},
		"kill switch":               {answer{503, killSwitch, ""}, 1},
	} {
		t.Run(name, func(t *testing.T) {
			patience(t, time.Minute)
			server, calls := answering(t, receipt("demo", "demo", "rotated"), tc.answer)
			got, err := store(context.Background(), server.Client(), server.URL, "test", options{slug: "demo", engine: "codex"}, []byte("v"), time.Now().Add(time.Minute))
			if *calls != tc.calls || (err == nil) != (tc.calls == 2) || err == nil && got.Status != "rotated" {
				t.Fatalf("calls=%d result=%+v err=%v", *calls, got, err)
			}
		})
	}
}

func configHome(t *testing.T, files ...string) string {
	t.Helper()
	root := t.TempDir()
	dir := filepath.Join(root, "codex-orchestrator")
	if err := os.MkdirAll(dir, 0700); err != nil {
		t.Fatal(err)
	}
	for _, file := range files {
		if err := os.WriteFile(filepath.Join(dir, file), []byte("{}"), 0600); err != nil {
			t.Fatal(err)
		}
	}
	t.Setenv("XDG_CONFIG_HOME", root)
	for _, name := range []string{"CXX_AGENT_PORTAL_ENGINE", "CDX_CONFIG_PATH", "CLX_CONFIG_PATH", "CGX_CONFIG_PATH", "CKX_CONFIG_PATH"} {
		t.Setenv(name, "")
	}
	return dir
}

func TestEngineOutsideASessionIsOneThisHostHas(t *testing.T) {
	for name, tc := range map[string]struct {
		files []string
		want  string
	}{
		"only claude":      {[]string{"clx.json"}, "claude"},
		"only grok":        {[]string{"cgx.json"}, "grok"},
		"only kimi":        {[]string{"ckx.json"}, "kimi"},
		"codex and claude": {[]string{"cdx.json", "clx.json"}, "codex"},
		"kimi and claude":  {[]string{"ckx.json", "clx.json"}, "claude"},
		"none":             {nil, "codex"},
	} {
		t.Run(name, func(t *testing.T) {
			configHome(t, tc.files...)
			if got, err := resolveEngine(""); err != nil || got != tc.want {
				t.Fatalf("engine=%q err=%v", got, err)
			}
			// A named engine and a session's engine are never replaced.
			if got, err := resolveEngine("codex"); err != nil || got != "codex" {
				t.Fatalf("named engine=%q err=%v", got, err)
			}
			t.Setenv("CXX_AGENT_PORTAL_ENGINE", "kimi")
			if got, err := resolveEngine(""); err != nil || got != "kimi" {
				t.Fatalf("session engine=%q err=%v", got, err)
			}
		})
	}
}

func TestMissingConfigNamesTheWayOut(t *testing.T) {
	run := func() string {
		var out, errOut bytes.Buffer
		if code := Command([]string{"exec", "--env", "CXX_TEST_SECRET_TOKEN=demo", "--engine", "codex", "--", "sh"}, "", nil, &out, &errOut); code != exitNotStarted {
			t.Fatalf("code=%d", code)
		}
		return errOut.String()
	}
	dir := configHome(t, "clx.json", "ckx.json")
	if text := run(); !strings.Contains(text, filepath.Join(dir, "cdx.json")) || !strings.Contains(text, "use clx or ckx, or --engine claude or kimi") {
		t.Fatalf("stderr=%q", text)
	}
	configHome(t)
	if text := run(); !strings.Contains(text, "no engine is configured for this user") || !strings.Contains(text, "installer") {
		t.Fatalf("stderr=%q", text)
	}
}
