// Package summary builds the ScreenInput for the cdx boot/status screen by
// combining the auth-retrieve response with locally-known state.
package summary

import (
	"context"
	"fmt"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/quotaemulation"
	"strings"
	"time"

	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/codex"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/config"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/operatorerror"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/persona/codex/orchestrator"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/persona/codex/ui"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/poolview"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/terminalui"
)

// Inputs is what callers pass when building a screen state.
type Inputs struct {
	Config         *config.Config
	WrapperVersion string
	Auth           *orchestrator.AuthRetrieveResponse
	AuthErr        error
	Concurrent     bool
	ConcurrentNote string // override text for the "concurrent" boot-screen row

	// Resource checks distinguish a proven unchanged resource from a skipped
	// or failed best-effort sync. Updated is only rendered on a checked,
	// successful resource.
	SkillsSync ResourceSync
	ConfigSync ResourceSync
	AuthSynced bool
	LaunchArgs []string // upstream args for per-invocation model/profile truth
	// StatusOnly suppresses resource-sync markers because `cdx status` probes
	// /auth only and must not present unprobed skills/config as healthy.
	StatusOnly bool
	// SkipVersionProbe avoids spawning the native CLI for an unrendered screen.
	// Quota and auth decisions are still derived from the supplied response.
	SkipVersionProbe bool
	// CodexVersion is a version the caller already probed (concurrently with
	// the bundle); when set Build uses it instead of spawning the CLI again.
	CodexVersion string
	// Sessions carries the historical API `sessions` block. Its fleet values
	// are recent-host / managed-sync activity, not proven engine launches.
	// Nil hides the block; LocalNow is computed wrapper-side.
	Sessions *SessionCounts
	// Pool is the account pool from GET /auth/accounts (`cdx status`); nil
	// falls back to the auth answer's quota_pool.
	Pool *poolview.State
}

// ResourceSync is the per-run outcome for one boot-screen resource marker.
// Err is advisory: resource sync remains best-effort and never blocks launch.
type ResourceSync struct {
	Checked  bool
	Updated  bool
	Err      error
	Warnings []string
}

// SessionCounts is the historical internal name for the activity block.
// LocalNow comes from the host process table; the compatible server fields
// represent recent hosts and managed sync attempts, not proven launches.
type SessionCounts struct {
	LocalNow int64
	FleetNow int64
	Today    int64
	Month    int64
}

