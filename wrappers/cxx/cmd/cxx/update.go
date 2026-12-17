package main

import (
	"context"
	"errors"
	"fmt"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/agentbus"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/clihelp"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/libcselect"
	"io"
	"log/slog"
	"os"
	"os/signal"
	"strings"
	"syscall"
	"time"

	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/config"
	hostcron "github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/cron"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/engine"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/maintenance"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/operatorerror"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/persona/codex/orchestrator"
	personaUpdate "github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/persona/codex/update"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/selfupdate"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/signing"
	ui "github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/terminalui"
	coreupdate "github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/update"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/updateprogress"
)

const (
	updateHandoffEnv = "CXX_UPDATE_WRAPPER_DONE"
	// updateHandoffFromEnv carries the version the old process ran, so the
	// restarted release can name the update in its own card ("1.1.4 → 1.1.6").
	// A release that predates it sets none, and the card then has no wrapper row.
	updateHandoffFromEnv = "CXX_UPDATE_WRAPPER_FROM"
)

// These adapters keep orchestration testable without installing or launching a CLI.
type hostUpdateDeps struct {
	resolve        func(string) (string, error)
	load           func(context.Context, string, string) (*config.Config, error)
	assignments    func(context.Context, *config.Config, io.Writer) ([]*config.Config, error)
	check          func(context.Context, *config.Config, string) (*orchestrator.CronCheckResponse, error)
	version        func(context.Context, string) string
	protect        func(context.Context, *config.Config) error
	installWrapper func(context.Context, *config.Config, *orchestrator.CronWrapperBlock) (string, error)
	reexec         func(string, string, []string) error
	install        func(context.Context, *config.Config, string, bool) error
	sync           func(context.Context, *config.Config) error
	report         func(context.Context, *config.Config, string) error
	reconcile      func(*config.Config, io.Writer)
	// policy applies docs/host-runtime-policy.md right after an update, so a
	// retired worker or a 15-minute cron line does not outlive the binary that
	// installed it until the next maintenance run (feedback 5dd116a1).
	policy func(context.Context, io.Writer) error
	// wrapperFrom is the version the previous process ran when this one is the
	// continuation after a wrapper update; "" when it is unknown.
	wrapperFrom string
}

type engineUpdate struct {
	name     string
	cfg      *config.Config
	loadErr  error
	check    *orchestrator.CronCheckResponse
	checkErr error
}

func runHostUpdate(args []string, stdout, stderr io.Writer) int {
	if clihelp.Requested(args) {
		fmt.Fprintln(stdout, "Usage: cxx update [--minimal]")
		return 0
	}
	if refuseForeignHome("cxx", args, stderr) {
		return 1
	}
	minimal := false
	for _, arg := range args {
		switch arg {
		case "--minimal", "--minimal-output", "--silent", "--skip-boot", "--no-banner":
			minimal = true
		default:
			fmt.Fprintf(stderr, "cxx update: unknown argument %q\n", arg)
			return 2
		}
	}
	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer stop()
	ctx, cancel := context.WithTimeout(ctx, 12*time.Minute)
	defer cancel()
	ctx = libcselect.Force(ctx)
	lease, err := maintenance.Begin(ctx, false)
	if err != nil {
		ui.Failure(stderr, "cxx", "update", err)
		return 1
	}
	var runErr error
	defer func() { _ = lease.Finish(runErr) }()
	deps := defaultHostUpdateDeps()
	reexec := deps.reexec
	deps.reexec = func(exe, target string, argv []string) error {
		// The new process acquires a fresh coordinator lease. Never carry the
		// old maintenance lock across exec, which would block its continuation.
		if err := lease.Finish(nil); err != nil {
			return err
		}
		return reexec(exe, target, argv)
	}
	caps := ui.DetectCapsFor(stderr, "")
	if minimal {
		caps = ui.MinimalCaps(caps)
	}
	continued := os.Getenv(updateHandoffEnv) == Version
	if continued {
		deps.wrapperFrom = os.Getenv(updateHandoffFromEnv)
	}
	code := updateHost(ctx, args, stderr, caps, deps, continued)
	if code != 0 {
		runErr = errors.New("host update incomplete")
	}
	if err := lease.Finish(runErr); err != nil {
		fmt.Fprintln(stderr, "cxx update:", err)
		return 1
	}
	return code
}

