// Package summary builds the ScreenInput for the clx boot/status screen.
package summary

import (
	"context"
	"fmt"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/quotaemulation"
	"strings"
	"time"

	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/claude"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/config"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/operatorerror"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/persona/claude/orchestrator"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/persona/claude/ui"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/poolview"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/terminalui"
)

type Inputs struct {
	SkipLoginExpiry bool   // content-only sync must not inspect credentials
	LoginAccount    string // sign-in hint naming the bound account, appended to a login warning
	AuthPath        string // selected native credential file after synchronization
	Config          *config.Config
	WrapperVersion  string
	Auth            *orchestrator.AuthRetrieveResponse
	AuthErr         error
	Concurrent      bool
	ConcurrentNote  string // override text for the "concurrent" boot-screen row
	SkillsSync      ResourceSync
	ConfigSync      ResourceSync
	AuthSynced      bool
	LaunchArgs      []string // actual native argv, after wrapper flag parsing
	// StatusOnly suppresses resource-sync markers because `clx status` probes
	// /auth only and must not present unprobed skills/config as healthy.
	StatusOnly bool
	// SkipVersionProbe avoids spawning the native CLI for an unrendered screen.
	// Quota and auth decisions are still derived from the supplied response.
	SkipVersionProbe bool
	// BypassPermissions mirrors --dangerously-skip-permissions for this run;
	// lights the boot-screen warning badge only, never persisted.
	BypassPermissions bool
	// Sessions is nil when the server omitted its historical activity block.
	Sessions *SessionCounts
	// Pool is the account pool from GET /auth/accounts (`clx status`); nil
	// falls back to the auth answer's quota_pool.
	Pool *poolview.State
}

// ResourceSync is the per-run outcome for one boot-screen resource marker.
// Err is advisory: resource sync remains best-effort and never blocks launch.
type ResourceSync struct {
	Checked bool
	Updated bool
	Err     error
}

type SessionCounts struct {
	LocalNow int64
	FleetNow int64
	Today    int64
	Month    int64
}

