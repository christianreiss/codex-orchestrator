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
	// An unknown or outdated version is information: the managed update
	// installs the target on its own (operator rule, terminalui/needs.go).
	claudeTone := ui.ToneOK
	if unknownVersion(claudeVer) {
		claudeTone = ui.ToneDim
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
		wrapperTone = ui.ToneDim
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
	var quotaWarning, quotaHot, quotaNote string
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
				claudeTone = ui.ToneDim
				claudeTarget = target
			}
			if auth.Versions.WrapperVersion != nil && wrapperVer != "" && wrapperVer != *auth.Versions.WrapperVersion {
				wrapperTone = ui.ToneDim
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
		quotaRows, quotaWarning, quotaHot = buildQuotaFor(auth, now, headroom)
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

	// Only a blocked launch sets the tone here. Everything that repairs itself
	// (an open access window, near quota and forecasts, a resource sync that
	// retries, an update) is information; what needs the operator comes from
	// the checks and the items below (terminalui/needs.go). Bypassed
	// permissions are an item of their own.
	if in.AuthErr != nil {
		result = fmt.Sprintf("Sync failed: %s.", operatorerror.Summary(in.AuthErr, "clx"))
		resultTone = ui.ToneFail
	} else if insecure && in.AuthSynced {
		result = "Synced on a host that needs approval; auth refreshed."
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
		} else if terminalui.NeedsSignIn(auth.Status, auth.VerificationState) && in.AuthErr == nil {
			needs = append(needs, terminalui.SignInNeed("clx"))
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
		QuotaHot:          quotaHot,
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
