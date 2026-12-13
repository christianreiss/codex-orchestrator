package claudequota

import (
	"bytes"
	"encoding/json"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/accountpool"
)

// The confirmed real shape: read out of the installed
// @anthropic-ai/claude-code 2.1.235 binary via `strings` (see rawWindow's
// doc comment). `utilization` is already scaled 0-100 by the time Claude
// Code exposes it.
func TestExtractRateLimitsPrimaryFieldNames(t *testing.T) {
	payload := parsePayload([]byte(`{
		"rate_limits": {
			"five_hour": {"utilization": 41.6, "resets_at": "2026-08-19T18:00:00Z"},
			"seven_day": {"utilization": 12, "resets_at": "2026-08-24T00:00:00Z"}
		}
	}`))
	fiveHour, sevenDay := extractRateLimits(payload)
	if fiveHour == nil || fiveHour.UsedPercent != 41.6 || fiveHour.ResetsAt != "2026-08-19T18:00:00Z" {
		t.Fatalf("five_hour = %+v", fiveHour)
	}
	if sevenDay == nil || sevenDay.UsedPercent != 12 || sevenDay.ResetsAt != "2026-08-24T00:00:00Z" {
		t.Fatalf("seven_day = %+v", sevenDay)
	}
}

// Current native versions use used_percentage; older utilization payloads
// remain supported by TestExtractRateLimitsPrimaryFieldNames.
func TestExtractRateLimitsUnixResetsReachReport(t *testing.T) {
	payload := parsePayload([]byte(`{"rate_limits": {
		"five_hour": {"used_percentage": 0, "resets_at": 1793083284},
		"seven_day": {"used_percentage": 45, "resets_at": 1793086884}
	}}`))
	fiveHour, sevenDay := extractRateLimits(payload)
	body := reportBody(fiveHour, sevenDay)
	for key, want := range map[string]string{"five_hour": "2026-10-27T06:41:24Z", "seven_day": "2026-10-27T07:41:24Z"} {
		window, ok := body[key].(map[string]any)
		if !ok || window["resets_at"] != want {
			t.Fatalf("%s report = %#v; want reset %s", key, body[key], want)
		}
	}
	if fiveHour.UsedPercent != 0 || sevenDay.UsedPercent != 45 {
		t.Fatalf("percentages lost: fiveHour=%+v sevenDay=%+v", fiveHour, sevenDay)
	}
}

func TestExtractRateLimitsInvalidResetsKeepUsage(t *testing.T) {
	for _, raw := range []string{`null`, `false`, `{}`, `-1`, `0`, `1e20`, `"invalid"`} {
		t.Run(raw, func(t *testing.T) {
			payload := parsePayload([]byte(`{"rate_limits":{"five_hour":{"used_percentage":28,"resets_at":` + raw + `}}}`))
			fiveHour, _ := extractRateLimits(payload)
			if fiveHour == nil || fiveHour.UsedPercent != 28 || fiveHour.ResetsAt != "" {
				t.Fatalf("invalid reset must preserve usage: %+v", fiveHour)
			}
		})
	}
}

func TestExtractRateLimitsUsedPercentageFallback(t *testing.T) {
	payload := parsePayload([]byte(`{
		"rate_limits": {
			"five_hour": {"used_percentage": 41.6, "resets_at": "2026-08-19T18:00:00Z"}
		}
	}`))
	fiveHour, _ := extractRateLimits(payload)
	if fiveHour == nil || fiveHour.UsedPercent != 41.6 {
		t.Fatalf("five_hour = %+v", fiveHour)
	}
}