// Build converts the auth response + local state into a ScreenInput.
func Build(ctx context.Context, in Inputs) ui.ScreenInput {
	cfg := in.Config
	auth := in.Auth

	codexVer := "unknown"
	if in.CodexVersion != "" {
		codexVer = in.CodexVersion
	} else if !in.SkipVersionProbe {
		codexVer = codex.Version(ctx)
	}
	// An unknown or outdated version is information: the managed update
	// installs the target on its own (operator rule, terminalui/needs.go).
	codexTone := ui.ToneOK
	if unknownVersion(codexVer) {
		codexTone = ui.ToneDim
	}
	codexTarget := ""

	wrapperVer := ""
	if in.WrapperVersion != "" {
		wrapperVer = in.WrapperVersion
	} else if cfg != nil {
		wrapperVer = cfg.Wrapper.Version
	}
	wrapperTone := ui.ToneOK
	if unknownVersion(wrapperVer) {
		wrapperTone = ui.ToneDim
	}
	wrapperTarget := ""

	insecure := false
	browserOS := false
	if cfg != nil {
		insecure = !cfg.Host.Secure
		browserOS = cfg.Host.BrowserOSMCPEnabled
	}
	fqdn := ""
	model := ""
	effort := ""
	if cfg != nil {
		fqdn = cfg.Host.FQDN
		if cfg.EngineOptions.ModelOverride != nil {
			model = strings.TrimSpace(*cfg.EngineOptions.ModelOverride)
		}
		if cfg.EngineOptions.ReasoningEffortOverride != nil {
			effort = strings.TrimSpace(*cfg.EngineOptions.ReasoningEffortOverride)
		}
	}

	var laneStr string
	var launchLane string
	var apiCalls int64
	var dots []ui.HealthDot
	var quotaRows []ui.QuotaRow
	var quotaAccounts []terminalui.QuotaAccount
	var warnText, hotText, blockText, quotaNote string
	var quotaPace terminalui.PaceNote
	var forecastTone ui.Tone
	result := "Ready — all systems operational."
	if in.StatusOnly {
		result = "API and auth checks passed."
	} else if !in.SkillsSync.Checked || !in.ConfigSync.Checked {
		result = "Ready to launch; managed resources not checked."
	}
	resultTone := ui.ToneOK

	if auth != nil {
		if auth.Host != nil {
			insecure = !auth.Host.Secure
			browserOS = auth.Host.BrowserOSMCPEnabled
			laneStr = auth.Host.LanePreference
			if codex.LaneModel(laneStr) != "" {
				launchLane = strings.ToLower(strings.TrimSpace(laneStr))
			}
			apiCalls = auth.Host.APICalls
			if strings.TrimSpace(auth.Host.ModelOverride) != "" {
				model = strings.TrimSpace(auth.Host.ModelOverride)
			}
			if strings.TrimSpace(auth.Host.ReasoningEffort) != "" {
				effort = strings.TrimSpace(auth.Host.ReasoningEffort)
			}
		}
		if auth.APICalls > 0 {
			apiCalls = auth.APICalls
		}
		if auth.ChatGPT != nil {
			laneStr = effectiveQuotaLane(auth)
		}
		if auth.Versions != nil {
			if target := clientTarget(auth.Versions); shouldShowClientTarget(codexVer, target, auth.Versions.ClientVersionEnforceExact) {
				codexTone = ui.ToneDim
				codexTarget = target
			}
			if auth.Versions.WrapperVersion != nil && wrapperVer != "" && wrapperVer != *auth.Versions.WrapperVersion {
				wrapperTone = ui.ToneDim
				wrapperTarget = *auth.Versions.WrapperVersion
			}
		}

		dots = buildDots(auth, in)
		pool := in.Pool
		if pool == nil && !auth.QuotaUnlimited {
			pool = poolview.FromQuotaPool(auth.QuotaPool, auth.AccountID, nil, nil)
		}
		limit, warnAt := quotaLimits(auth)
		headroom := pool.HasHeadroom(limit)
		quotaRows, warnText, hotText, blockText = buildQuotaFor(auth, headroom)
		if pool.Multi() {
			quotaAccounts = pool.Rows(warnAt, limit, time.Now())
			quotaNote = pool.Note(limit)
			quotaPace = pool.PaceNote()
		}
		extraRows, emulationNotice := quotaemulation.Display(auth.QuotaSnapshot, time.Now())
		quotaRows = append(quotaRows, extraRows...)
		if emulationNotice != "" {
			if warnText != "" {
				warnText += "; "
			}
			warnText += emulationNotice
		}
		forecastTone = activeQuotaProjectionTone(quotaRows, effectiveQuotaLane(auth))
		// No synthesized forecast warn line here: a Warn/Fail forecast tone is
		// only ever set alongside a non-empty row Projection, so the lane's own
		// quota row already renders the forecast with its numbers ("forecast
		// ~190% at reset; 100% in 2d 12h"), and the result footer states the
		// outcome. Prose in between restated both without adding anything.
		//
		// Note this drops the in-panel line and keeps the footer — the opposite
		// of concurrentResultAlreadyShown, which suppresses the footer. That is
		// deliberate: there the in-panel note is the only carrier of the detail,
		// here it was the redundant one.
	} else {
		// No auth response — degrade.
		dots = []ui.HealthDot{
			{Name: "api", Tone: ui.ToneFail},
			{Name: "auth", Tone: ui.ToneFail},
		}
		result = "API unreachable; run `cdx doctor`."
		resultTone = ui.ToneFail
	}
	if strings.TrimSpace(model) == "" || strings.TrimSpace(effort) == "" {
		localModel, localEffort := localCodexPreferences()
		if strings.TrimSpace(model) == "" {
			model = localModel
		}
		if strings.TrimSpace(effort) == "" {
			effort = localEffort
		}
	}
	if selection := codex.ModelContext(in.LaunchArgs, launchLane); selection != "" {
		model = selection
	}
	if selection := codex.EffortContext(in.LaunchArgs, launchLane); selection != "" {
		effort = selection
	}

	// Only a blocked launch sets the tone here. Everything that repairs itself
	// (an open access window, near quota and forecasts, a resource sync that
	// retries, an update) is information; what needs the operator comes from
	// the checks and the items below (terminalui/needs.go).
	if in.AuthErr != nil {
		result = fmt.Sprintf("Sync failed: %s.", operatorerror.Summary(in.AuthErr, "cdx"))
		resultTone = ui.ToneFail
	} else if insecure && in.AuthSynced {
		result = "Synced on a host that needs approval; auth refreshed."
	}
	if blockText != "" {
		if auth != nil && auth.QuotaHardFail {
			if resultTone != ui.ToneFail {
				result = "Quota blocked; refusing to launch unless QUOTA_HARD_FAIL=0."
			}
			resultTone = ui.ToneFail
		} else {
			// Advisory: the launch goes ahead and the window resets by itself.
			// The row already says "at limit": a notice, not a card line.
			hotText = blockText
			blockText = ""
		}
	}
	_ = forecastTone

	// The fleet master switch outranks every other verdict: nothing else on
	// this screen matters while the administrator has the engine switched off.
	if label := SuspensionResult(cfg, auth); label != "" {
		result, resultTone = label, ui.ToneFail
	}

	theme := ""
	if cfg != nil && cfg.EngineOptions.AdminThemeHint != nil {
		theme = *cfg.EngineOptions.AdminThemeHint
	}

	var needs []terminalui.NeedItem
	if auth != nil {
		if item, ok := terminalui.AccessNeedForStatus(auth.Status, fqdn); ok {
			needs = append(needs, item)
		} else if terminalui.NeedsSignIn(auth.Status, auth.VerificationState) && in.AuthErr == nil {
			needs = append(needs, terminalui.SignInNeed("cdx"))
		}
	}
	return ui.ScreenInput{
		NeedsYou:       needs,
		WrapperVersion: wrapperVer,
		WrapperTone:    wrapperTone,
		WrapperTarget:  wrapperTarget,
		CodexVersion:   codexVer,
		CodexTone:      codexTone,
		CodexTarget:    codexTarget,
		HostFQDN:       fqdn,
		Insecure:       insecure,
		BrowserOS:      browserOS,
		Model:          model,
		Effort:         effort,
		Lane:           laneStr,
		APICalls:       apiCalls,
		Concurrent:     in.Concurrent,
		ConcurrentNote: in.ConcurrentNote,
		Dots:           dots,
		QuotaRows:      quotaRows,
		QuotaAccounts:  quotaAccounts,
		QuotaNote:      quotaNote,
		QuotaPace:      quotaPace,
		QuotaWarn:      warnText,
		QuotaHot:       hotText,
		QuotaBlock:     blockText,
		SessionRows:    sessionRows(in.Sessions),
		ResultLabel:    result,
		ResultTone:     resultTone,
		Theme:          theme,
	}
}

