package lifecycle

import (
	"context"
	"fmt"
	"log/slog"
	"os"
	"time"

	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/accountpool"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/claude"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/communicator"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/persona/claude/orchestrator"
)

// localDeadTokenClear reports whether the native credential file at path
// (empty: the default) is Claude Code's dead-token clear.
func localDeadTokenClear(path string) bool {
	if path == "" {
		path, _ = claude.AuthPath()
	}
	if path == "" {
		return false
	}
	raw, err := os.ReadFile(path)
	return err == nil && claude.IsDeadTokenClear(raw)
}

// pendingAuthBlocks is communicator.PendingAuth for Claude, except over a
// dead-token clear. That file is never offered as a candidate, so a marker
// naming it records no upload of unknown outcome; honouring it would hold
// back the heal, the rejected-canonical report, the post-run report and a
// switch away from the dead account for good (2026-11-29). The marker itself
// is left to the worker, which drops it on its next pass. The same holds for
// a marker naming a generation the server already had (see
// pendingMarkerServerKnown).
func pendingAuthBlocks(base, path string) bool {
	return communicator.PendingAuth(base, "claude", path) && !localDeadTokenClear(path) && !pendingMarkerServerKnown(context.Background(), path)
}

// rejectedCanonicalRetryAt is when the communicator should run the next auth
// pass so the report of a young clear goes out as soon as it is due, with a
// second of slack: a pass that lands early sends nothing and would otherwise
// fall back to the full backoff step. Zero: nothing to wait for.
func rejectedCanonicalRetryAt(ctx context.Context) int64 {
	due, ok, err := claude.RejectedCanonicalDueAt(ctx, time.Now())
	if err != nil || !ok {
		return 0
	}
	return due.Add(time.Second).UnixMilli()
}

// deadClearNotice is the model-facing text when the installed login of the
// bound account was refused by the provider and nothing replaced it.
func deadClearNotice(id int64, label string) string {
	who := "the account this host is bound to"
	if id > 0 {
		who = accountpool.AccountName(id, label)
	}
	return fmt.Sprintf("Claude Code could not refresh the login of %s and cleared it, so requests in this session fail with an expired login. The orchestrator has been told. If the session is not moved to another account by itself, tell the user to sign in again as %s: run /login in this session (or `clx auth login`).", who, who)
}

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
