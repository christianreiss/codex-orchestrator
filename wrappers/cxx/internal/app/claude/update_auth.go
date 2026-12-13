package claudeapp

import (
	"context"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"time"

	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/claude"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/persona/claude/ui"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/persona/claude/update"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/selfupdate"
	coreupdate "github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/update"

	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/config"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/layout"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/persona/claude/lifecycle"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/persona/claude/orchestrator"
)

// ProtectUpdateAuth preserves an unsent native login before host maintenance.
func ProtectUpdateAuth(ctx context.Context, cfg *config.Config, logger *slog.Logger) error {
	return protectUpdateAuth(ctx, cfg, logger)
}

func protectUpdateAuth(ctx context.Context, cfg *config.Config, logger *slog.Logger) error {
	opts := orchestrator.Options{BaseURL: cfg.Orchestrator.BaseURL, APIKey: cfg.Orchestrator.APIKey, AllowInsecure: cfg.Orchestrator.AllowInsecure, Logger: logger}
	if cfg.Orchestrator.CABundlePath != nil {
		opts.CABundlePath = *cfg.Orchestrator.CABundlePath
	}
	client, err := orchestrator.New(opts)
	if err != nil {
		return err
	}
	ctx, cancel := context.WithTimeout(ctx, 15*time.Second)
	defer cancel()
	return lifecycle.UploadPendingAuthBeforeUpdate(ctx, client, logger)
}

// Wrapper maintenance never acquires new native credentials. Its failure path
// must not create a purge request or delete the pre-existing pending login.
func cmdWrapperUpdate(ctx context.Context, cfg *config.Config, f flags, logger *slog.Logger, stdout, stderr io.Writer) (code int) {
	leaseCtx, leaseCancel := context.WithTimeout(ctx, 5*time.Second)
	commandSession, err := claude.StartAuthSessionContext(leaseCtx, false)
	leaseCancel()
	if err != nil {
		ui.Say(stderr, "clx", ui.ToneFail, "update", "start maintenance session: "+fmt.Sprint(err))
		return 1
	}
	defer func() {
		if err := commandSession.Close(); err != nil {
			ui.Say(stderr, "clx", ui.ToneFail, "update", "close maintenance session: "+fmt.Sprint(err))
			code = 1
		}
	}()
	theme := ""
	if cfg.EngineOptions.AdminThemeHint != nil {
		theme = *cfg.EngineOptions.AdminThemeHint
	}
	errCaps := commandCaps(ui.DetectCapsFor(stderr, theme), f.minimal)
	if err := protectUpdateAuth(ctx, cfg, logger); err != nil {
		fmt.Fprintln(stderr, ui.UpdateFailure(errCaps, "clx", "wrapper", Version, err))
		return 1
	}
	target, err := resolveWrapperTarget(ctx, cfg, nil)
	if err != nil {
		fmt.Fprintln(stderr, ui.UpdateFailure(errCaps, "clx", "wrapper", Version, err))
		return 1
	}
	cfg = target.signed
	offer := selfupdate.Offer{Version: cfg.Wrapper.Version, SHA256: cfg.Wrapper.BinarySHA256}
	if selfupdate.Judge(cfg, offer, Version) == selfupdate.Current {
		if target.live {
			ui.Say(stderr, "clx", ui.ToneOK, "wrapper", Version+" up to date")
		} else {
			ui.Say(stderr, "clx", ui.ToneWarn, "wrapper", Version+" installed (signed configuration, live target unconfirmed)")
		}
		if err := commandSession.Close(); err != nil {
			ui.Say(stderr, "clx", ui.ToneFail, "update", "close maintenance session: "+err.Error())
			return 1
		}
		return cmdSync(ctx, cfg, f, logger, stderr)
	}
	fmt.Fprintln(stderr, ui.UpdateProgress(errCaps, "clx", "wrapper", Version, offer.Version))
	secure := cfg.Host.Secure
	if target.hostSecure != nil {
		secure = *target.hostSecure
	}
	exe, err := coreupdate.Transaction{
		// selfupdate.Install resolves the offer against the signed
		// configuration before it stages anything.
		Resolve: coreupdate.Resolved(cfg),
		// Protected before resolving the target, above.
		Protected: true,
		Protect:   func(ctx context.Context) error { return protectUpdateAuth(ctx, cfg, logger) },
		Install: func(ctx context.Context, signed *config.Config) (string, error) {
			return selfupdate.Install(ctx, signed, offer, Version, logger)
		},
		Reexec: func(exe string) error {
			if err := commandSession.SetPurgeOnLastExit(!secure); err != nil {
				ui.Say(stderr, "clx", ui.ToneFail, "update", "persist restart auth cleanup: "+fmt.Sprint(err))
				return errRestartReported
			}
			// A new binary alone leaves the host stale: CLAUDE.md, settings,
			// MCP servers, collections and skills only ever converge inside a
			// lifecycle. Re-exec into the freshly installed wrapper and sync
			// there, so managed content is written by the new code rather
			// than the one being replaced. syscall.Exec never returns on
			// success, so announce the restart first.
			outCaps := commandCaps(ui.DetectCapsFor(stdout, theme), f.minimal)
			fmt.Fprintln(stdout, ui.UpdateComplete(outCaps, "clx", "wrapper", offer.Version, true))
			// Settle this successful maintenance lease before syscall.Exec;
			// failure paths close without purging pending native credentials.
			if err := commandSession.FinalizeForReexec(); err != nil {
				ui.Say(stderr, "clx", ui.ToneFail, "update", "finalize auth session before restart: "+fmt.Sprint(err))
				return errRestartReported
			}
			return update.ReExecAfterUpdateAs(exe, layout.EngineClaude, postUpdateSyncArgv(f))
		},
	}.Run(ctx)
	if continuation, ok := errors.AsType[*coreupdate.ReexecError](err); ok {
		if !errors.Is(continuation.Err, errRestartReported) {
			fmt.Fprintln(stderr, ui.UpdateFailure(errCaps, "clx", "wrapper", offer.Version, continuation.Err))
			ui.Say(stderr, "clx", ui.ToneWarn, "update", "the new wrapper is installed but managed content was not synced; run `clx sync`")
		}
		return 1
	}
	if err != nil {
		fmt.Fprintln(stderr, ui.UpdateFailure(errCaps, "clx", "wrapper", offer.Version, err))
		if exe != "" { // installed; protecting the credentials afterwards failed
			ui.Say(stderr, "clx", ui.ToneWarn, "update", "new wrapper installed; restart deferred until pending credentials can be synchronized")
		}
		return 1
	}
	return 0
}

// errRestartReported is a failed step before the re-exec that already told
// the operator what happened.
var errRestartReported = errors.New("restart step failed")
