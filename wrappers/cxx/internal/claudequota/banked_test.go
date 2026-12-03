package claudequota

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

// Shared with api/test/unit/services/banked-resets/claude.test.ts: the same
// grant must become the same key on both sides.
func TestGrantKeyMatchesTheServerVector(t *testing.T) {
	const want = "sha256:3ead84e6f46e49c9e73228fe852731396c36a357b9b0cf6fbf1b23859dec2c7a"
	if got := GrantKey("grant-fable-6-months"); got != want {
		t.Fatalf("GrantKey = %s, want %s", got, want)
	}
	if GrantKey("  grant-fable-6-months ") != want {
		t.Fatal("GrantKey must trim like the server")
	}
}

func TestSanitizeCedarEmberHashesIDsAndDropsUnknownFields(t *testing.T) {
	var block map[string]any
	_ = json.Unmarshal([]byte(`{
		"eligible": true, "next_grant_id": "grant-a", "paused_held": false, "weekly_resets_at": "2026-12-06T15:00:00Z",
		"grants": [
			{"id": "grant-a", "label": "One full limit reset", "resets_left": 1, "resets_total": 1, "type": "weekly",
			 "clears": ["seven_day"], "arm": {"grant_id": "grant-a"}, "blocking": ["x"], "percent_used": {"seven_day": 40}},
			{"label": "no id"}
		]
	}`), &block)
	out := SanitizeCedarEmber(block)
	raw, _ := json.Marshal(out)
	if strings.Contains(string(raw), `"grant-a"`) {
		t.Fatalf("raw grant id left the host: %s", raw)
	}
	for _, key := range []string{"next_grant_id", "paused_held", "arm", "blocking"} {
		if strings.Contains(string(raw), `"`+key+`"`) {
			t.Fatalf("%s forwarded: %s", key, raw)
		}
	}
	grants := out["grants"].([]any)
	if len(grants) != 1 || grants[0].(map[string]any)["id"] != GrantKey("grant-a") || grants[0].(map[string]any)["label"] != "One full limit reset" {
		t.Fatalf("grants = %#v", grants)
	}
	if out["grants_complete"] != false || out["weekly_resets_at"] != "2026-12-06T15:00:00Z" || out["eligible"] != true {
		t.Fatalf("top fields = %#v", out)
	}
}

func TestFetchCedarEmberSendsTheCLIUserAgent(t *testing.T) {
	var ua, beta, auth, query string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		ua, beta, auth, query = r.UserAgent(), r.Header.Get("anthropic-beta"), r.Header.Get("Authorization"), r.URL.RawQuery
		_, _ = w.Write([]byte(`{"five_hour":{},"cedar_ember":{"eligible":true,"grants":[]}}`))
	}))
	defer srv.Close()
	block, err := FetchCedarEmber(context.Background(), srv.Client(), srv.URL+"/api/oauth/usage?cedar_ember=1&skip_spend=1", "tok", ClaudeCLIUserAgent("2.1.340"))
	if err != nil || block["eligible"] != true {
		t.Fatalf("block = %#v, err = %v", block, err)
	}
	if ua != "claude-cli/2.1.340 (external, cli)" || beta != "oauth-2025-04-20" || auth != "Bearer tok" || query != "cedar_ember=1&skip_spend=1" {
		t.Fatalf("request: ua=%q beta=%q auth=%q query=%q", ua, beta, auth, query)
	}
	if ClaudeCLIUserAgent("unknown") != "claude-cli/2.1.333 (external, cli)" {
		t.Fatal("unreadable version must fall back")
	}
}