func clientTarget(v *orchestrator.VersionSummary) string {
	if v == nil {
		return ""
	}
	if v.ClientVersionOverride != nil && strings.TrimSpace(*v.ClientVersionOverride) != "" {
		return strings.TrimSpace(*v.ClientVersionOverride)
	}
	if v.ClientVersion != nil {
		return strings.TrimSpace(*v.ClientVersion)
	}
	return ""
}

func shouldShowClientTarget(current, target string, enforceExact bool) bool {
	current = strings.TrimSpace(current)
	target = strings.TrimSpace(target)
	if target == "" || target == "latest" || current == target {
		return false
	}
	if current == "" || current == "unknown" {
		return true
	}
	if enforceExact {
		return true
	}
	return codex.SemverGT(target, current)
}

func unknownVersion(version string) bool {
	version = strings.TrimSpace(version)
	return version == "" || strings.EqualFold(version, "unknown")
}

// sessionRows turns the per-run SessionCounts struct into the labeled rows
// the boot-screen renderer expects. Returns nil when the server omitted the
// fleet block (legacy server / offline / etc.) so the screen renderer skips
// the entire section.
func sessionRows(s *SessionCounts) []ui.SessionRow {
	if s == nil {
		return nil
	}
	return []ui.SessionRow{
		{Label: "local procs", Count: s.LocalNow},
		{Label: "hosts 30m", Count: s.FleetNow},
		{Label: "syncs UTC day", Count: s.Today},
		{Label: "syncs UTC month", Count: s.Month},
	}
}

