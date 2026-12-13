package accessonly

import (
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"regexp"
	"strings"
	"syscall"
	"time"

	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/agentquiet"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/codex"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/config"
	hostcron "github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/cron"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/ipc"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/layout"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/nativeengine"
	orchestrator "github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/persona/codex/orchestrator"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/selfupdate"
	coreupdate "github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/update"
)

// MaintenanceCore is what the update/cron tick needs from an engine.
type MaintenanceCore interface {
	ParseCore
	Label() string
	// WrapperVersion is the running wrapper's version (the engine package's
	// Version, read at call time).
	WrapperVersion() string
	// RestartedEnv marks the re-executed wrapper; BinaryEnv selects an
	// operator-supplied native binary, which maintenance never installs over.
	RestartedEnv() string
	BinaryEnv() string
	Prune() error
	FindCLI() (string, error)
	ProbeVersion(ctx context.Context, path string) (string, error)
	CoerceVersionToMinimum(version string) string
	// InstallWanted reports whether the target must be installed over before.
	InstallWanted(before, target string) bool
	Install(ctx context.Context, target string, force bool) (string, error)
	EnsureShellAliases() error
	SyncManaged(ctx context.Context, cfg *config.Config, client *orchestrator.Client, concurrent ...bool) error
	// SyncFailure reports a failed content sync of the tick named step.
	SyncFailure(step string, err error, stderr io.Writer) error
}

var semverVersion = regexp.MustCompile(`^v?[0-9]+\.[0-9]+\.[0-9]+`)

// Warn logs a non-fatal failure on the client's logger.
func Warn(client *orchestrator.Client, message string, err error) {
	if client != nil && client.Logger != nil {
		client.Logger.Warn(message, "err", err)
	}
}