func updateHost(ctx context.Context, args []string, w io.Writer, caps ui.Caps, deps hostUpdateDeps, continued bool) int {
	quietCtx := updateprogress.WithOutput(ctx, io.Discard)
	// The card is the one display of this run: a framed, live card on a capable
	// terminal, the compact rows everywhere else. Close settles it; the deferred
	// call only covers the paths that leave early.
	card := ui.StartUpdateCard(w, caps, ui.UpdateCardOptions{LabelWidth: engineLabelWidth()})
	defer card.Close()
	var wrapperRow *ui.UpdateRow
	if !continued {
		wrapperRow = card.Wrapper(Version)
	}
	var engines []engineUpdate
	for _, name := range engine.Names() {
		path, err := deps.resolve(name)
		if errors.Is(err, os.ErrNotExist) {
			continue
		}
		e := engineUpdate{name: name, loadErr: err}
		if err == nil {
			e.cfg, e.loadErr = deps.load(quietCtx, path, name)
		}
		engines = append(engines, e)
	}
	card.SetHost(updateHostName(engines))
	if len(engines) == 0 {
		if wrapperRow != nil {
			wrapperRow.Finish(ui.ToneFail, Version, "no installed engine config found")
		} else {
			fmt.Fprintln(w, "cxx update: no installed engine config found")
		}
		return 1
	}
	if deps.assignments != nil {
		var seed *config.Config
		for _, e := range engines {
			if e.loadErr == nil {
				seed = e.cfg
				break
			}
		}
		var configs []*config.Config
		err := errors.New("no usable signed engine config found")
		if seed != nil {
			configs, err = deps.assignments(quietCtx, seed, io.Discard)
		}
		if err == nil && len(configs) == 0 {
			err = errors.New("no assigned engine config found")
		}
		if err != nil {
			status := "engine assignment refresh failed: " + operatorerror.Summary(err, "cxx")
			if wrapperRow != nil {
				wrapperRow.Finish(ui.ToneFail, Version, status)
			} else {
				fmt.Fprintln(w, "cxx update:", status)
			}
			card.Close()
			printUpdateGuidance(w, caps, "Engine assignment refresh", err)
			return 1
		}
		engines = nil
		for _, cfg := range configs {
			engines = append(engines, engineUpdate{name: cfg.Engine, cfg: cfg})
		}
		card.SetHost(updateHostName(engines))
	}
	// A restarted release tells the whole story in its own card: the wrapper
	// row records what the old release did, finished before this one began. The
	// plain rows keep to the engines, as the old release already printed its
	// receipt. The row waits until here so that a failure above stays a line.
	if continued && deps.wrapperFrom != "" && card.Framed() {
		card.Wrapper(Version).Finish(ui.ToneOK, deps.wrapperFrom+" → "+Version, "updated · restarted", ui.Updated())
	}
	// The engines that will follow are known now: the framed card shows them
	// waiting, so it has its final height before the first network call.
	card.Announce(engineSpecs(fleetEngines(engines)))

	worst := 0
	if !continued {
		row := wrapperRow
		wrapperCtx := updateprogress.WithObserver(quietCtx, row.Observe)
		var seed *engineUpdate
		for i := range engines {
			e := &engines[i]
			if e.loadErr == nil && !e.cfg.EngineSuspended(e.name) {
				e.check, e.checkErr = deps.check(wrapperCtx, e.cfg, deps.version(ctx, e.name))
				if e.checkErr == nil && e.check == nil {
					e.checkErr = errors.New("empty update check response")
				}
				if e.checkErr == nil {
					seed = e
					break
				}
			}
		}
		if seed == nil {
			allSuspended := true
			for _, e := range engines {
				allSuspended = allSuspended && e.loadErr == nil && e.cfg.EngineSuspended(e.name)
			}
			if allSuspended {
				row.Finish(ui.ToneWarn, Version, "skipped: all engines suspended", ui.Informational())
			} else {
				row.Finish(ui.ToneFail, Version, "check failed; see engine results")
				worst = 1
			}
		} else {
			wrapper := seed.check.Wrapper
			switch {
			case seed.check.Action == "disable":
				row.Finish(ui.ToneWarn, Version, "skipped: binary updates disabled", ui.Informational())
			case wrapper == nil || wrapper.Action != "update":
				row.Finish(ui.ToneOK, Version, "up to date")
			default:
				cmp, err := coreupdate.CompareVersions(wrapper.TargetVersion, Version)
				if err == nil && cmp == 0 {
					row.Finish(ui.ToneOK, Version, "up to date")
				} else if err != nil || cmp < 0 {
					if err == nil {
						err = fmt.Errorf("refusing downgrade to %s", wrapper.TargetVersion)
					}
					row.Finish(ui.ToneFail, Version, err.Error())
					worst = 1
				} else {
					row.SetVersion(Version + " → " + wrapper.TargetVersion)
					exe, err := coreupdate.Transaction{
						// installWrapper resolves the offer against the signed
						// config itself (selfupdate.Install), so tests can
						// replace resolution and install together.
						Resolve: coreupdate.Resolved(seed.cfg),
						Protect: func(ctx context.Context) error { return protectHostUpdate(ctx, engines, deps) },
						Install: func(ctx context.Context, cfg *config.Config) (string, error) {
							return deps.installWrapper(ctx, cfg, wrapper)
						},
						Reexec: func(exe string) error {
							row.Finish(ui.ToneOK, Version+" → "+wrapper.TargetVersion, "updated · restarting", ui.Updated())
							// The next release draws its own card. This process leaves
							// one finished line instead of a frame it cannot close.
							card.Handoff()
							return deps.reexec(exe, wrapper.TargetVersion, args)
						},
					}.Run(wrapperCtx)
					var continuation *coreupdate.ReexecError
					if errors.As(err, &continuation) {
						fmt.Fprintln(w, "cxx update: wrapper installed; continuation failed:", continuation.Err)
						skipUpdateEngines(card, engines, "wrapper continuation failed")
						return 1
					}
					if err != nil {
						reason := operatorerror.Summary(err, "cxx")
						status := "update failed: " + reason
						if exe != "" {
							status = "installed; restart deferred: " + reason
						}
						row.Finish(ui.ToneFail, Version, status)
						// Do not sync away unconfirmed native credentials or run
						// installers with old code after a failed wrapper handoff.
						// The framed card lists the skipped engines in its table and
						// explains below it; the rows explain first, as they always did.
						if card.Framed() {
							skipUpdateEngines(card, engines, "wrapper update failed")
							card.Close()
							printUpdateGuidance(w, caps, "Wrapper update", err)
						} else {
							printUpdateGuidance(w, caps, "Wrapper update", err)
							skipUpdateEngines(card, engines, "wrapper update failed")
						}
						return 1
					}
					return 0 // successful exec never returns
				}
			}
		}
	}
	if updateEngines(quietCtx, w, caps, card, engines, deps) != 0 {
		worst = 1
	}
	// Whatever follows prints below the settled card, never into its region.
	card.Close()
	// Reconcile once with visible output even when the wrapper was already
	// current. Per-engine sync uses quiet output for its compact update rows.
	if deps.reconcile != nil && ctx.Err() == nil {
		for _, e := range engines {
			if e.loadErr == nil && e.cfg.AgentMessaging.Enabled && !e.cfg.EngineSuspended(e.name) {
				deps.reconcile(e.cfg, w)
				break
			}
		}
	}
	if deps.policy != nil && ctx.Err() == nil {
		if err := deps.policy(ctx, w); err != nil {
			fmt.Fprintln(w, "cxx update: host runtime policy:", err)
		}
	}
	return worst
}