func buildDots(auth *orchestrator.AuthRetrieveResponse, in Inputs) []ui.HealthDot {
	status := strings.ToLower(strings.TrimSpace(auth.Status))
	apiTone := ui.ToneOK
	if status == "" || status == "error" || status == "offline" {
		apiTone = ui.ToneFail
	}

	authTone := ui.ToneOK
	switch status {
	case "valid", "ok", "current", "unchanged":
		authTone = ui.ToneOK
	case "outdated", "updated":
		// An outdated copy that did not sync this run is refreshed on the next.
		if in.AuthSynced {
			authTone = ui.ToneOK
		} else {
			authTone = ui.ToneDim
		}
	case "missing", "upload_required":
		authTone = ui.ToneWarn
	case "disabled", "suspended", "invalid", "insecure-denied", "insecure_denied":
		authTone = ui.ToneFail
	case "insecure", "insecure_pending":
		authTone = ui.ToneWarn
	default:
		// Fail closed: "offline"/"error"/"" and any status this wrapper
		// doesn't recognize yet must not render as a healthy green dot.
		authTone = ui.ToneFail
	}
	// A live-verification failure overrides the digest-derived tone: the token
	// the host would launch with does not authenticate, so the dot must read red
	// even when the digest status alone looked green.
	switch strings.ToLower(strings.TrimSpace(auth.VerificationState)) {
	case "failed":
		authTone = ui.ToneFail
	case "unknown", "pending", "stale":
		// The server re-checks on its own: not verified yet, not a warning.
		if authTone == ui.ToneOK {
			authTone = ui.ToneDim
		}
	}
	if in.AuthErr != nil {
		authTone = ui.ToneFail
	}

	dots := []ui.HealthDot{
		{Name: "api", Tone: apiTone},
		{Name: "auth", Tone: authTone, Updated: in.AuthSynced && in.AuthErr == nil && authTone == ui.ToneOK},
	}
	if !in.StatusOnly {
		dots = append(dots,
			ui.HealthDot{Name: "skills", Tone: resourceTone(in.SkillsSync), Updated: resourceUpdated(in.SkillsSync), Note: resourceNote(in.SkillsSync)},
			ui.HealthDot{Name: "config", Tone: resourceTone(in.ConfigSync), Updated: resourceUpdated(in.ConfigSync), Note: resourceNote(in.ConfigSync)},
		)
	}
	// No runner dot: versions.runner_state now carries the fleet's credential
	// verdict for the engine, which a host user cannot fix; this host's own
	// credential is the auth dot (verification_state). See
	// docs/terminal-design.md, "Credential check".
	return dots
}

// resourceTone: a sync that failed is retried on the next run, so it is
// information (with the "retries" note), never a warning.
func resourceTone(state ResourceSync) ui.Tone {
	if state.Err != nil {
		return ui.ToneDim
	}
	if !state.Checked {
		return ui.ToneDim
	}
	return ui.ToneOK
}

// resourceNote marks a failed sync as retried on the next run.
func resourceNote(state ResourceSync) string {
	if state.Err != nil {
		return terminalui.RetriesNote
	}
	return ""
}

