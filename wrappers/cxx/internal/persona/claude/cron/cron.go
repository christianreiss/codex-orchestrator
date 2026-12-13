// Package cron implements the Claude engine tick. Shared host-wide schedule
// ownership lives in internal/cron.
package cron

import (
	"context"
	"errors"
	"fmt"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/agentquiet"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/libcselect"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/operatorerror"
	"log/slog"
	"os"
	"strings"
	"time"

	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/claude"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/config"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/persona/claude/lifecycle"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/persona/claude/orchestrator"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/persona/claude/update"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/selfupdate"
	coreupdate "github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/update"
)

const cronPATHEnv = "PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"

// WrapperVersion is the running wrapper's semantic version, set from main.go
// via ldflags.
var WrapperVersion = "dev"

// ensureClaudeCLI installs or updates the managed Claude CLI. Indirected for tests.
var ensureClaudeCLI = claude.EnsureClaudeBackground

// syncManagedContent converges fleet-managed CLAUDE.md, settings, MCP servers,
// collections and native skills without launching Claude, and without
// exchanging credentials: the one credential concern a tick has — an unsent
// local login — is already covered by protectPendingMaintenanceAuth, which
// uploads through the ungated store path. Indirected for tests.
var syncManagedContent = func(ctx context.Context, cfg *config.Config, minimal bool) error {
	_, err := lifecycle.Run(ctx, lifecycle.Options{
		Config:                 cfg,
		SyncOnly:               true,
		SkipCredentialExchange: true,
		Headless:               true,
		SkipBoot:               true,
		Minimal:                minimal,
		WrapperVersion:         WrapperVersion,
	})
	return err
}

// Result mirrors the cdx side: it lets cmdCron render a one-line summary of
// what a tick actually did. A no-op tick produces WrapperAction/CodexAction
// == "no_update".
type Result struct {
	WrapperVersion string
	WrapperAction  string
	WrapperTarget  string
	CodexVersion   string
	CodexBefore    string
	CodexAction    string
	CodexTarget    string
	SyncAction     string // "" when managed content converged | "failed"
	PrunedVersions int    // superseded engine prefixes reclaimed this tick
	Reported       bool
}

