// Package claudequota implements `cxx claude-quota-statusline`, the
// fleet-owned Claude Code statusLine command (wired in via
// client-config.ts's renderClaudeSettingsPartialForHost, gated on the host's
// own self-reported wrapper version so an older `cxx` is never handed a
// statusLine command it does not understand yet).
//
// Claude Code invokes this command as a subprocess on every statusline
// render and feeds a JSON payload on stdin; as of Claude Code >= 2.1.80 that
// payload includes a `rate_limits` object carrying the account's own
// already-computed Pro/Max quota for the 5-hour and 7-day windows (see
// anthropics/claude-code#20636 and its CHANGELOG entry). Percentage and reset
// fields vary by native version (see rawWindow). This package has two jobs:
// print a usable statusline, and — throttled — report those percentages to the
// orchestrator so the dashboard's Claude usage card has a live number.
//
// This is the fleet's primary source of Claude usage/quota data (push-first:
// Anthropic's Consumer Terms restrict third-party use of a subscription's
// OAuth token). Claude Code itself computes this number; this command only
// relays what it already said. The server reads an account itself only after
// a window reset, with the canonical access token and never a refresh
// (api/src/services/claude-usage-read.ts), and banked.go reads the account's
// banked resets beside a running session.
package claudequota

import (
	"context"
	"encoding/json"
	"fmt"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/accountpool"
	"io"
	"math"
	"net/http"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"

	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/accountgate"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/claude"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/config"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/ipc"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/persona/claude/orchestrator"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/signing"
)

// minReportInterval bounds how often this fires the network call, independent
// of how often Claude Code refreshes the statusline (which can be as often as
// every render). A changed percentage always reports immediately regardless
// of this floor. Matches ChatGptUsageService's MIN_REFRESH_SECONDS (300s):
// that service is one server-side poller, this is one call per host, so
// matching its order of magnitude is what keeps steady-state row volume
// comparable instead of a per-render insert flood.
const minReportInterval = 5 * time.Minute

// failureBackoff keeps an unreachable server from being asked on every render
// (Claude Code re-renders the statusline as often as every second).
const failureBackoff = time.Minute

// Small and deliberately so: this runs inside Claude Code's statusline
// render, and this fleet has no confirmed number for how long Claude Code
// lets that command run before it gives up. A short, bounded worst case
// under any plausible budget beats guessing at "comfortably under" a number
// nobody here has measured.
const networkTimeout = 800 * time.Millisecond

// paceMaxAge bounds how old the cached pool pace token may be (by the
// server's computed_at) and still be shown.
const paceMaxAge = 30 * time.Minute

// reportResponse is the part of POST /claude/usage/report this command reads:
// the pool pace token of quota pace v1 (absent on older servers and on
// ignored reports).
type reportResponse struct {
	Status string `json:"status"`
	Pace   *struct {
		Statusline string `json:"statusline"`
		ComputedAt string `json:"computed_at"`
	} `json:"pace,omitempty"`
}

// reportWindow is one resolved rate-limit window ready to render or report.
type reportWindow struct {
	UsedPercent float64
	ResetsAt    string
}

// The installed native 2.1.304 statusline projector uses used_percentage and
// forwards numeric Unix-second resets_at. Retain utilization and ISO-string
// compatibility, decoding resets independently so bad timestamps retain usage.
type rawWindow struct {
	Utilization    *float64        `json:"utilization"`
	UsedPercentage *float64        `json:"used_percentage"`
	UsedPercent    *float64        `json:"used_percent"`
	ResetsAt       json.RawMessage `json:"resets_at"`
	ResetAt        json.RawMessage `json:"reset_at"`
}

func normalizeResetAt(raw json.RawMessage) string {
	var text string
	if json.Unmarshal(raw, &text) == nil {
		if instant, err := time.Parse(time.RFC3339Nano, text); err == nil {
			return instant.UTC().Format(time.RFC3339Nano)
		}
		return ""
	}
	var seconds int64
	if json.Unmarshal(raw, &seconds) != nil || seconds <= 0 || seconds >= 253402300800 {
		return ""
	}
	return time.Unix(seconds, 0).UTC().Format(time.RFC3339)
}