func resourceUpdated(state ResourceSync) bool {
	return state.Checked && state.Err == nil && state.Updated
}

// quotaLimits are the bar thresholds: the fleet quota limit (100 when the
// server sent none) and the warning level ten points below it.
func quotaLimits(auth *orchestrator.AuthRetrieveResponse) (limit, warnAt int) {
	limit = 100
	if auth != nil && auth.QuotaLimitPercent != nil {
		limit = max(50, min(100, *auth.QuotaLimitPercent))
	}
	return limit, max(50, limit-10)
}

// buildQuotaFor renders the bound account's windows. poolHeadroom (another
// account of the pool is below its ceiling; Codex moves there at the next
// launch) keeps a high reading or forecast from raising attention. A reached
// limit still blocks or warns: this run stays on the bound account.
//
// It returns the rows, a quota note the rows do not show (stale or missing
// telemetry), the near-limit sentence its row already shows (hot: compact
// and headless output only, TD-10) and the blocking sentence.
func buildQuotaFor(auth *orchestrator.AuthRetrieveResponse, poolHeadroom bool) (rows []ui.QuotaRow, warnText, hotText, blockText string) {
	if auth != nil && auth.QuotaUnlimited {
		return nil, "", "", ""
	}
	q := auth.ChatGPT
	if q == nil {
		return nil, "", "", ""
	}
	now := time.Now()
	telemetryWarning := quotaTelemetryWarning(q, now)
	activeLane := effectiveQuotaLane(auth)
	rows = []ui.QuotaRow{}
	limitPct, warnAt := quotaLimits(auth)

	activeWindowStale := false
	addRow := func(fallbackLabel string, used *int, lim, resetAfter *int64, resetAt, lane string) {
		remaining, resetSec, windowStale, note := quotaWindowClock(q.FetchedAt, resetAfter, resetAt, lim, now)
		if windowStale && lane == activeLane {
			activeWindowStale = true
			warnText = "ChatGPT quota window needs a new report: " + note
		}
		if used == nil {
			return
		}
		if *used < 0 || *used > 100 {
			if lane == activeLane {
				activeWindowStale = true
				warnText = "ChatGPT quota telemetry contains an invalid percentage"
			}
			return
		}
		label := quotaWindowLabel(fallbackLabel, lim)
		row := ui.QuotaRow{
			Label:      label,
			Used:       *used,
			Lane:       lane,
			WarnAtPct:  warnAt,
			BlockAtPct: limitPct,
		}
		row.ResetAfter = remaining
		row.Note = note
		row.Stale = telemetryWarning != "" || windowStale
		if row.Stale && row.Note == "" {
			row.Note = "last reported usage"
		}
		var limSec int64
		if lim != nil {
			limSec = *lim
		}
		if limSec > 0 && limSec <= int64((1<<63-1)/time.Second) {
			row.WindowDuration = time.Duration(limSec) * time.Second
		}
		if !row.Stale {
			row.Projection = quotaProjectionNoteAt(*used, limSec, resetSec, int64(row.ResetAfter/time.Second))
		}
		if row.Projection != "" {
			row.ProjectionTone = ui.ToneDim
			projected := ui.ProjectUsage(*used, limSec, resetSec)
			row.Projected = projected
			switch {
			case poolHeadroom:
				// The next launch moves to an account with headroom: the
				// forecast stays as dim context.
			case projected >= limitPct:
				row.ProjectionTone = ui.ToneFail
			case projected >= warnAt:
				row.ProjectionTone = ui.ToneWarn
			}
		}
		rows = append(rows, row)

		// Inactive-lane saturation is useful context, not a launch gate for the
		// lane this host will actually use.
		if row.Stale || lane != activeLane {
			return
		}
		if *used >= limitPct && blockText == "" {
			blockText = fmt.Sprintf("%s quota reached (%d%% used%s)", terminalui.QuotaWindowName(label), *used, quotaResetDetail(row.ResetAfter))
		} else if *used >= warnAt && hotText == "" && !poolHeadroom {
			hotText = fmt.Sprintf("%s quota high (%d%% used%s)", terminalui.QuotaWindowName(label), *used, quotaResetDetail(row.ResetAfter))
		}
	}

	addRow("5h", q.PrimaryUsed, q.PrimaryLimitSec, q.PrimaryResetAfter, q.PrimaryResetAt, "normal")
	addRow("weekly", q.SecondaryUsed, q.SecondaryLimitSec, q.SecondaryResetAfter, q.SecondaryResetAt, "normal")

	partition := 0
	if auth.QuotaWeekPartition != nil {
		partition = *auth.QuotaWeekPartition
	} else if q.WeekPart != nil {
		partition = *q.WeekPart
	}
	if partition == 5 || partition == 7 {
		daily := q.DailyUsed
		if daily == nil || *daily < 0 || *daily > 100 {
			if warnText == "" {
				warnText = "Daily quota usage unavailable"
			}
		} else {
			// DailyUsed is the observed weekly percentage-point delta since
			// the first usable UTC-day snapshot. Each day gets 1/partition
			// of the week, so its allowance percentage is delta * partition.
			used := *daily * partition
			stale := telemetryWarning != ""
			for _, stamp := range []string{q.FetchedAt, q.DailyBaselineAt} {
				if stamp == "" {
					continue
				}
				at, err := time.Parse(time.RFC3339, stamp)
				if err != nil || at.UTC().Format("2006-01-02") != now.UTC().Format("2006-01-02") {
					stale = true
				}
			}
			tomorrow := time.Date(now.UTC().Year(), now.UTC().Month(), now.UTC().Day()+1, 0, 0, 0, 0, time.UTC)
			note := fmt.Sprintf("%d%% of allowance; today used %d%% of week; allowance %.2f%%/day", used, *daily, 100.0/float64(partition))
			rows = append(rows, ui.QuotaRow{Label: "daily", Used: min(100, used), Lane: "normal", ResetAfter: tomorrow.Sub(now), WindowDuration: 24 * time.Hour, Note: note, Stale: stale, WarnAtPct: warnAt, BlockAtPct: limitPct})
			if !stale && activeLane == "normal" {
				if used >= limitPct && blockText == "" {
					blockText = fmt.Sprintf("daily allowance reached (%d%% of allowance; resets at UTC midnight)", used)
				} else if used >= warnAt && hotText == "" && !poolHeadroom {
					hotText = fmt.Sprintf("daily allowance high (%d%% of allowance)", used)
				}
			} else if stale && warnText == "" {
				warnText = "Daily quota usage needs a current UTC-day report"
			}
		}
	}

	// Stale, malformed, or unavailable quota telemetry remains useful as
	// last-known context, but it must never warn/block from percentage,
	// provider-gate, or burn-rate projections as if it were current.
	if telemetryWarning != "" {
		return rows, telemetryWarning, "", ""
	}
	if blockText == "" && !activeWindowStale && (providerQuotaBlocked(q) || quotaStatusBlocked(q.Status)) {
		blockText = fmt.Sprintf("%s lane quota reached (provider reported limit)", activeLane)
	}
	return rows, warnText, hotText, blockText
}