func TestExtractRateLimitsFallbackFieldNames(t *testing.T) {
	// Defensive alt-spelling support: a schema drift must not silently stop
	// reporting a real number.
	payload := parsePayload([]byte(`{
		"rate_limits": {
			"five_hour": {"used_percent": 7, "reset_at": "2026-08-19T18:00:00Z"}
		}
	}`))
	fiveHour, sevenDay := extractRateLimits(payload)
	if fiveHour == nil || fiveHour.UsedPercent != 7 {
		t.Fatalf("five_hour = %+v", fiveHour)
	}
	if sevenDay != nil {
		t.Fatalf("seven_day should be absent, got %+v", sevenDay)
	}
}

func TestExtractRateLimitsAbsent(t *testing.T) {
	// An older Claude Code version, or a non-Pro/Max plan: no rate_limits
	// key at all. Must degrade to "nothing to report", never an error.
	payload := parsePayload([]byte(`{"model":{"display_name":"Sonnet 5"}}`))
	fiveHour, sevenDay := extractRateLimits(payload)
	if fiveHour != nil || sevenDay != nil {
		t.Fatalf("expected no windows, got fiveHour=%+v sevenDay=%+v", fiveHour, sevenDay)
	}
}

func TestExtractRateLimitsMalformedJSON(t *testing.T) {
	payload := parsePayload([]byte(`not json`))
	fiveHour, sevenDay := extractRateLimits(payload)
	if fiveHour != nil || sevenDay != nil {
		t.Fatalf("malformed payload must decode to no windows, got fiveHour=%+v sevenDay=%+v", fiveHour, sevenDay)
	}
}

func TestRenderStatusLineIncludesModelDirAndQuota(t *testing.T) {
	payload := parsePayload([]byte(`{
		"model": {"id": "claude-sonnet-5", "display_name": "Sonnet 5"},
		"workspace": {"current_dir": "/home/operator/Documents/codex-orchestrator"}
	}`))
	fiveHour := &reportWindow{UsedPercent: 41.6, ResetsAt: "x"}
	sevenDay := &reportWindow{UsedPercent: 12, ResetsAt: "y"}
	line := renderStatusLineAt(payload, fiveHour, sevenDay, "")
	if !strings.Contains(line, "Sonnet 5") {
		t.Errorf("expected model display name in %q", line)
	}
	if !strings.Contains(line, "codex-orchestrator") {
		t.Errorf("expected basename of current_dir in %q", line)
	}
	if !strings.Contains(line, "5h 42%") || !strings.Contains(line, "7d 12%") {
		t.Errorf("expected rounded quota segments in %q", line)
	}
}

func TestRenderStatusLineFallsBackToModelIDAndCwd(t *testing.T) {
	payload := parsePayload([]byte(`{"model":{"id":"claude-sonnet-5"},"cwd":"/some/project"}`))
	line := renderStatusLineAt(payload, nil, nil, "")
	if !strings.Contains(line, "claude-sonnet-5") || !strings.Contains(line, "project") {
		t.Errorf("expected id+cwd fallback in %q", line)
	}
}

func TestRenderStatusLineNeverEmpty(t *testing.T) {
	line := renderStatusLineAt(statusPayload{}, nil, nil, "")
	if strings.TrimSpace(line) == "" {
		t.Fatal("statusline must never be blank")
	}
}

func TestShouldReportOnFirstRun(t *testing.T) {
	if !shouldReport(nil, &reportWindow{UsedPercent: 1}, nil, time.Now()) {
		t.Fatal("first report must always fire")
	}
}

func TestShouldReportOnChangedPercent(t *testing.T) {
	state := &reportState{ReportedAt: time.Now().UTC().Format(time.RFC3339), FiveHourPercent: intPtr(5)}
	if !shouldReport(state, &reportWindow{UsedPercent: 6}, nil, time.Now()) {
		t.Fatal("a changed rounded percentage must report immediately, even inside the throttle window")
	}
}

func TestShouldReportSuppressedWithinThrottleWindowWhenUnchanged(t *testing.T) {
	state := &reportState{ReportedAt: time.Now().UTC().Format(time.RFC3339), FiveHourPercent: intPtr(5)}
	if shouldReport(state, &reportWindow{UsedPercent: 5}, nil, time.Now()) {
		t.Fatal("an unchanged percentage inside the throttle window must not report")
	}
}