func TestReadBankedOnceThrottlesPerAccountAndSkipsExpiredTokens(t *testing.T) {
	dir := t.TempDir()
	now := time.Date(2026, 12, 1, 12, 0, 0, 0, time.UTC)
	var fetches, reports atomic.Int32
	var body map[string]any
	token := "tok"
	deps := bankedDeps{
		account: func() int64 { return 7 },
		token:   func() string { return token },
		version: func(context.Context) string { return "2.1.333" },
		fetch: func(context.Context, string, string) (map[string]any, error) {
			fetches.Add(1)
			return map[string]any{"eligible": true, "grants": []any{map[string]any{"id": "g1", "resets_left": 1.0}}}, nil
		},
		report: func(_ context.Context, b map[string]any) error {
			reports.Add(1)
			body = b
			return nil
		},
		statePath: func(a int64) (string, error) { return filepath.Join(dir, "banked-"+string(rune('0'+a))+".json"), nil },
		now:       func() time.Time { return now },
		interval:  time.Hour,
	}
	if read, err := readBankedOnce(context.Background(), deps); !read || err != nil {
		t.Fatalf("first read = %v, %v", read, err)
	}
	if body["account_id"] != int64(7) || body["source"] != "session" || body["observed_at"] != now.UTC().Format(time.RFC3339Nano) {
		t.Fatalf("body = %#v", body)
	}
	now = now.Add(30 * time.Minute)
	if read, _ := readBankedOnce(context.Background(), deps); read {
		t.Fatal("a second read within the hour must be throttled")
	}
	now = now.Add(31 * time.Minute)
	token = ""
	if read, err := readBankedOnce(context.Background(), deps); read || err != errBankedNoToken {
		t.Fatalf("expired token: read=%v err=%v", read, err)
	}
	token = "tok"
	if read, _ := readBankedOnce(context.Background(), deps); !read {
		t.Fatal("due again after an hour")
	}
	// While the scope's account move is unfinished the login on disk may be the old account's.
	now = now.Add(2 * time.Hour)
	deps.repairing = func() bool { return true }
	if read, err := readBankedOnce(context.Background(), deps); read || err != errBankedRepair {
		t.Fatalf("repair: read=%v err=%v", read, err)
	}
	if fetches.Load() != 2 || reports.Load() != 2 {
		t.Fatalf("fetches=%d reports=%d", fetches.Load(), reports.Load())
	}
}

func TestIncompleteBankedAnswerIsNeverSentAsEmpty(t *testing.T) {
	path := filepath.Join(t.TempDir(), "claim.json")
	fetches := 0
	now := time.Now().UTC()
	deps := bankedDeps{
		account: func() int64 { return 7 }, token: func() string { return "fixture" },
		version: func(context.Context) string { return "2.1.340" }, statePath: func(int64) (string, error) { return path, nil },
		now: func() time.Time { return now }, interval: time.Hour,
		fetch: func(context.Context, string, string) (map[string]any, error) {
			fetches++
			return map[string]any{"eligible": true}, nil
		},
		report: func(context.Context, map[string]any) error { t.Fatal("partial membership submitted"); return nil },
	}
	if read, err := readBankedOnce(context.Background(), deps); !read || err != nil {
		t.Fatalf("first: %t %v", read, err)
	}
	if read, err := readBankedOnce(context.Background(), deps); read || err != nil || fetches != 1 {
		t.Fatalf("second: %t %v (%d fetches)", read, err, fetches)
	}
}

func TestBankedLoopStops(t *testing.T) {
	stop := startBankedLoop(context.Background(), bankedDeps{interval: time.Hour}, time.Hour, nil)
	stop()
	stop()
}

func TestFailedBankedReportFreesTheClaimAfterTheRetryDelay(t *testing.T) {
	dir := t.TempDir()
	now := time.Date(2026, 12, 1, 12, 0, 0, 0, time.UTC)
	var reports atomic.Int32
	fail := true
	deps := bankedDeps{
		account: func() int64 { return 3 },
		token:   func() string { return "tok" },
		version: func(context.Context) string { return "2.1.333" },
		fetch: func(context.Context, string, string) (map[string]any, error) {
			return map[string]any{"eligible": true, "grants": []any{}}, nil
		},
		report: func(context.Context, map[string]any) error {
			reports.Add(1)
			if fail {
				return errors.New("POST /claude/banked-resets/report -> 403: communicator route forbidden")
			}
			return nil
		},
		statePath: func(int64) (string, error) { return filepath.Join(dir, "banked-3.json"), nil },
		now:       func() time.Time { return now },
		interval:  time.Hour,
		retry:     10 * time.Minute,
	}
	if read, err := readBankedOnce(context.Background(), deps); !read || err == nil {
		t.Fatalf("failed report: read=%v err=%v", read, err)
	}
	now = now.Add(5 * time.Minute)
	if read, _ := readBankedOnce(context.Background(), deps); read {
		t.Fatal("within the retry delay another session must not ask again")
	}
	now = now.Add(6 * time.Minute)
	fail = false
	if read, err := readBankedOnce(context.Background(), deps); !read || err != nil {
		t.Fatalf("after the retry delay: read=%v err=%v", read, err)
	}
	now = now.Add(30 * time.Minute)
	if read, _ := readBankedOnce(context.Background(), deps); read {
		t.Fatal("a successful read keeps the full hour")
	}
	if reports.Load() != 2 {
		t.Fatalf("reports=%d", reports.Load())
	}
}