func quotaStatusBlocked(status string) bool {
	switch strings.ToLower(strings.TrimSpace(status)) {
	case "limit_reached", "rate_limited":
		return true
	default:
		return false
	}
}

func effectiveQuotaLane(auth *orchestrator.AuthRetrieveResponse) string {
	preference := ""
	reported := ""
	if auth != nil && auth.Host != nil {
		preference = auth.Host.LanePreference
	}
	if auth != nil && auth.ChatGPT != nil {
		reported = auth.ChatGPT.ActiveLane
	}
	return codex.EffectiveLane(preference, reported)
}

func providerQuotaBlocked(q *orchestrator.ChatGPTQuota) bool {
	if q == nil {
		return false
	}
	return boolTrue(q.RateLimitReached) || boolFalse(q.RateAllowed)
}

func boolTrue(value *bool) bool  { return value != nil && *value }
func boolFalse(value *bool) bool { return value != nil && !*value }

func activeQuotaProjectionTone(rows []ui.QuotaRow, activeLane string) ui.Tone {
	tone := ui.Tone("")
	for _, row := range rows {
		if row.Lane != activeLane {
			continue
		}
		switch row.ProjectionTone {
		case ui.ToneFail:
			return ui.ToneFail
		case ui.ToneWarn:
			tone = ui.ToneWarn
		}
	}
	return tone
}