func Build(ctx context.Context, in Inputs) ui.ScreenInput {
	cfg := in.Config
	auth := in.Auth

	claudeVer := "unknown"
	if !in.SkipVersionProbe {
		claudeVer = claude.Version(ctx)
	}
	claudeTone := ui.ToneOK
	if unknownVersion(claudeVer) {
		claudeTone = ui.ToneWarn
	}
	claudeTarget := ""

	wrapperVer := ""
	if in.WrapperVersion != "" {
		wrapperVer = in.WrapperVersion
	} else if cfg != nil {
		wrapperVer = cfg.Wrapper.Version
	}
	wrapperTone := ui.ToneOK
	if unknownVersion(wrapperVer) {
		wrapperTone = ui.ToneWarn
	}
	wrapperTarget := ""

	insecure := false
	if cfg != nil {
		insecure = !cfg.Host.Secure
	}
	fqdn := ""
	model := ""
	effort := ""
	if cfg != nil {
		fqdn = cfg.Host.FQDN
		if cfg.EngineOptions.ClaudeModelOverride != nil {
			model = strings.TrimSpace(*cfg.EngineOptions.ClaudeModelOverride)
		}
	}
	// BuildEnv preserves an inherited ANTHROPIC_MODEL unless the signed config
	// supplies an override. Reflect that runtime precedence before considering
	// server/settings fallbacks so the card names the model Claude will run.
	if model == "" {
		model = inheritedClaudeModel()
	}

	var apiCalls int64
	var dots []ui.HealthDot
	var quotaRows []ui.QuotaRow
	var quotaAccounts []terminalui.QuotaAccount
	var quotaWarning, quotaNote string
	var quotaPace terminalui.PaceNote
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
			apiCalls = auth.Host.APICalls
			if model == "" {
				model = strings.TrimSpace(auth.Host.ClaudeModelOverride)
			}
			if strings.TrimSpace(auth.Host.ReasoningEffort) != "" {
				effort = strings.TrimSpace(auth.Host.ReasoningEffort)
			}
		}
		if auth.APICalls > 0 {
			apiCalls = auth.APICalls
		}
		if auth.Versions != nil {
			if target := clientTarget(auth.Versions); shouldShowClientTarget(claudeVer, target, auth.Versions.ClientVersionEnforceExact) {
				claudeTone = ui.ToneWarn
				claudeTarget = target
			}
			if auth.Versions.WrapperVersion != nil && wrapperVer != "" && wrapperVer != *auth.Versions.WrapperVersion {
				wrapperTone = ui.ToneWarn
				wrapperTarget = *auth.Versions.WrapperVersion
			}
		}
		dots = buildDots(auth, in)
		now := time.Now()
		pool := in.Pool
		if pool == nil && !auth.QuotaUnlimited {
			pool = poolview.FromQuotaPool(auth.QuotaPool, auth.AccountID, auth.AccountSwitch, nil)
		}
		if pool != nil {
			pool.MidTurn = true // Claude writes a live switch mid-turn
		}
		limit, warnAt := quotaLimits(auth)
		headroom := pool.HasHeadroom(limit)
		quotaRows, quotaWarning = buildQuotaFor(auth, now, headroom)
		if pool.Multi() {
			quotaAccounts = pool.Rows(warnAt, limit, now)
			quotaNote = pool.Note(limit)
			if banked := pool.BankedLine(now); banked != "" {
				quotaNote = strings.TrimSpace(quotaNote + " " + banked)
			}
			quotaPace = pool.PaceNote()
			// A freshly bound account has no report until its first turn; in a
			// pool with room that is expected, not a telemetry fault. A stale
			// or partial report keeps its warning.
			if u := auth.ClaudeUsage; headroom && u != nil && strings.EqualFold(strings.TrimSpace(u.Status), "unavailable") &&
				strings.TrimSpace(u.FetchedAt) == "" && u.FiveHourUsed == nil && u.SevenDayUsed == nil {
				quotaWarning = ""
				quotaNote = "No usage reported yet for the bound account. " + quotaNote
			}
		}
		extraRows, emulationNotice := quotaemulation.Display(auth.QuotaSnapshot, now)
		if headroom && pool.LiveSwitch && strings.Contains(emulationNotice, "pause") {
			// The live switch moves this session within seconds; the pool
			// note says so, and a local pause suggestion would contradict it.
			emulationNotice = ""
		} else {
			emulationNotice = poolQuotaAdvice(auth, emulationNotice)
		}
		quotaRows = append(quotaRows, extraRows...)
		if emulationNotice != "" {
			if quotaWarning != "" {
				quotaWarning += "; "
			}
			quotaWarning += emulationNotice
		}
	} else {
		dots = []ui.HealthDot{
			{Name: "api", Tone: ui.ToneFail},
			{Name: "auth", Tone: ui.ToneFail},
		}
		result = "API unreachable; run `clx doctor`."
		resultTone = ui.ToneFail
	}
	launchModel, launchEffort := claude.LaunchPreferences(in.LaunchArgs)
	if strings.TrimSpace(model) == "" || strings.TrimSpace(effort) == "" {
		selectedModel := model
		if launchModel != "" {
			selectedModel = launchModel
		}
		localModel, localEffort := localClaudePreferences(selectedModel)
		if strings.TrimSpace(model) == "" {
			model = localModel
		}
		if strings.TrimSpace(effort) == "" {
			effort = localEffort
		}
	}
	if launchModel != "" || launchEffort != "" {
		if launchModel != "" {
			model = launchModel
		}
		if launchEffort != "" {
			effort = launchEffort
		}
	}
	if envEffort, present := inheritedClaudeEffort(); present {
		effort = envEffort
	}

	if in.AuthErr != nil {
		result = fmt.Sprintf("Sync failed: %s.", operatorerror.Summary(in.AuthErr, "clx"))
		resultTone = ui.ToneFail
	} else if insecure {
		if in.AuthSynced {
			result = "Synced on insecure host; auth refreshed."
		} else {
			result = "Ready on insecure host."
		}
		resultTone = ui.ToneWarn
	}
	if resourceSyncWarning(in) && resultTone == ui.ToneOK {
		result = "Attention — resource sync incomplete; launch continuing."
		resultTone = ui.ToneWarn
	}
	if quotaWarning != "" && resultTone == ui.ToneOK {
		result = "Claude quota report needs attention; launch remains available."
		resultTone = ui.ToneWarn
	}
	for _, row := range quotaRows {
		if row.ProjectionTone == ui.ToneWarn && resultTone == ui.ToneOK {
			result = "Claude quota forecast crosses the configured limit; advisory only."
			resultTone = ui.ToneWarn
		}
	}
	worst := worstTone(dots, claudeTone, wrapperTone)
	switch worst {
	case ui.ToneFail:
		if resultTone != ui.ToneFail {
			result = "Attention required; run `clx doctor`."
			resultTone = ui.ToneFail
		}
	case ui.ToneWarn:
		if resultTone == ui.ToneOK {
			result = "Ready with warnings; run `clx doctor` for details."
			resultTone = ui.ToneWarn
		}
	}
	if in.BypassPermissions && resultTone != ui.ToneFail {
		if resultTone == ui.ToneOK {
			result = "Ready with permission prompts bypassed for this run."
		} else {
			result += " Permission prompts bypassed for this run."
		}
		resultTone = ui.ToneWarn
	}

	// The fleet master switch outranks every other verdict: nothing else on
	// this screen matters while the administrator has the engine switched off.
	if label := SuspensionResult(cfg, auth); label != "" {
		result, resultTone = label, ui.ToneFail
	}

	theme := ""
	if cfg != nil && cfg.EngineOptions.AdminThemeHint != nil {
		theme = *cfg.EngineOptions.AdminThemeHint
	}

	authPath := in.AuthPath
	if authPath == "" {
		authPath, _ = claude.AuthPath()
	}
	loginWarning := ""
	if !in.SkipLoginExpiry {
		loginWarning = claude.LoginExpiryWarning(authPath, time.Now(), in.LoginAccount)
	}
	var needs []terminalui.NeedItem
	if auth != nil {
		if item, ok := terminalui.AccessNeedForStatus(auth.Status, fqdn); ok {
			needs = append(needs, item)
		}
	}
	return ui.ScreenInput{
		NeedsYou:          needs,
		LoginWarning:      loginWarning,
		WrapperVersion:    wrapperVer,
		WrapperTone:       wrapperTone,
		WrapperTarget:     wrapperTarget,
		ClaudeVersion:     claudeVer,
		ClaudeTone:        claudeTone,
		ClaudeTarget:      claudeTarget,
		HostFQDN:          fqdn,
		Insecure:          insecure,
		Model:             model,
		Effort:            effort,
		APICalls:          apiCalls,
		Concurrent:        in.Concurrent,
		ConcurrentNote:    in.ConcurrentNote,
		Dots:              dots,
		QuotaRows:         quotaRows,
		QuotaAccounts:     quotaAccounts,
		QuotaNote:         quotaNote,
		QuotaPace:         quotaPace,
		QuotaWarn:         quotaWarning,
		SessionRows:       sessionRows(in.Sessions),
		ResultLabel:       result,
		ResultTone:        resultTone,
		Theme:             theme,
		BypassPermissions: in.BypassPermissions,
	}
}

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
	return claude.SemverGT(target, current)
}