func (w *rawWindow) resolve() *reportWindow {
	if w == nil {
		return nil
	}
	pct := w.Utilization
	if pct == nil {
		pct = w.UsedPercentage
	}
	if pct == nil {
		pct = w.UsedPercent
	}
	if pct == nil {
		return nil
	}
	resetsAt := normalizeResetAt(w.ResetsAt)
	if resetsAt == "" {
		resetsAt = normalizeResetAt(w.ResetAt)
	}
	return &reportWindow{UsedPercent: *pct, ResetsAt: resetsAt}
}

// statusPayload is the subset of Claude Code's statusline stdin JSON this
// command reads. Unknown fields are ignored; a payload from an older Claude
// Code version (no rate_limits) or a malformed one both decode to a mostly
// zero-value payload rather than an error — the statusline must never fail.
type statusPayload struct {
	SessionID string `json:"session_id"`
	Model     struct {
		ID          string `json:"id"`
		DisplayName string `json:"display_name"`
	} `json:"model"`
	Workspace struct {
		CurrentDir string `json:"current_dir"`
	} `json:"workspace"`
	Cwd        string `json:"cwd"`
	RateLimits *struct {
		FiveHour *rawWindow `json:"five_hour"`
		SevenDay *rawWindow `json:"seven_day"`
	} `json:"rate_limits"`
}

func parsePayload(raw []byte) statusPayload {
	var p statusPayload
	_ = json.Unmarshal(raw, &p)
	return p
}

func extractRateLimits(p statusPayload) (fiveHour, sevenDay *reportWindow) {
	if p.RateLimits == nil {
		return nil, nil
	}
	return p.RateLimits.FiveHour.resolve(), p.RateLimits.SevenDay.resolve()
}

// accountLabelRunes keeps the account segment compact; longer labels are
// cut at the end.
const accountLabelRunes = 24

// accountSegment names the bound account when the scope's engine has more
// than one ("#8 b@example.com"); empty for a single account or no binding.
func accountSegment(binding *accountpool.Context) string {
	if binding == nil || binding.AccountID <= 0 || binding.PoolSize < 2 {
		return ""
	}
	label := strings.Join(strings.Fields(binding.AccountLabel), " ")
	label = strings.Map(func(r rune) rune {
		if r < 0x20 || r == 0x7f {
			return -1
		}
		return r
	}, label)
	if runes := []rune(label); len(runes) > accountLabelRunes {
		label = string(runes[:accountLabelRunes-1]) + "…"
	}
	segment := fmt.Sprintf("#%d %s", binding.AccountID, label)
	if label == "" {
		segment = fmt.Sprintf("#%d", binding.AccountID)
	}
	// The binding moved but the credentials file has not followed yet: the
	// requests still run on the account the file holds (cxx 0.9.222).
	if repair, pending := binding.Repair(); pending && repair.FromAccountID > 0 && repair.FromAccountID != binding.AccountID {
		segment += fmt.Sprintf(" (still #%d, switching)", repair.FromAccountID)
	}
	return segment
}

// renderStatusLineAt never returns an empty string: Claude Code renders
// whatever this prints verbatim, and a blank status bar reads as broken.
// account is the optional bound-account segment (see accountSegment) and pace
// the cached pool pace token, already checked for freshness by the caller (see freshPace).
func renderStatusLineAt(p statusPayload, fiveHour, sevenDay *reportWindow, pace string, account ...string) string {
	var segments []string

	model := strings.TrimSpace(p.Model.DisplayName)
	if model == "" {
		model = strings.TrimSpace(p.Model.ID)
	}
	if model != "" {
		segments = append(segments, model)
	}

	dir := strings.TrimSpace(p.Workspace.CurrentDir)
	if dir == "" {
		dir = strings.TrimSpace(p.Cwd)
	}
	if dir != "" {
		segments = append(segments, filepath.Base(dir))
	}

	if quota := formatQuotaSegment(fiveHour, sevenDay); quota != "" {
		segments = append(segments, quota)
	}
	for _, a := range account {
		if a != "" {
			segments = append(segments, a)
		}
	}
	if pace != "" {
		segments = append(segments, pace)
	}

	if len(segments) == 0 {
		return "clx"
	}
	return strings.Join(segments, " · ")
}

