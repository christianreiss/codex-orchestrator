package launchphase

import (
	"context"
	"errors"
	"log/slog"

	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/consolelink"
)

// HeadlessApprovalRefusal is the reason a headless launch on an insecure host
// waiting for operator approval is refused with instead of polling. It names
// the console page of this host.
func HeadlessApprovalRefusal() string {
	return "Insecure host approval is required; open " + consolelink.Place() + ", enable this host window, then retry."
}

// ApprovalPoll is the insecure-host approval phase: a headless launch is
// refused with HeadlessApprovalRefusal() (refusal), an interactive one blocks in
// poll until the status flips or the operator aborts. resolved tells the
// persona to re-bundle and decide again. A failed poll is logged and left
// unresolved; a cancelled one is not logged.
func ApprovalPoll(ctx context.Context, headless bool, logger *slog.Logger, poll func(context.Context) (bool, error)) (resolved bool, refusal string) {
	if headless {
		return false, HeadlessApprovalRefusal()
	}
	logger.Warn("auth status insecure; opening approval-pending box")
	resolved, err := poll(ctx)
	if err != nil && !errors.Is(err, context.Canceled) {
		logger.Warn("approval poll failed", "err", err)
	}
	return resolved, ""
}