// Maintenance is the update/cron tick: wrapper self-update (re-executing the
// new binary), native CLI install, version report and managed sync.
func Maintenance(ctx context.Context, core MaintenanceCore, cfg *config.Config, client *orchestrator.Client, force bool, stdout, stderr io.Writer, concurrent ...bool) (retErr error) {
	engine, label := core.Engine(), core.Label()
	wrapperVersion := core.WrapperVersion()
	_ = core.Prune() // Keep the just-published previous prefix until the next tick.
	path, _ := core.FindCLI()
	before := ""
	if path != "" {
		before, _ = core.ProbeVersion(ctx, path)
	}
	check, err := client.CronCheck(ctx, orchestrator.CronCheckRequest{Engine: engine, ClientVersion: before, WrapperVersion: wrapperVersion})
	if err != nil {
		return err
	}
	// A scheduled tick leaves binaries to the communicator updater while agents
	// run; an explicit update (force) always applies.
	if !force && path != "" && agentquiet.DeferScheduledUpdates(cfg.Orchestrator.CommunicatorUpdateProtocol) {
		check.Action, check.Wrapper = "disable", nil
	}
	if check.Action != "disable" && check.Wrapper != nil && check.Wrapper.Action == "update" {
		if os.Getenv(core.RestartedEnv()) == "1" {
			return fmt.Errorf("wrapper update loop detected for target %s", check.Wrapper.TargetVersion)
		}
		if check.Wrapper.URL == "" || check.Wrapper.SHA256 == "" || check.Wrapper.TargetVersion == "" {
			return errors.New("wrapper update requested but metadata incomplete")
		}
		offer := selfupdate.Offer{Version: check.Wrapper.TargetVersion, SHA256: check.Wrapper.SHA256}
		if semverVersion.MatchString(wrapperVersion) && !codex.SemverGT(check.Wrapper.TargetVersion, wrapperVersion) {
			Warn(client, "skipping wrapper downgrade to "+check.Wrapper.TargetVersion+" from "+wrapperVersion, nil)
		} else if _, err := (coreupdate.Transaction{
			// selfupdate.Install resolves the offer against the signed
			// configuration before it stages anything.
			Resolve: coreupdate.Resolved(cfg),
			// No Protect: Grok and Kimi hold access-only projections, which
			// the server renews; there is no unsent login to lose.
			Install: func(ctx context.Context, signed *config.Config) (string, error) {
				return selfupdate.Install(ctx, signed, offer, wrapperVersion, client.Logger)
			},
			// Re-run the same command on the new binary so it also converges
			// the native CLI; the marker stops a server that keeps offering a
			// binary which does not report the offered version.
			Reexec: func(installed string) error {
				args := []string{"cron", "run"}
				if force {
					args = []string{"update"}
				}
				if len(concurrent) > 0 && concurrent[0] {
					args = append(args, "--allow-concurrent-sync")
				}
				return syscall.Exec(installed, layout.ReexecArgv(installed, engine, args), restartEnv(os.Environ(), core.RestartedEnv()))
			},
		}).Run(ctx); !force && errors.As(err, new(*coreupdate.RefusedError)) {
			// The installed version keeps maintaining the host. The refusal
			// still fails the tick, so it stays visible.
			Warn(client, "wrapper update refused", err)
			defer func() { retErr = errors.Join(err, retErr) }()
		} else {
			if continuation, ok := errors.AsType[*coreupdate.ReexecError](err); ok {
				return continuation.Err
			}
			return err // nil only if exec returned without an error
		}
	}
	version := before
	cliUpdated := false
	override := strings.TrimSpace(os.Getenv(core.BinaryEnv())) != ""
	if path == "" && (check.Action == "disable" || override) {
		return errors.New(label + " native CLI missing; no installation authorized")
	}
	var target string
	if !override {
		target, err = nativeengine.MaintenanceTarget(check, before, core.CoerceVersionToMinimum)
		if err != nil {
			return err
		}
	}
	if target != "" && core.InstallWanted(before, target) {
		path, err = core.Install(ctx, target, force)
		if err != nil {
			return err
		}
		version, err = core.ProbeVersion(ctx, path)
		if err != nil {
			return err
		}
		cliUpdated = version != before
	}
	if err := core.EnsureShellAliases(); err != nil {
		Warn(client, "shell alias", err)
	}
	var reportErr error
	reported := false
	for attempt := 1; attempt <= 2; attempt++ {
		if reportErr = client.CronReport(ctx, orchestrator.CronReportRequest{Engine: engine, ClientVersion: version, WrapperVersion: wrapperVersion}); reportErr == nil {
			reported = true
			break
		}
		if attempt < 2 {
			select {
			case <-ctx.Done():
				return ctx.Err()
			case <-time.After(2 * time.Second):
			}
		}
	}
	// Publish the observed installed CLI before requesting version-gated config.
	// Preserve sync and report failures independently so a later tick can retry.
	syncErr := core.SyncManaged(ctx, cfg, client, concurrent...)
	if errors.Is(syncErr, ipc.ErrHeld) {
		syncErr = errors.New("managed sync paused by an active session; retry when it finishes or use --allow-concurrent-sync")
	}
	if !hostcron.IsCoordinated() {
		if err := hostcron.Install(ctx, cfg); err != nil {
			syncErr = errors.Join(syncErr, err)
		}
	}
	step := "cron"
	if force {
		step = "update"
	}
	switch {
	case cliUpdated && before != "":
		fmt.Fprintf(stdout, "%s: %s updated %s -> %s (wrapper %s, reported=%t)\n", step, engine, before, version, wrapperVersion, reported)
	case cliUpdated:
		fmt.Fprintf(stdout, "%s: %s installed %s (wrapper %s, reported=%t)\n", step, engine, version, wrapperVersion, reported)
	default:
		fmt.Fprintf(stdout, "%s: %s version unchanged (wrapper %s, %s %s, no updates, reported=%t)\n", step, label, wrapperVersion, engine, version, reported)
	}
	if syncErr != nil {
		syncErr = core.SyncFailure(step, syncErr, stderr)
	}
	if reportErr != nil {
		reportErr = fmt.Errorf("/cron/report failed after retry: %w", reportErr)
	}
	return errors.Join(syncErr, reportErr)
}

// restartEnv marks the continuation of a wrapper update. An inherited
// marker is replaced, not shadowed: the new binary keeps the first of
// duplicate keys, so an appended marker would be ignored.
func restartEnv(environ []string, marker string) []string {
	return nativeengine.SetEnv(environ, marker, "1")
}