func TestShouldReportFiresAfterThrottleWindowEvenUnchanged(t *testing.T) {
	old := time.Now().Add(-minReportInterval - time.Second)
	state := &reportState{ReportedAt: old.UTC().Format(time.RFC3339), FiveHourPercent: intPtr(5)}
	if !shouldReport(state, &reportWindow{UsedPercent: 5}, nil, time.Now()) {
		t.Fatal("an unchanged percentage past the throttle window must still heartbeat")
	}
}

func TestReportBodyOmitsAbsentWindows(t *testing.T) {
	body := reportBody(&reportWindow{UsedPercent: 5, ResetsAt: "r"}, nil)
	if _, ok := body["seven_day"]; ok {
		t.Error("seven_day must be omitted when absent, not sent as null/zero")
	}
	if _, ok := body["five_hour"]; !ok {
		t.Error("five_hour must be present")
	}
	raw, err := json.Marshal(body)
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Contains(raw, []byte(`"used_percent":5`)) {
		t.Errorf("expected used_percent in %s", raw)
	}
}

func TestRunCommandAlwaysPrintsAndNeverBlocksOnMissingConfig(t *testing.T) {
	stdin := strings.NewReader(`{
		"model": {"display_name": "Sonnet 5"},
		"workspace": {"current_dir": "/tmp/project"},
		"rate_limits": {"five_hour": {"utilization": 10, "resets_at": "x"}}
	}`)
	var stdout, stderr bytes.Buffer
	t.Setenv("HOME", t.TempDir())
	t.Setenv("XDG_CONFIG_HOME", t.TempDir())
	code := RunCommand(stdin, &stdout, &stderr)
	if code != 0 {
		t.Fatalf("exit code = %d, want 0", code)
	}
	if !strings.Contains(stdout.String(), "Sonnet 5") {
		t.Errorf("stdout = %q", stdout.String())
	}
}

func TestStatusLineNamesTheBoundAccountOnlyInAPool(t *testing.T) {
	authPath := filepath.Join(t.TempDir(), ".credentials.json")
	const base = "https://orchestrator.example"
	observe := func(body string) *accountpool.Context {
		accountpool.Load("claude", authPath, base).Observe("/auth", []byte(body))
		return accountpool.Load("claude", authPath, base)
	}
	pool := observe(`{"status":"valid","account_id":8,"verification_state":"verified","account_pool":true,
		"quota_pool":{"accounts":[{"id":1,"label":"email@example-company.example"},{"id":8,"label":"firstname.lastname@acme.example"}]}}`)
	if got := accountSegment(pool); got != "#8 firstname.lastname@acme…" {
		t.Fatalf("pool segment = %q", got)
	}
	payload := parsePayload([]byte(`{"model":{"display_name":"Opus"},"cwd":"/p/repo"}`))
	if line := renderStatusLineAt(payload, &reportWindow{UsedPercent: 12}, nil, "", accountSegment(pool)); line != "Opus · repo · 5h 12% · #8 firstname.lastname@acme…" {
		t.Fatalf("line = %q", line)
	}
	// The relayed /sync/bootstrap shape carries the same block under "auth".
	accountpool.Load("claude", authPath, base).Observe("/sync/bootstrap", []byte(`{"auth":{"status":"valid","account_id":1,"verification_state":"verified",
		"quota_pool":{"accounts":[{"id":1,"label":"a@x"},{"id":8,"label":"b@x"}]}}}`))
	if got := accountSegment(accountpool.Load("claude", authPath, base)); got != "#1 a@x" {
		t.Fatalf("switched segment = %q", got)
	}
	single := observe(`{"status":"valid","account_id":1,"verification_state":"verified","account_pool":true}`)
	if got := accountSegment(single); got != "" {
		t.Fatalf("single account segment = %q", got)
	}
	if accountSegment(nil) != "" {
		t.Fatal("no binding must add nothing")
	}
}

