// Package launchupdate brings an inactive host's wrapper up to date before
// entering the managed launch protocol.
package launchupdate

import (
	"context"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"syscall"
	"time"

	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/buildinfo"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/communicator"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/config"
	engines "github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/engine"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/fleetconfig"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/maintenance"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/persona/codex/orchestrator"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/selfupdate"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/terminalui"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/update"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/wire"
)

const (
	staleAfter     = 24 * time.Hour
	probeTimeout   = 8 * time.Second
	installTimeout = 2 * time.Minute
	restartedEnv   = "CXX_LAUNCH_UPDATED"
	carriedEnv     = "CXX_LAUNCH_SELECTION"
)

// carried is what the operator chose before this launch, in the caller's own
// encoding. The re-exec repeats the original arguments, which do not hold it.
var carried string

// Carry hands value to the new binary if this launch restarts for an update.
// An empty value carries nothing.
func Carry(value string) { carried = value }

// TakeCarried returns, once, what the binary before the restart carried. Only
// the restarted process itself qualifies, never a child that inherited its
// environment.
func TakeCarried() string {
	value := os.Getenv(carriedEnv)
	os.Unsetenv(carriedEnv)
	if os.Getenv(restartedEnv) != strconv.Itoa(os.Getpid()) {
		return ""
	}
	return value
}

func restartEnv(environ []string, pid int) []string {
	env := slices.DeleteFunc(environ, func(kv string) bool {
		return strings.HasPrefix(kv, restartedEnv+"=") || strings.HasPrefix(kv, carriedEnv+"=")
	})
	env = append(env, restartedEnv+"="+strconv.Itoa(pid))
	if carried != "" {
		env = append(env, carriedEnv+"="+carried)
	}
	return env
}

type launchKey struct{}

type launchAttempt struct {
	cacheFailure bool
}

// Prepare checks an inactive host before admission, or checks after a current
// launch fails on a known communicator error. Defer the returned callback
// before taking auth and content leases so they close before any re-exec.
//
// protect uploads an unsent native login before and after the swap, as every
// update route does; nil for an engine without one (Grok, Kimi). While it
// fails, the wrapper is not replaced, or the new one is not started, and the
// launch continues with the running binary.
func Prepare(ctx context.Context, cfg *config.Config, guard func(*config.Config) error, protect func(context.Context) error, stderr io.Writer) (context.Context, func()) {
	if os.Getenv(restartedEnv) == strconv.Itoa(os.Getpid()) {
		waitForOldOwner(ctx, cfg.Orchestrator.BaseURL)
		return ctx, func() {}
	}
	if !buildinfo.Release() || !cfg.Wrapper.AutoUpdate || cfg.EngineSuspended(cfg.Engine) || guard(cfg) != nil {
		return ctx, func() {}
	}
	if due(cfg, buildinfo.Version, time.Now()) {
		attemptRepair(ctx, cfg, protect, stderr)
		return ctx, func() {}
	}
	attempt := &launchAttempt{}
	return context.WithValue(ctx, launchKey{}, attempt), func() {
		if attempt.cacheFailure {
			attemptRepair(ctx, cfg, protect, stderr)
		}
	}
}

// CacheFailure records a failed pre-launch admission. Neither the failed
// request nor a started native command is replayed by the update transport.
func CacheFailure(ctx context.Context, err error) error {
	if attempt, ok := ctx.Value(launchKey{}).(*launchAttempt); ok && recoverable(err) {
		attempt.cacheFailure = true
	}
	return fmt.Errorf("fresh cache confirmation failed: %w", err)
}

func recoverable(err error) bool {
	var code string
	if v, ok := errors.AsType[*wire.HTTPError](err); ok {
		code = v.Code
	}
	switch code {
	case "communicator_outcome_unknown", "communicator_unavailable":
		return true
	default:
		return false
	}
}

func attemptRepair(ctx context.Context, cfg *config.Config, protect func(context.Context) error, stderr io.Writer) {
	installed, version, err := repair(ctx, cfg, buildinfo.Version, protect, stderr)
	if installed != "" {
		fmt.Fprintf(stderr, "cxx %s → %s installed. Continuing startup.\n", buildinfo.Version, version)
		argv := launchArgv(installed, cfg.Engine, os.Args)
		err = syscall.Exec(installed, argv, restartEnv(os.Environ(), os.Getpid()))
	}
	if err != nil && !errors.Is(err, maintenance.ErrBusy) && !errors.Is(err, context.Canceled) {
		terminalui.Failure(stderr, "cxx", "startup update", err)
	}
}