func unknownVersion(version string) bool {
	version = strings.TrimSpace(version)
	return version == "" || strings.EqualFold(version, "unknown")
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
		if in.AuthSynced {
			authTone = ui.ToneOK
		} else {
			authTone = ui.ToneWarn
		}
	case "missing", "upload_required":
		authTone = ui.ToneWarn
	case "disabled", "suspended", "invalid", "insecure-denied", "insecure_denied":
		authTone = ui.ToneFail
	case "insecure", "insecure_pending":
		authTone = ui.ToneWarn
	default:
		authTone = ui.ToneFail
	}
	// A live-verification failure overrides the digest-derived tone: the token
	// the host would launch with does not authenticate, so the dot must read red
	// even when the digest status alone looked green.
	switch strings.ToLower(strings.TrimSpace(auth.VerificationState)) {
	case "failed":
		authTone = ui.ToneFail
	case "unknown", "pending", "stale":
		if authTone == ui.ToneOK {
			authTone = ui.ToneWarn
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
			ui.HealthDot{Name: "skills", Tone: resourceTone(in.SkillsSync), Updated: resourceUpdated(in.SkillsSync)},
			ui.HealthDot{Name: "config", Tone: resourceTone(in.ConfigSync), Updated: resourceUpdated(in.ConfigSync)},
		)
	}
	// Runner health dot: the server reports the credential-runner state for this
	// host (the background job that refreshes/verifies fleet credentials). Mirror
	// the cdx boot screen so operators get the same signal on Claude hosts.
	if auth.Versions != nil && auth.Versions.RunnerState != nil {
		rt := ui.ToneOK
		switch strings.ToLower(strings.TrimSpace(*auth.Versions.RunnerState)) {
		case "ok", "fresh", "verified":
			rt = ui.ToneOK
		case "stale":
			rt = ui.ToneWarn
		case "fail", "broken", "":
			// Runner failure blocks new canonical stores, not retrieve/launch.
			// Show attention without falsely declaring this run blocked.
			rt = ui.ToneWarn
		default:
			rt = ui.ToneWarn
		}
		dots = append(dots, ui.HealthDot{Name: "runner", Tone: rt})
	}
	return dots
}

func resourceTone(state ResourceSync) ui.Tone {
	if state.Err != nil {
		return ui.ToneWarn
	}
	if !state.Checked {
		return ui.ToneDim
	}
	return ui.ToneOK
}

func resourceUpdated(state ResourceSync) bool {
	return state.Checked && state.Err == nil && state.Updated
}

func resourceSyncWarning(in Inputs) bool {
	return in.SkillsSync.Err != nil || in.ConfigSync.Err != nil
}

func worstTone(dots []ui.HealthDot, extra ...ui.Tone) ui.Tone {
	worst := ui.ToneOK
	visit := func(t ui.Tone) {
		switch t {
		case ui.ToneFail:
			worst = ui.ToneFail
		case ui.ToneWarn:
			if worst != ui.ToneFail {
				worst = ui.ToneWarn
			}
		}
	}
	for _, dot := range dots {
		visit(dot.Tone)
	}
	for _, tone := range extra {
		visit(tone)
	}
	return worst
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
	case cfg.EngineSuspended(config.EngineClaude) && (status == "" || status == "offline" || status == "error"):
	default:
		return ""
	}
	return "suspended (fleet): " + config.FleetDisabledMessage(config.EngineClaude)
}