func TestStatusLineKeepsThePoolHintAcrossSiblingSaves(t *testing.T) {
	authPath := filepath.Join(t.TempDir(), ".credentials.json")
	const base = "https://orchestrator.example"
	accountpool.Load("claude", authPath, base).Observe("/auth", []byte(`{"status":"valid","account_id":1,"verification_state":"verified"}`))
	stale := accountpool.Load("claude", authPath, base) // bound to #1 before the pool grew
	accountpool.Load("claude", authPath, base).Observe("/auth", []byte(`{"status":"valid","account_id":1,"verification_state":"verified",
		"quota_pool":{"accounts":[{"id":1,"label":"a@x"},{"id":8,"label":"b@x"}]}}`))
	// The stale process saves the same account (no switch): the sibling's
	// pool hint survives.
	if _, _, err := stale.ApplySwitch(&accountpool.LeaseResponse{AccountID: 1, AccountLabel: "a@x"}); err != nil {
		t.Fatal(err)
	}
	if got := accountSegment(accountpool.Load("claude", authPath, base)); got != "#1 a@x" {
		t.Fatalf("segment after a stale save = %q", got)
	}
	// A switch by a process that never saw a pooled answer proves a pool.
	other := accountpool.Load("claude", filepath.Join(t.TempDir(), ".credentials.json"), base)
	if _, _, err := other.ApplySwitch(&accountpool.LeaseResponse{AccountID: 3, AccountLabel: "c@x"}); err != nil {
		t.Fatal(err)
	}
	if other.PoolSize < 2 {
		t.Fatalf("a switch proves a pool: %d", other.PoolSize)
	}
}

func intPtr(v int) *int { return &v }

func TestFreshPaceWindow(t *testing.T) {
	now := time.Date(2026, 11, 28, 12, 0, 0, 0, time.UTC)
	at := func(age time.Duration) string { return now.Add(-age).Format(time.RFC3339Nano) }
	for _, c := range []struct {
		name string
		st   *reportState
		want string
	}{
		{"fresh", &reportState{Pace: "pool room +0.4/h", PaceAt: at(5 * time.Minute)}, "pool room +0.4/h"},
		{"exactly 30 minutes", &reportState{Pace: "pool on course", PaceAt: at(30 * time.Minute)}, "pool on course"},
		{"31 minutes old", &reportState{Pace: "pool room +0.4/h", PaceAt: at(31 * time.Minute)}, ""},
		{"missing token", &reportState{PaceAt: at(time.Minute)}, ""},
		{"missing timestamp", &reportState{Pace: "pool hot"}, ""},
		{"bad timestamp", &reportState{Pace: "pool hot", PaceAt: "yesterday"}, ""},
		{"no state", nil, ""},
	} {
		if got := freshPace(c.st, now); got != c.want {
			t.Errorf("%s: %q, want %q", c.name, got, c.want)
		}
	}
}

func TestRenderStatusLineAppendsPaceAndKeepsOldOutput(t *testing.T) {
	payload := parsePayload([]byte(`{"model":{"display_name":"Opus"},"workspace":{"current_dir":"/srv/repo"}}`))
	five := &reportWindow{UsedPercent: 12}
	base := renderStatusLineAt(payload, five, nil, "", "#8 b@x")
	if got := renderStatusLineAt(payload, five, nil, "", "#8 b@x"); got != base {
		t.Fatalf("no pace changed the line: %q vs %q", got, base)
	}
	if got := renderStatusLineAt(payload, five, nil, "pool room +0.4/h", "#8 b@x"); got != base+" · pool room +0.4/h" {
		t.Fatalf("with pace: %q", got)
	}
	if got := renderStatusLineAt(statusPayload{}, nil, nil, "pool hot -0.8/h"); got != "pool hot -0.8/h" {
		t.Fatalf("pace only: %q", got)
	}
}