func printUpdateGuidance(w io.Writer, caps ui.Caps, step string, err error) {
	if _, details := operatorerror.Describe(err, "cxx"); len(details) != 0 {
		ui.PrintFailure(w, caps, "cxx", "update", operatorerror.InStep(step, err))
	}
}

// skipUpdateEngines shows each engine as skipped without touching it. The skip
// follows from a failure already reported, so the card draws it as information
// and leaves the operator one thing to fix.
func skipUpdateEngines(card *ui.UpdateCard, engines []engineUpdate, reason string) {
	for _, e := range fleetEngines(engines) {
		row := card.Row(ui.UpdateEngine{Name: e.name, Label: config.EngineLabel(e.name)}, "")
		row.Finish(ui.ToneWarn, "", "skipped: "+reason, ui.Informational())
	}
}

// updateHostName is the host's name as its first usable engine config knows it.
func updateHostName(engines []engineUpdate) string {
	for _, e := range engines {
		if e.loadErr == nil && e.cfg != nil && e.cfg.Host.FQDN != "" {
			return e.cfg.Host.FQDN
		}
	}
	return ""
}

func protectHostUpdate(ctx context.Context, engines []engineUpdate, deps hostUpdateDeps) error {
	for _, e := range engines {
		if e.loadErr != nil {
			return fmt.Errorf("cannot preserve %s credentials: %w", e.name, e.loadErr)
		}
		if e.cfg.EngineSuspended(e.name) {
			continue
		}
		if err := deps.protect(ctx, e.cfg); err != nil {
			return err
		}
	}
	return nil
}

func nativeOverride(name string) bool {
	d, ok := engine.Lookup(name)
	return ok && strings.TrimSpace(os.Getenv(d.BinEnv)) != ""
}

func updateClient(cfg *config.Config) (*orchestrator.Client, error) {
	ca := ""
	if cfg.Orchestrator.CABundlePath != nil {
		ca = *cfg.Orchestrator.CABundlePath
	}
	return orchestrator.New(orchestrator.Options{BaseURL: cfg.Orchestrator.BaseURL, APIKey: cfg.Orchestrator.APIKey,
		AllowInsecure: cfg.Orchestrator.AllowInsecure, CABundlePath: ca, Logger: slog.New(slog.DiscardHandler)})
}

