package lifecycle

import (
	"context"
	"errors"
	"fmt"
	"os"
	"time"

	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/accountpool"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/persona/claude/orchestrator"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/persona/claude/ui"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/updateprogress"
)

// A Mythos launch that joined a scope bound to an account without CVP
// verification waits before its native CLI starts: the server asked the
// scope's supervisors to move, and the first request of the new session must
// already run on an account that serves its model (cxx 1.1.10).
var (
	modelLaunchPollEvery = 2 * time.Second
	modelLaunchWithin    = 120 * time.Second
)

// awaitLaunchModelAccess says that the launch waits and polls the lease's
// heartbeat until the scope's binding serves the launch model and the
// credentials file holds it. On timeout the launch fails; the caller's
// deferred stop releases the lease. It never starts the CLI on the account
// it is waiting to leave.
func awaitLaunchModelAccess(ctx context.Context, client *orchestrator.Client) error {
	ui.Say(updateprogress.Output(ctx, os.Stderr), "clx", ui.ToneWarn, ui.TopicAuth, "moving this scope to a Mythos-capable (CVP) account before launch…")
	err := client.Pool.AwaitModelAccess(ctx, client, modelLaunchPollEvery, modelLaunchWithin)
	if errors.Is(err, accountpool.ErrModelAccessTimeout) {
		return fmt.Errorf("launch aborted: this scope did not move to a Mythos-capable (CVP-verified) Claude account within %s", modelLaunchWithin.Round(time.Second))
	}
	return err
}