func formatQuotaSegment(fiveHour, sevenDay *reportWindow) string {
	var parts []string
	if fiveHour != nil {
		parts = append(parts, fmt.Sprintf("5h %d%%", roundPercent(fiveHour.UsedPercent)))
	}
	if sevenDay != nil {
		parts = append(parts, fmt.Sprintf("7d %d%%", roundPercent(sevenDay.UsedPercent)))
	}
	return strings.Join(parts, " ")
}

func roundPercent(v float64) int {
	return int(math.Round(v))
}

// reportState is the small on-disk throttle record at
// ~/.clx/state/claude-quota-report.json.
type reportState struct {
	ReportedAt      string `json:"reported_at"`
	FiveHourPercent *int   `json:"five_hour_percent,omitempty"`
	SevenDayPercent *int   `json:"seven_day_percent,omitempty"`
	// The window each reported percentage belongs to. A lower reading of the
	// same window comes from a session whose cached reading is older; it is
	// not news and waits for the interval.
	FiveHourResetsAt string `json:"five_hour_resets_at,omitempty"`
	SevenDayResetsAt string `json:"seven_day_resets_at,omitempty"`
	// FailedAt is the last report that did not reach the server. Renders
	// within failureBackoff of it do not try again.
	FailedAt string `json:"failed_at,omitempty"`
	// Pace is the server's pool pace token ("pool room +0.4/h") and PaceAt
	// its server computed_at; both come from the last report's answer.
	Pace   string `json:"pace,omitempty"`
	PaceAt string `json:"pace_at,omitempty"`
}

// freshPace returns the cached pace token while it is at most paceMaxAge old
// (by PaceAt); empty when missing, unparsable or older. A future PaceAt
// (clock skew) counts as fresh.
func freshPace(st *reportState, now time.Time) string {
	if st == nil {
		return ""
	}
	token := strings.Join(strings.Fields(st.Pace), " ")
	if token == "" {
		return ""
	}
	at, err := time.Parse(time.RFC3339Nano, st.PaceAt)
	if err != nil || now.Sub(at) > paceMaxAge {
		return ""
	}
	return token
}

// shouldReport fires on a changed rounded percentage (immediately) or once
// minReportInterval has elapsed since the last successful report (a
// heartbeat, so `fetched_at` on an unchanged reading still advances).
func shouldReport(prev *reportState, fiveHour, sevenDay *reportWindow, now time.Time) bool {
	if prev == nil {
		return true
	}
	if failed, err := time.Parse(time.RFC3339, prev.FailedAt); err == nil && now.Sub(failed) < failureBackoff && !now.Before(failed) {
		return false
	}
	if percentChanged(prev.FiveHourPercent, prev.FiveHourResetsAt, fiveHour) || percentChanged(prev.SevenDayPercent, prev.SevenDayResetsAt, sevenDay) {
		return true
	}
	reportedAt, err := time.Parse(time.RFC3339, prev.ReportedAt)
	return err != nil || now.Sub(reportedAt) >= minReportInterval
}

// percentChanged is news about a window: a later window, or a higher reading
// of the same one. Several sessions on one account render with readings of
// different age; reporting every difference made two of them alternate.
func percentChanged(prev *int, prevResetsAt string, w *reportWindow) bool {
	if w == nil {
		return false
	}
	rounded := roundPercent(w.UsedPercent)
	if prev == nil {
		return true
	}
	if w.ResetsAt != "" && prevResetsAt != "" && w.ResetsAt != prevResetsAt {
		return laterInstant(w.ResetsAt, prevResetsAt)
	}
	return rounded > *prev
}

func laterInstant(a, b string) bool {
	x, errA := time.Parse(time.RFC3339Nano, a)
	y, errB := time.Parse(time.RFC3339Nano, b)
	return errA == nil && errB == nil && x.After(y)
}