func quotaWindowLabel(fallback string, limitSeconds *int64) string {
	label := strings.TrimSpace(fallback)
	if limitSeconds != nil && *limitSeconds > 0 {
		seconds := *limitSeconds
		switch {
		case seconds == int64(7*24*time.Hour/time.Second):
			label = "weekly"
		case seconds%int64(24*time.Hour/time.Second) == 0:
			label = fmt.Sprintf("%dd", seconds/int64(24*time.Hour/time.Second))
		case seconds%int64(time.Hour/time.Second) == 0:
			label = fmt.Sprintf("%dh", seconds/int64(time.Hour/time.Second))
		case seconds%int64(time.Minute/time.Second) == 0:
			label = fmt.Sprintf("%dm", seconds/int64(time.Minute/time.Second))
		default:
			label = ui.DurationShort(time.Duration(seconds) * time.Second)
		}
	}
	return label
}

func quotaResetDetail(resetAfter time.Duration) string {
	if resetAfter <= 0 {
		return "; reset unknown"
	}
	return "; resets in " + ui.ResetInText(resetAfter)
}

func quotaTelemetryWarning(q *orchestrator.ChatGPTQuota, now time.Time) string {
	if q == nil {
		return ""
	}
	switch strings.ToLower(strings.TrimSpace(q.Status)) {
	case "error", "unavailable":
		return "ChatGPT quota telemetry unavailable"
	}
	if strings.TrimSpace(q.FetchedAt) == "" {
		// Legacy Codex payloads omitted fetched_at. Preserve their existing
		// quota-gate behavior; absence alone does not disable a launch gate.
		return ""
	}
	fetchedAt, err := time.Parse(time.RFC3339, q.FetchedAt)
	if err != nil || fetchedAt.After(now.Add(time.Minute)) {
		return "ChatGPT quota telemetry timestamp is invalid"
	}
	if now.Sub(fetchedAt) > 30*time.Minute {
		return "ChatGPT quota telemetry is stale"
	}
	return ""
}

func quotaProjectionNoteAt(used int, limSec, resetSec, remainingSec int64) string {
	if used <= 0 || !ui.ProjectionReady(limSec, resetSec) {
		return ""
	}
	projected := ui.ProjectUsage(used, limSec, resetSec)
	if projected <= used {
		return ""
	}
	eta := ui.ProjectETA(used, limSec, resetSec)
	observationAge := time.Duration(max(0, resetSec-remainingSec)) * time.Second
	if eta > observationAge {
		return fmt.Sprintf("~%d%% at reset; 100%% in %s", projected, ui.DurationShort(eta-observationAge))
	}
	return fmt.Sprintf("~%d%% at reset", projected)
}

// SuspensionResult renders the fleet engine master switch for the status and
// boot screens: the server's live fleet-scope refusal, or — when the server
// gave no answer — the signed config's suspension. A positive server answer
// means the engine was switched back on, so a stale signed config is ignored.
func SuspensionResult(cfg *config.Config, auth *orchestrator.AuthRetrieveResponse) string {
	status := ""
	if auth != nil {
		status = strings.ToLower(strings.TrimSpace(auth.Status))
	}
	switch {
	case status == orchestrator.AuthStatusSuspended:
	case cfg.EngineSuspended(config.EngineCodex) && (status == "" || status == "offline" || status == "error"):
	default:
		return ""
	}
	return "suspended (fleet): " + config.FleetDisabledMessage(config.EngineCodex)
}