// TickWithOptions is the action taken by `clx cron run`. Presentation state
// (minimal) is carried through unattended self/peer updates and stays portable
// even after a re-exec.
func TickWithOptions(ctx context.Context, cfg *config.Config, minimal bool) (res Result, err error) {
	logger := slog.Default()
	ensureCronPath()
	res = Result{
		WrapperVersion: WrapperVersion,
		WrapperAction:  "no_update",
		CodexAction:    "no_update",
	}
	client, err := orchestrator.New(orchestrator.Options{
		BaseURL:       cfg.Orchestrator.BaseURL,
		APIKey:        cfg.Orchestrator.APIKey,
		CABundlePath:  caBundlePath(cfg),
		AllowInsecure: cfg.Orchestrator.AllowInsecure,
		Logger:        logger,
	})
	if err != nil {
		return res, err
	}

	claudeVer := strings.TrimSpace(claude.Version(ctx))
	res.CodexBefore = claudeVer
	res.CodexVersion = claudeVer

	// Reclaim superseded engine prefixes before anything else in the tick.
	// Deliberately not gated on the update branch below, not on reaching the
	// orchestrator, and not placed after syncManagedContent: on a host with a
	// live session that sync fails every tick, so cleanup behind it would run
	// nowhere. Sweeping against the pointer as it stands now also gives the
	// prefix this tick may supersede a full tick of grace before it is eligible.
	if pruned, err := claude.PruneEngineStore(logger); err != nil {
		logger.Warn("cron: Claude engine sweep failed", "err", err)
	} else {
		res.PrunedVersions = len(pruned)
	}
	check, err := client.CronCheck(ctx, orchestrator.CronCheckRequest{
		Engine:         "claude",
		ClientVersion:  claudeVer,
		WrapperVersion: WrapperVersion,
	})
	if err != nil {
		return res, fmt.Errorf("cron check: %w", err)
	}

	disabled := check.Action == "disable"
	switch check.Action {
	case "no_update", "update", "disable":
	default:
		return res, fmt.Errorf("cron check returned unsupported action %q", check.Action)
	}
	if disabled {
		// The switch controls binary maintenance, not the shared schedule or
		// managed auth/config upkeep. Other enabled engines still need ticks.
		logger.Debug("cron: binary updates disabled by server")
		res.WrapperAction = "disable"
		res.CodexAction = "disable"
	} else if agentquiet.DeferScheduledUpdates(cfg.Orchestrator.CommunicatorUpdateProtocol) {
		// Agents are running: the communicator updater applies binaries once
		// the host is quiet. Managed content and auth upkeep continue below.
		logger.Info("cron: binary updates deferred until no agent runs")
		disabled = true
		check.Wrapper = nil
		check.Action = "no_update"
		res.WrapperAction, res.CodexAction = "deferred", "deferred"
	}

	if !disabled && check.Wrapper != nil && check.Wrapper.Action == "update" {
		if os.Getenv("CLAUDE_WRAPPER_RESTARTED") == "1" {
			return res, fmt.Errorf("cron: wrapper update loop detected for target %s", check.Wrapper.TargetVersion)
		}
		if check.Wrapper.URL == "" || check.Wrapper.SHA256 == "" || check.Wrapper.TargetVersion == "" {
			return res, fmt.Errorf("cron: wrapper update requested but metadata incomplete (%+v)", check.Wrapper)
		}
		if !claude.SemverGT(check.Wrapper.TargetVersion, WrapperVersion) {
			logger.Warn("cron: skipping wrapper downgrade", "current", WrapperVersion, "target", check.Wrapper.TargetVersion)
		} else {
			offer := selfupdate.Offer{Version: check.Wrapper.TargetVersion, SHA256: check.Wrapper.SHA256}
			var updateErr error
			_, txErr := coreupdate.Transaction{
				// selfupdate.Install resolves the offer against the signed
				// configuration before it stages anything.
				Resolve: coreupdate.Resolved(cfg),
				Protect: func(ctx context.Context) error { return protectPendingMaintenanceAuth(ctx, client, logger) },
				Install: func(ctx context.Context, signed *config.Config) (string, error) {
					exe, err := selfupdate.Install(ctx, signed, offer, WrapperVersion, logger)
					updateErr = err
					return exe, err
				},
				Reexec: func(exe string) error {
					logger.Info("cron: wrapper updated; re-exec'ing", "target", check.Wrapper.TargetVersion)
					res.WrapperAction = "updated"
					res.WrapperTarget = check.Wrapper.TargetVersion
					reexecArgs := []string{"--cron", "run"}
					if minimal {
						reexecArgs = append(reexecArgs, "--minimal")
					}
					return update.ReExecAfterUpdate(exe, reexecArgs)
				},
			}.Run(ctx)
			continuation, reexecFailed := errors.AsType[*coreupdate.ReexecError](txErr)
			switch {
			case errors.As(updateErr, new(*coreupdate.RefusedError)):
				// The installed version keeps maintaining the host. The
				// refusal still fails the tick, so it stays visible.
				logger.Warn("cron: wrapper update refused", "err", updateErr)
				res.WrapperAction = "refused"
				defer func() {
					err = errors.Join(fmt.Errorf("cron: wrapper self-update: %w", updateErr), err)
				}()
			case updateErr != nil:
				return res, fmt.Errorf("cron: wrapper self-update: %w", updateErr)
			case reexecFailed:
				return res, fmt.Errorf("cron: re-exec after wrapper update: %w", continuation.Err)
			default:
				// Protecting the credentials before or after the swap failed,
				// or syscall.Exec returned without an error.
				return res, txErr
			}
		}
	}

	targetClient := check.TargetVersion
	if targetClient == "" {
		targetClient = check.ClientVersion
	}
	if check.Action == "no_update" && claudeVer != "unknown" {
		targetClient = claudeVer
	}
	beforePath, _ := claude.FindCLI()
	reconcileLibc := libcselect.EngineEnabled("claude") && check.Action == "no_update" && targetClient != "" && strings.TrimSpace(os.Getenv("CLX_CLAUDE_BIN")) == ""
	if check.Action == "update" || reconcileLibc {
		if strings.TrimSpace(targetClient) == "" {
			return res, errors.New("cron: Claude update requested without a target version")
		}
		logger.Info("cron: Claude update", "from", claudeVer, "to", targetClient, "enforce_exact", check.EnforceExact)
		res.CodexTarget = targetClient
		if err := ensureClaudeCLI(ctx, targetClient, check.EnforceExact, logger); errors.Is(err, claude.ErrClaudeCLIOverride) {
			res.CodexAction = "skipped_override"
			logger.Info("cron: Claude update skipped for CLX_CLAUDE_BIN override")
		} else if errors.Is(err, claude.ErrClaudeExternallyManaged) {
			res.CodexAction = "skipped_external"
			logger.Info("cron: Claude update skipped", "reason", err.Error())
		} else if err != nil {
			res.CodexAction = "failed"
			return res, fmt.Errorf("cron: claude update: %w", err)
		} else {
			res.CodexAction = "updated"
		}
	}
	if reconcileLibc {
		afterPath, _ := claude.FindCLI()
		if afterPath == beforePath && res.CodexAction == "updated" {
			res.CodexAction = "no_update"
		}
	}
	if err := claude.EnsureShellAliases(); err != nil {
		logger.Warn("cron: ensureShellAliases", "err", err)
	}

	newVer := strings.TrimSpace(claude.Version(ctx))
	res.CodexVersion = newVer
	report := orchestrator.CronReportRequest{
		Engine:         "claude",
		ClientVersion:  newVer,
		WrapperVersion: WrapperVersion,
	}
	var reportErr error
	for attempt := 1; attempt <= 2; attempt++ {
		reportErr = client.CronReport(ctx, report)
		if reportErr == nil {
			res.Reported = true
			break
		}
		logger.Warn("cron: /cron/report attempt failed", "attempt", attempt, "err", reportErr)
		if attempt < 2 {
			select {
			case <-ctx.Done():
				return res, ctx.Err()
			case <-time.After(2 * time.Second):
			}
		}
	}

	// Report the observed installed CLI before serving version-gated config.
	// Converge fleet-managed content. Without this an idle host — one where
	// nobody ever starts a session — drifts from fleet config indefinitely,
	// since bootstrap otherwise only runs on a launch. Placed after the
	// wrapper-update branch above, which either returns or execs, so a sync
	// never runs with pre-update code. Report versions even when managed sync
	// fails, but keep that failure visible to the coordinator for retry.
	syncErr := protectPendingMaintenanceAuth(ctx, client, logger)
	if syncErr == nil {
		syncErr = syncManagedContent(ctx, cfg, minimal)
	}
	if syncErr != nil {
		var mismatch *operatorerror.HostnameMismatch
		if errors.As(syncErr, &mismatch) {
			logger.Debug("configuration sync stopped by host identity check", "err", syncErr)
		} else {
			logger.Warn("cron: managed content sync failed", "err", syncErr)
		}
		res.SyncAction = "failed"
		syncErr = operatorerror.InStep("Configuration sync", syncErr)
	}

	if reportErr != nil {
		return res, errors.Join(syncErr, fmt.Errorf("cron: /cron/report failed after retry: %w", reportErr))
	}
	return res, syncErr
}

