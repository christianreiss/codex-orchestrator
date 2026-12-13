package grok

import (
	"context"
	"fmt"
	"io"

	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/app/accessonly"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/config"
	hostcron "github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/cron"
	hostmaintenance "github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/maintenance"
	orchestrator "github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/persona/codex/orchestrator"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/terminalui"
)

// cronCommand mirrors `cdx cron [install|remove|run]`: install and remove
// manage the host-wide schedule; run is the coordinator, or this engine's tick
// when the coordinator spawned it.
func cronCommand(ctx context.Context, cfg *config.Config, client *orchestrator.Client, o options, stdout, stderr io.Writer) int {
	action := "run"
	if len(o.args) > 0 {
		action = o.args[0]
	}
	switch action {
	case "install":
		if err := hostcron.Install(ctx, cfg); err != nil {
			terminalui.Failure(stderr, "cgx", "cron install", err)
			return 1
		}
		terminalui.Say(stdout, "cgx", terminalui.ToneOK, "cron", "installed")
		return 0
	case "remove":
		if err := hostcron.Remove(ctx); err != nil {
			terminalui.Failure(stderr, "cgx", "cron remove", err)
			return 1
		}
		terminalui.Say(stdout, "cgx", terminalui.ToneOK, "cron", "removed")
		return 0
	case "run":
		if !hostcron.IsEngineOnly() {
			if err := hostcron.Run(hostcron.WithConcurrentSync(ctx, o.concurrent), cfg, o.minimal, stdout, stderr); err != nil {
				terminalui.Failure(stderr, "cgx", "cron", err)
				return 1
			}
			return 0
		}
		// The coordinator already skips a suspended engine; this keeps any
		// other caller of the engine-only tick from updating or syncing it.
		if cfg.EngineSuspended(config.EngineGrok) {
			fmt.Fprintln(stdout, "cron: grok suspended fleet-wide; skipping maintenance tick")
			return 0
		}
		if err := maintenance(ctx, cfg, client, false, stdout, stderr, o.concurrent); err != nil {
			terminalui.Failure(stderr, "cgx", "cron", err)
			return 1
		}
		return 0
	default:
		fmt.Fprintln(stderr, "cgx cron: unknown action:", action)
		fmt.Fprintln(stderr, "usage: cgx cron [install|remove|run]")
		return 2
	}
}

// isHelpPassthrough reports a help request for the native CLI (`cgx --help`,
// `cgx help`, `cgx mcp --help`). It must not lease an account, sync, or start
// a private runtime: argv goes straight to the native binary.
func isHelpPassthrough(args []string) bool {
	return accessonly.HelpPassthrough(config.EngineGrok, args)
}

// pollApproval is replaceable in tests; the real box needs a terminal.
var pollApproval = terminalui.PollApprovalFor("cgx")

// retrieveStartupAuth reads Grok's /auth status (accessonly.RetrieveStartupAuth).
func retrieveStartupAuth(ctx context.Context, client *orchestrator.Client, headless, minimal bool, stderr io.Writer) (startupAuth, error) {
	return accessonly.RetrieveStartupAuth(ctx, core, client, headless, minimal, stderr, func(a *startupAuth) string { return a.Status })
}

func isTerminal(w io.Writer) bool { return accessonly.IsTerminal(w) }

var requestMaintenanceNow = hostmaintenance.RequestNow

const apiDisabledReason = accessonly.APIDisabledReason

// launchRefusal maps an orchestrator answer that must refuse a Grok launch to
// the operator-facing text (accessonly.LaunchRefusal).
func launchRefusal(cfg *config.Config, err error) error {
	return accessonly.LaunchRefusal(config.EngineGrok, cfg, err)
}

// reconcileEngineDrift forces maintenance now when the server's engine set
// differs from the baked one (accessonly.ReconcileEngineDrift).
func reconcileEngineDrift(cfg *config.Config, auth startupAuth, client *orchestrator.Client) bool {
	return accessonly.ReconcileEngineDrift(core, cfg, auth.Host, client)
}
