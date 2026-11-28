package lifecycle

import (
	"context"
	"log/slog"
	"time"

	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/claude"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/persona/claude/orchestrator"
)

// pendingRejectedCanonical is the report the next /auth retrieve or bootstrap
// carries, or nil. A local read failure never blocks the exchange it rides on.
func pendingRejectedCanonical(ctx context.Context, logger *slog.Logger) *orchestrator.RejectedCanonicalReport {
	pending, err := claude.PendingRejectedCanonical(ctx, time.Now())
	if err != nil {
		if logger != nil {
			logger.Debug("Claude rejected-canonical state unavailable", "err", err)
		}
		return nil
	}
	if pending == nil {
		return nil
	}
	return &orchestrator.RejectedCanonicalReport{
		Digest: pending.Digest, LastRefresh: pending.LastRefresh, AccountUUID: pending.AccountUUID, Reason: pending.Reason,
	}
}

// settleRejectedCanonical records a server answer to a report so the same
// generation is not reported again. Retries until then are safe: the server
// fails an exact verified head at most once.
func settleRejectedCanonical(ctx context.Context, logger *slog.Logger, report *orchestrator.RejectedCanonicalReport, resp *orchestrator.AuthRetrieveResponse) {
	if report == nil || !resp.RejectedCanonicalAnswered() {
		return
	}
	if err := claude.MarkRejectedCanonicalReported(ctx, report.Digest, time.Now()); err != nil && logger != nil {
		logger.Warn("record Claude rejected-canonical report failed", "err", err)
	}
	if resp.RejectedCanonicalResult == "applied" && logger != nil {
		logger.Warn("Claude Code could not refresh the installed login; the orchestrator marked it as needing a new login", "account", resp.AccountID)
	}
}

// reportRejectedCanonical sends a pending report on its own retrieve, for the
// points that make no other server call (after the Claude child exits).
func reportRejectedCanonical(ctx context.Context, client *orchestrator.Client, logger *slog.Logger) (string, error) {
	report := pendingRejectedCanonical(ctx, logger)
	if report == nil {
		return "", nil
	}
	resp, err := client.AuthRetrieveReporting(ctx, "", report)
	if err != nil {
		return "", err
	}
	settleRejectedCanonical(ctx, logger, report, resp)
	return resp.RejectedCanonicalResult, nil
}