// EnsureEngineCurrent brings the Claude CLI itself up to whatever version the
// orchestrator currently permits, the same check-then-install step Tick runs,
// but standalone: no wrapper self-update, no managed-content sync, no peer
// engine. `clx update` only self-updates the wrapper binary and re-execs into
// `clx sync` (see cmdWrapperUpdate); without this call that re-exec never
// touched the Claude CLI at all, so an interactive update left the engine on
// its old version until the next cron tick. Respects the same server-side
// disable switch and CLX_CLAUDE_BIN override cron does.
func EnsureEngineCurrent(ctx context.Context, cfg *config.Config, logger *slog.Logger) (Result, error) {
	if logger == nil {
		logger = slog.Default()
	}
	res := Result{CodexAction: "no_update"}
	client, err := orchestrator.New(orchestrator.Options{
		BaseURL:       cfg.Orchestrator.BaseURL,
		APIKey:        cfg.Orchestrator.APIKey,
		CABundlePath:  caBundlePath(cfg),
		AllowInsecure: cfg.Orchestrator.AllowInsecure,
		Logger:        logger,
	})
	if err != nil {
		return res, err
	}

	claudeVer := strings.TrimSpace(claude.Version(ctx))
	res.CodexBefore = claudeVer
	res.CodexVersion = claudeVer

	check, err := client.CronCheck(ctx, orchestrator.CronCheckRequest{
		Engine:         "claude",
		ClientVersion:  claudeVer,
		WrapperVersion: WrapperVersion,
		Probe:          true,
	})
	if err != nil {
		return res, fmt.Errorf("engine check: %w", err)
	}
	if check.Action == "disable" {
		logger.Info("engine check: automatic binary updates disabled by server; leaving Claude CLI as-is")
		res.CodexAction = "disable"
		return res, nil
	}
	if check.Action != "update" && !(libcselect.EngineEnabled("claude") && check.Action == "no_update" && strings.TrimSpace(os.Getenv("CLX_CLAUDE_BIN")) == "") {
		return res, nil
	}

	targetClient := check.TargetVersion
	if targetClient == "" {
		targetClient = check.ClientVersion
	}
	if check.Action == "no_update" && claudeVer != "unknown" {
		targetClient = claudeVer
	}
	if check.Action == "no_update" && targetClient == "" {
		return res, nil
	}
	beforePath, _ := claude.FindCLI()
	if strings.TrimSpace(targetClient) == "" {
		return res, errors.New("engine update requested without a target version")
	}
	logger.Info("engine check: Claude update", "from", claudeVer, "to", targetClient, "enforce_exact", check.EnforceExact)
	res.CodexTarget = targetClient
	if err := ensureClaudeCLI(ctx, targetClient, check.EnforceExact, logger); errors.Is(err, claude.ErrClaudeCLIOverride) {
		res.CodexAction = "skipped_override"
		logger.Info("engine check: Claude update skipped for CLX_CLAUDE_BIN override")
		return res, nil
	} else if errors.Is(err, claude.ErrClaudeExternallyManaged) {
		res.CodexAction = "skipped_external"
		logger.Info("engine check: Claude update skipped", "reason", err.Error())
		return res, nil
	} else if err != nil {
		res.CodexAction = "failed"
		return res, fmt.Errorf("claude update: %w", err)
	}
	if check.Action == "no_update" {
		afterPath, _ := claude.FindCLI()
		if afterPath == beforePath {
			return res, nil
		}
	}
	res.CodexAction = "updated"
	newVer := strings.TrimSpace(claude.Version(ctx))
	res.CodexVersion = newVer

	report := orchestrator.CronReportRequest{
		Engine:         "claude",
		ClientVersion:  newVer,
		WrapperVersion: WrapperVersion,
	}
	if err := client.CronReport(ctx, report); err != nil {
		logger.Warn("engine check: report new Claude version", "err", err)
	} else {
		res.Reported = true
	}
	return res, nil
}