// The on-demand owner checks for binary replacement every five seconds and
// retires when quiet. Give it one cycle before this process enters admission.
// A busy owner follows the existing compatibility and drain paths.
func waitForOldOwner(ctx context.Context, baseURL string) {
	ctx, cancel := context.WithTimeout(ctx, 6*time.Second)
	defer cancel()
	tick := time.NewTicker(200 * time.Millisecond)
	defer tick.Stop()
	for {
		owner, ok := communicator.OwnerStatus(ctx, baseURL)
		if !ok || owner.Mode != "on_demand" || !communicator.OlderThan(owner.Version, buildinfo.Version) ||
			owner.Clients == nil || *owner.Clients != 0 || (owner.ManagedSessions != nil && *owner.ManagedSessions != 0) {
			return
		}
		select {
		case <-ctx.Done():
			return
		case <-tick.C:
		}
	}
}

func due(cfg *config.Config, running string, now time.Time) bool {
	cmp, err := update.CompareVersions(cfg.Wrapper.Version, running)
	issuedAt, dateErr := time.Parse(time.RFC3339, cfg.IssuedAt)
	return err == nil && cmp > 0 || dateErr != nil || now.Sub(issuedAt) >= staleAfter
}

func repair(ctx context.Context, seed *config.Config, running string, protect func(context.Context) error, stderr io.Writer) (string, string, error) {
	lock, err := maintenance.LockForLaunch()
	if err != nil {
		return "", "", err
	}
	defer lock.Release()

	probeCtx, cancel := context.WithTimeout(ctx, probeTimeout)
	defer cancel()
	fetched, err := fleetconfig.FetchDirect(probeCtx, seed, seed.Engine)
	if err != nil {
		return "", "", err
	}
	cfg := fetched.Config
	if !cfg.Wrapper.AutoUpdate || cfg.EngineSuspended(cfg.Engine) {
		return "", "", fleetconfig.PersistTo(probeCtx, seed.SourcePath(), fetched)
	}
	check, err := checkRelease(probeCtx, cfg, running)
	if err != nil {
		return "", "", err
	}
	target, err := verifyTarget(cfg, check, running)
	if err != nil {
		return "", "", err
	}
	if target == nil {
		return "", "", fleetconfig.PersistTo(probeCtx, seed.SourcePath(), fetched)
	}

	if err := fleetconfig.PersistTo(probeCtx, seed.SourcePath(), fetched); err != nil {
		return "", "", err
	}
	installCtx, stop := context.WithTimeout(ctx, installTimeout)
	defer stop()
	fmt.Fprintf(stderr, "Updating cxx from %s to %s before startup…\n", running, target.TargetVersion)
	// verifyTarget judged the offer against the configuration fetched above.
	// Reexec happens in attemptRepair, once the maintenance lock is released.
	exe, err := update.Transaction{
		Resolve: update.Resolved(cfg.WithSourcePath(seed.SourcePath())),
		Protect: protect,
		Logger:  slog.New(slog.DiscardHandler),
	}.Run(installCtx)
	if err != nil && exe != "" {
		// Installed, but the login written meanwhile was not stored: like
		// `cdx|clx update`, do not start the new binary until it is.
		return "", target.TargetVersion, fmt.Errorf("cxx %s is installed; restart deferred until pending credentials can be synchronized: %w", target.TargetVersion, err)
	}
	return exe, target.TargetVersion, err
}

func checkRelease(ctx context.Context, cfg *config.Config, running string) (*orchestrator.CronCheckResponse, error) {
	httpClient, err := update.DirectHTTPClient(cfg)
	if err != nil {
		return nil, err
	}
	defer httpClient.CloseIdleConnections()
	client := orchestrator.Client{BaseURL: cfg.Orchestrator.BaseURL, APIKey: cfg.Orchestrator.APIKey,
		HTTP: httpClient, UserAgent: "cxx-startup-update", Logger: slog.New(slog.DiscardHandler)}
	return client.CronCheck(ctx, orchestrator.CronCheckRequest{Engine: cfg.Engine, WrapperVersion: running, Probe: true})
}

func verifyTarget(cfg *config.Config, check *orchestrator.CronCheckResponse, running string) (*orchestrator.CronWrapperBlock, error) {
	w := check.Wrapper
	switch check.Action {
	case "disable":
		return nil, nil
	case "no_update", "update":
	default:
		return nil, errors.New("unexpected action in wrapper update probe")
	}
	if w == nil || w.Action == "no_update" {
		return nil, nil
	}
	if w.Action != "update" {
		return nil, errors.New("unexpected wrapper action in update probe")
	}
	switch selfupdate.Judge(cfg, selfupdate.Offer{Version: w.TargetVersion, SHA256: w.SHA256}, running) {
	case selfupdate.Accepted:
		return w, nil
	case selfupdate.Current, selfupdate.Older:
		return nil, nil
	}
	return nil, errors.New("offered wrapper release does not match the signed configuration")
}

func launchArgv(installed, engine string, original []string) []string {
	argv := []string{installed}
	if _, alias := engines.ForWrapper(filepath.Base(original[0])); alias {
		argv = append(argv, engine)
	} else if len(original) == 1 {
		argv = append(argv, engine) // cxx launchpad already selected it.
	}
	return append(argv, original[1:]...)
}
