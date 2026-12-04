package summary

import (
	"fmt"
	"strings"
	"time"

	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/persona/claude/orchestrator"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/persona/claude/ui"
)

// Claude quotas are observations from Claude Code's statusline, never a
// provider probe. Keep the existing advisory launch policy: a report does not
// become a new local refusal simply because ChatGPT hard-fail is configured.
func buildQuota(auth *orchestrator.AuthRetrieveResponse, now time.Time) ([]ui.QuotaRow, string) {
	return buildQuotaFor(auth, now, false)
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
// account of the pool can take work) keeps a high reading or forecast from
// raising attention: the pool policy, not the operator, handles it. Telemetry
// problems (stale, invalid, reset passed) still warn.
func buildQuotaFor(auth *orchestrator.AuthRetrieveResponse, now time.Time, poolHeadroom bool) ([]ui.QuotaRow, string) {
	if auth != nil && auth.QuotaUnlimited {
		return nil, ""
	}
	if auth == nil || auth.ClaudeUsage == nil {
		return nil, ""
	}
	q := auth.ClaudeUsage
	fetchedAt, freshnessWarning := quotaReportTime(q, now)
	limit, warnAt := quotaLimits(auth)
	var rows []ui.QuotaRow
	warning := freshnessWarning
	addWindow := func(label string, used *int, resetAtText string, window time.Duration) {
		if used == nil {
			return
		}
		if *used < 0 || *used > 100 {
			if warning == "" {
				warning = "Claude quota report contains an invalid percentage; run clx to report current usage."
			}
			return
		}
		row := ui.QuotaRow{Label: label, Used: *used, WindowDuration: window, WarnAtPct: warnAt, BlockAtPct: limit}
		current := freshnessWarning == ""
		resetAt, resetErr := time.Parse(time.RFC3339, strings.TrimSpace(resetAtText))
		switch {
		case resetErr != nil:
			row.ResetUnknown = true
		case !resetAt.After(now):
			current = false
			row.Note = "reset passed; awaiting host report"
			if warning == "" {
				warning = "Claude quota reset has passed; waiting for a new host report."
			}
		case resetAt.Sub(now) > window+time.Minute || (current && resetAt.Sub(fetchedAt) > window+time.Minute):
			current = false
			row.Note = "reset outside reported window"
			if warning == "" {
				warning = "Claude quota reset time is inconsistent; waiting for a new host report."
			}
		default:
			row.ResetAfter = resetAt.Sub(now)
		}
		if !current {
			row.Stale = true
			if row.Note == "" {
				row.Note = "last reported usage"
			}
		}
		if current && resetErr == nil && row.ResetAfter > 0 {
			// A cached percentage belongs to fetchedAt, not the current clock.
			// Extrapolating it as though just measured invents a slower burn rate.
			observedRemaining := int64(resetAt.Sub(fetchedAt) / time.Second)
			windowSeconds := int64(window / time.Second)
			if *used > 0 && ui.ProjectionReady(windowSeconds, observedRemaining) {
				projected := ui.ProjectUsage(*used, windowSeconds, observedRemaining)
				if projected > *used {
					row.Projection = fmt.Sprintf("~%d%% at reset", projected)
					row.Projected = projected
					row.ProjectionTone = ui.ToneDim
					if projected >= limit && !poolHeadroom {
						row.ProjectionTone = ui.ToneWarn
					}
				}
			}
		}
		rows = append(rows, row)
		if current && *used >= warnAt && warning == "" && !poolHeadroom {
			resetDetail := "; reset unknown"
			if row.ResetAfter > 0 {
				resetDetail = "; resets in " + ui.ResetInText(row.ResetAfter)
			}
			warning = fmt.Sprintf("Claude %s quota high (%d%% reported%s); advisory only.", label, *used, resetDetail)
		}
	}
	addWindow("5h", q.FiveHourUsed, q.FiveHourResetsAt, 5*time.Hour)
	addWindow("weekly", q.SevenDayUsed, q.SevenDayResetsAt, 7*24*time.Hour)
	return rows, warning
}

func quotaReportTime(q *orchestrator.ClaudeUsageSnapshot, now time.Time) (time.Time, string) {
	switch strings.ToLower(strings.TrimSpace(q.Status)) {
	case "error", "unavailable":
		return time.Time{}, "Claude quota telemetry unavailable; run clx to report current usage."
	}
	if strings.TrimSpace(q.FetchedAt) == "" {
		return time.Time{}, "Claude quota report time is unknown; showing last reported usage."
	}
	fetchedAt, err := time.Parse(time.RFC3339, strings.TrimSpace(q.FetchedAt))
	if err != nil || fetchedAt.After(now.Add(time.Minute)) {
		return time.Time{}, "Claude quota report timestamp is invalid; showing last reported usage."
	}
	if now.Sub(fetchedAt) > 30*time.Minute {
		return fetchedAt, "Claude quota telemetry is stale; showing last reported usage."
	}
	if fetchedAt.After(now) {
		fetchedAt = now
	}
	return fetchedAt, ""
}

// poolQuotaAdvice applies the server's account-pool recommendation to the
// launch card. Any recommendation other than pause means another account has
// room, so a local "pause" suggestion is replaced by the pool message (or a
// generic keep-working line when the server sent none); a switch message is
// shown even without a local warning. pause, an absent pool or a
// recommendation without an action keeps the single-account wording.
func poolQuotaAdvice(auth *orchestrator.AuthRetrieveResponse, notice string) string {
	if auth == nil || auth.QuotaPool == nil || auth.QuotaPool.Recommendation == nil {
		return notice
	}
	r := auth.QuotaPool.Recommendation
	action := strings.ToLower(strings.TrimSpace(r.Action))
	if action == "" || action == "pause" {
		return notice
	}
	message := strings.TrimSpace(r.Message)
	pool := "Account pool: " + message
	if message == "" {
		pool = "Account pool has capacity; keep working."
	}
	if strings.Contains(notice, "pause") {
		return pool
	}
	if action == "switch" && message != "" {
		if notice == "" {
			return pool
		}
		return notice + "; " + pool
	}
	return notice
}