// newState records a successful report. The pace token comes from the answer;
// without one (older server, ignored report) the previous token is kept and
// ages out on its own server timestamp.
func newState(fiveHour, sevenDay *reportWindow, now time.Time, pace *reportResponse, prev *reportState) reportState {
	st := reportState{ReportedAt: now.UTC().Format(time.RFC3339)}
	if pace != nil && pace.Pace != nil && strings.TrimSpace(pace.Pace.Statusline) != "" {
		st.Pace, st.PaceAt = strings.TrimSpace(pace.Pace.Statusline), pace.Pace.ComputedAt
	} else if prev != nil {
		st.Pace, st.PaceAt = prev.Pace, prev.PaceAt
	}
	if fiveHour != nil {
		v := roundPercent(fiveHour.UsedPercent)
		st.FiveHourPercent, st.FiveHourResetsAt = &v, fiveHour.ResetsAt
	}
	if sevenDay != nil {
		v := roundPercent(sevenDay.UsedPercent)
		st.SevenDayPercent, st.SevenDayResetsAt = &v, sevenDay.ResetsAt
	}
	return st
}

func stateFilePath(account int64) (string, error) {
	home, err := os.UserHomeDir()
	if err != nil {
		return "", err
	}
	name := "claude-quota-report.json"
	if account > 0 {
		name = fmt.Sprintf("claude-quota-report-%d.json", account)
	}
	return filepath.Join(home, ".clx", "state", name), nil
}

// boundAccount names the account a report belongs to. A live account switch
// leaves the inherited CXX_PROVIDER_ACCOUNT_ID stale, so the scope's binding
// file wins whenever it exists; the environment is the fallback.
func boundAccount(binding *accountpool.Context) int64 {
	account, _ := strconv.ParseInt(os.Getenv("CXX_PROVIDER_ACCOUNT_ID"), 10, 64)
	if binding != nil && binding.AccountID > 0 {
		return binding.AccountID
	}
	return account
}

// loadBinding reads the scope's binding file (nil without config).
func loadBinding(cfg *config.Config) *accountpool.Context {
	if cfg == nil {
		return nil
	}
	authPath, err := claude.AuthPath()
	if err != nil {
		return nil
	}
	return accountpool.Load("claude", authPath, cfg.Orchestrator.BaseURL)
}

func loadReportConfig() *config.Config {
	path, err := config.DefaultPathForEngine(config.EngineClaude)
	if err != nil {
		return nil
	}
	pubkey, _ := signing.PublicKey()
	cfg, err := config.LoadForEngine(path, pubkey, false, config.EngineClaude)
	if err != nil {
		return nil
	}
	return cfg
}

func readState(path string) *reportState {
	raw, err := os.ReadFile(path)
	if err != nil {
		return nil
	}
	var st reportState
	if err := json.Unmarshal(raw, &st); err != nil {
		return nil
	}
	return &st
}

func writeState(path string, st reportState) {
	raw, err := json.Marshal(st)
	if err != nil {
		return
	}
	_ = os.MkdirAll(filepath.Dir(path), 0o700)
	_ = os.WriteFile(path, raw, 0o600)
}

func reportBody(fiveHour, sevenDay *reportWindow) map[string]any {
	return sourcedReportBody("statusline", fiveHour, sevenDay)
}

func sourcedReportBody(source string, fiveHour, sevenDay *reportWindow) map[string]any {
	body := map[string]any{"source": source}
	accountpool.AddEnvironmentBinding(body)
	if fiveHour != nil {
		body["five_hour"] = map[string]any{"used_percent": fiveHour.UsedPercent, "resets_at": fiveHour.ResetsAt}
	}
	if sevenDay != nil {
		body["seven_day"] = map[string]any{"used_percent": sevenDay.UsedPercent, "resets_at": sevenDay.ResetsAt}
	}
	return body
}