func TestStateRoundTripKeepsPaceAndOldStateLoads(t *testing.T) {
	path := filepath.Join(t.TempDir(), "state", "claude-quota-report-8.json")
	now := time.Date(2026, 11, 28, 12, 0, 0, 0, time.UTC)
	var resp reportResponse
	if err := json.Unmarshal([]byte(`{"status":"ok","pace":{"statusline":"pool room +0.4/h","computed_at":"2026-11-28T11:58:00.000Z"}}`), &resp); err != nil {
		t.Fatal(err)
	}
	writeState(path, newState(&reportWindow{UsedPercent: 12}, nil, now, &resp, nil))
	st := readState(path)
	if st == nil || st.Pace != "pool room +0.4/h" || st.PaceAt != "2026-11-28T11:58:00.000Z" || st.FiveHourPercent == nil || *st.FiveHourPercent != 12 {
		t.Fatalf("round trip = %+v", st)
	}
	if freshPace(st, now) != "pool room +0.4/h" || freshPace(st, now.Add(33*time.Minute)) != "" {
		t.Fatal("round-tripped token freshness")
	}
	// An answer without pace (older server, ignored report) keeps the previous
	// token, which ages out on its own timestamp.
	var oldResp reportResponse
	if err := json.Unmarshal([]byte(`{"status":"ok"}`), &oldResp); err != nil {
		t.Fatal(err)
	}
	if kept := newState(nil, nil, now, &oldResp, st); kept.Pace != st.Pace || kept.PaceAt != st.PaceAt {
		t.Fatalf("previous token dropped: %+v", kept)
	}
	if fresh := newState(nil, nil, now, &oldResp, nil); fresh.Pace != "" || fresh.PaceAt != "" {
		t.Fatalf("invented a token: %+v", fresh)
	}
	// A state file written by an older wrapper has no pace keys at all.
	raw, _ := json.Marshal(newState(&reportWindow{UsedPercent: 3}, nil, now, nil, nil))
	if bytes.Contains(raw, []byte("pace")) {
		t.Fatalf("old-shaped state grew pace keys: %s", raw)
	}
}

func TestShouldReportIgnoresOlderReadingOfSameWindow(t *testing.T) {
	now := time.Now()
	state := &reportState{ReportedAt: now.UTC().Format(time.RFC3339), FiveHourPercent: intPtr(42), FiveHourResetsAt: "2026-12-04T10:00:00Z"}
	if shouldReport(state, &reportWindow{UsedPercent: 41, ResetsAt: "2026-12-04T10:00:00Z"}, nil, now) {
		t.Fatal("a lower reading of the same window is a stale session, not news")
	}
	if !shouldReport(state, &reportWindow{UsedPercent: 3, ResetsAt: "2026-12-04T15:00:00Z"}, nil, now) {
		t.Fatal("a later window must report at once, even with a lower percentage")
	}
	if shouldReport(state, &reportWindow{UsedPercent: 90, ResetsAt: "2026-12-04T05:00:00Z"}, nil, now) {
		t.Fatal("an earlier window is an older reading")
	}
}

func TestShouldReportBacksOffAfterFailure(t *testing.T) {
	now := time.Now()
	state := &reportState{ReportedAt: now.Add(-time.Hour).UTC().Format(time.RFC3339), FiveHourPercent: intPtr(5), FailedAt: now.Add(-10 * time.Second).UTC().Format(time.RFC3339)}
	if shouldReport(state, &reportWindow{UsedPercent: 9}, nil, now) {
		t.Fatal("a render shortly after a failed report must not ask again")
	}
	if !shouldReport(state, &reportWindow{UsedPercent: 9}, nil, now.Add(failureBackoff)) {
		t.Fatal("the report must be retried once the backoff passed")
	}
}