func protectPendingMaintenanceAuth(ctx context.Context, client *orchestrator.Client, logger *slog.Logger) error {
	ctx, cancel := context.WithTimeout(ctx, 15*time.Second)
	defer cancel()
	if err := lifecycle.UploadPendingAuthBeforeUpdate(ctx, client, logger); err != nil {
		return fmt.Errorf("cron: preserve pending native credentials: %w", err)
	}
	return nil
}

func ensureCronPath() {
	current := os.Getenv("PATH")
	if current == "" {
		_ = os.Setenv("PATH", strings.TrimPrefix(cronPATHEnv, "PATH="))
		return
	}
	parts := strings.Split(current, ":")
	have := make(map[string]struct{}, len(parts))
	for _, p := range parts {
		have[p] = struct{}{}
	}
	add := make([]string, 0, 2)
	for _, p := range []string{"/usr/local/sbin", "/usr/local/bin"} {
		if _, ok := have[p]; !ok {
			add = append(add, p)
		}
	}
	if len(add) == 0 {
		return
	}
	_ = os.Setenv("PATH", strings.Join(append(add, current), ":"))
}

func caBundlePath(cfg *config.Config) string {
	if cfg == nil || cfg.Orchestrator.CABundlePath == nil {
		return ""
	}
	return *cfg.Orchestrator.CABundlePath
}