// attemptReport builds a client from on-disk config and posts the report.
// Any failure (no config yet, unreachable orchestrator, ...) is swallowed:
// the next statusline render tries again, and the statusline itself must
// never fail or print an error on account of the network.
func attemptReport(cfg *config.Config, account int64, source string, fiveHour, sevenDay *reportWindow) (*reportResponse, bool) {
	if cfg == nil {
		return nil, false
	}
	client, err := orchestrator.New(orchestrator.Options{
		BaseURL:       cfg.Orchestrator.BaseURL,
		APIKey:        cfg.Orchestrator.APIKey,
		AllowInsecure: cfg.Orchestrator.AllowInsecure,
		Timeout:       networkTimeout,
	})
	if err != nil {
		return nil, false
	}
	ctx, cancel := context.WithTimeout(context.Background(), networkTimeout)
	defer cancel()
	body := sourcedReportBody(source, fiveHour, sevenDay)
	if account > 0 {
		body["account_id"] = account
	}
	var out reportResponse
	if err = client.JSON(ctx, http.MethodPost, "/claude/usage/report", body, &out, 0); err != nil {
		return nil, false
	}
	return &out, true
}

// RunCommand implements `cxx claude-quota-statusline`. Always exits 0 and
// always prints exactly one statusline: reporting is a throttled side
// effect, never something the caller waits on or that can fail the render.
func RunCommand(stdin io.Reader, stdout, _ io.Writer) int {
	raw, _ := io.ReadAll(io.LimitReader(stdin, 1<<20))
	payload := parsePayload(raw)
	fiveHour, sevenDay := extractRateLimits(payload)
	noteSessionModel(payload, time.Now())

	cfg := loadReportConfig()
	binding := loadBinding(cfg)
	account := boundAccount(binding)
	statePath, pathErr := stateFilePath(account)
	var prev *reportState
	if pathErr == nil {
		prev = readState(statePath)
	}
	now := time.Now().UTC()
	// The pace token is the one cached by the previous report: no extra
	// network call, so it lags by at most one report.
	fmt.Fprintln(stdout, renderStatusLineAt(payload, fiveHour, sevenDay, freshPace(prev, now), accountSegment(binding)))

	if fiveHour == nil && sevenDay == nil || pathErr != nil {
		return 0
	}
	reportIfDue(cfg, account, statePath, "statusline", fiveHour, sevenDay, now)
	return 0
}

// noteSessionModel records the model the session shows in the launch's gate
// directory when it differs from what is recorded there, so the lease holder
// reports it (accountgate.ModelRecord, cxx 1.1.10). This covers an
// interactive /model also where no PostModelSwitch hook runs. A local file,
// no network; any failure is ignored.
func noteSessionModel(p statusPayload, now time.Time) {
	dir := os.Getenv(accountgate.EnvDir)
	if dir == "" {
		return
	}
	accountgate.NoteModel(dir, p.Model.ID, p.SessionID, "statusline", now)
}

// reportIfDue posts the readings once the throttle allows it and records the
// outcome. Statusline renders and headless runs of one account share the
// state file and its lock, so they never double-report.
func reportIfDue(cfg *config.Config, account int64, statePath, source string, fiveHour, sevenDay *reportWindow, now time.Time) {
	prev := readState(statePath)
	if !shouldReport(prev, fiveHour, sevenDay, now) {
		return
	}
	// Every session on the account renders its own statusline: one of them
	// reports, the others see its state on their next render.
	lock, err := ipc.TryAcquireExclusivePath(statePath + ".lock")
	if err != nil {
		return
	}
	defer func() { _ = lock.Release() }()
	if prev = readState(statePath); !shouldReport(prev, fiveHour, sevenDay, now) {
		return
	}
	if resp, ok := attemptReport(cfg, account, source, fiveHour, sevenDay); ok {
		writeState(statePath, newState(fiveHour, sevenDay, now, resp, prev))
	} else {
		failed := reportState{ReportedAt: now.Format(time.RFC3339)}
		if prev != nil {
			failed = *prev
		}
		failed.FailedAt = now.Format(time.RFC3339)
		writeState(statePath, failed)
	}
}