func defaultHostUpdateDeps() hostUpdateDeps {
	logger := slog.New(slog.DiscardHandler)
	return hostUpdateDeps{
		reconcile: agentbus.ReconcileConfiguredHostDaemon,
		policy: func(ctx context.Context, w io.Writer) error {
			// Worker: only on a persistent host for this user, otherwise retired.
			// Schedule: nightly on auto-update hosts, otherwise removed.
			return errors.Join(agentbus.EnsureService(w, w), hostcron.Install(ctx, nil))
		},
		assignments: func(ctx context.Context, seed *config.Config, output io.Writer) ([]*config.Config, error) {
			exe, err := os.Executable()
			if err != nil {
				return nil, err
			}
			return hostcron.RefreshForUpdate(ctx, seed, exe, output)
		},
		resolve: configPathFor,
		load: func(ctx context.Context, path, engine string) (*config.Config, error) {
			key, err := signing.PublicKey()
			if err != nil {
				return nil, err
			}
			cfg, err := config.LoadForEngine(path, key, false, engine)
			var expired *config.ExpiredError
			if errors.As(err, &expired) && expired.Config != nil {
				// An expired but verified config may seed the shared refresh,
				// including when its own engine has since been unassigned.
				cfg, err = expired.Config, nil
			}
			if err != nil {
				return nil, err
			}
			if err := guardUpdateHost(cfg); err != nil {
				return nil, err
			}
			return cfg, nil
		},
		check: func(ctx context.Context, cfg *config.Config, version string) (*orchestrator.CronCheckResponse, error) {
			client, err := updateClient(cfg)
			if err != nil {
				return nil, err
			}
			return client.CronCheck(ctx, orchestrator.CronCheckRequest{Engine: cfg.Engine, ClientVersion: version, WrapperVersion: Version, Probe: true})
		},
		version: installedNativeVersion,
		protect: func(ctx context.Context, cfg *config.Config) error {
			ops, ok := hostEngineOps[cfg.Engine]
			if !ok {
				return fmt.Errorf("unsupported engine %q", cfg.Engine)
			}
			return ops.protect(ctx, cfg, logger)
		},
		installWrapper: func(ctx context.Context, cfg *config.Config, artifact *orchestrator.CronWrapperBlock) (string, error) {
			return selfupdate.Install(ctx, cfg, selfupdate.Offer{Version: artifact.TargetVersion, SHA256: artifact.SHA256}, Version, logger)
		},
		reexec: func(exe, target string, args []string) error {
			if os.Getenv(updateHandoffEnv) != "" {
				return errors.New("wrapper update loop detected")
			}
			if err := os.Setenv(updateHandoffEnv, target); err != nil {
				return err
			}
			_ = os.Setenv(updateHandoffFromEnv, Version)
			// The verified executable reports its own version, not the old process's.
			// ReexecAfterUpdateAs retains existing Codex auth-session handoffs.
			return personaUpdate.ReExecAfterUpdateAs(exe, "", append([]string{"update"}, args...))
		},
		install: func(ctx context.Context, cfg *config.Config, target string, exact bool) error {
			ops, ok := hostEngineOps[cfg.Engine]
			if !ok {
				return fmt.Errorf("unsupported engine %q", cfg.Engine)
			}
			return ops.install(ctx, cfg, target, exact, logger)
		},
		sync: func(ctx context.Context, cfg *config.Config) error {
			ops, ok := hostEngineOps[cfg.Engine]
			if !ok {
				return fmt.Errorf("unsupported engine %q", cfg.Engine)
			}
			return ops.sync(ctx, cfg, logger)
		},
		report: func(ctx context.Context, cfg *config.Config, version string) error {
			client, err := updateClient(cfg)
			if err != nil {
				return err
			}
			var reportErr error
			for attempt := 0; attempt < 2; attempt++ {
				reportErr = client.CronReport(ctx, orchestrator.CronReportRequest{Engine: cfg.Engine, ClientVersion: version, WrapperVersion: Version})
				if reportErr == nil || ctx.Err() != nil {
					return reportErr
				}
			}
			return reportErr
		},
	}
}

func guardUpdateHost(cfg *config.Config) error {
	ops, ok := hostEngineOps[cfg.Engine]
	if !ok {
		return fmt.Errorf("unsupported engine %q", cfg.Engine)
	}
	return ops.guard(cfg)
}

// installedNativeVersion is the engine's installed native CLI version, or
// empty when it is unknown; /cron/check reads an empty one as not installed.
func installedNativeVersion(ctx context.Context, engine string) string {
	ops, ok := hostEngineOps[engine]
	if !ok {
		return ""
	}
	probe, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	return ops.version(probe)
}

func knownNativeVersion(version string) string {
	version = strings.TrimSpace(version)
	if version == "unknown" {
		return ""
	}
	return version
}
