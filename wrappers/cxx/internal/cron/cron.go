// Package cron owns the single host-wide cxx maintenance schedule. Engine
// ticks remain engine-aware, but cdx/clx cron commands both enter this one
// coordinator so a dual-engine host has one schedule and one wrapper update.
package cron

import (
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"os/signal"
	"os/user"
	"path/filepath"
	"runtime"
	"sort"
	"strings"
	"syscall"
	"time"

	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/buildinfo"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/config"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/fleetconfig"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/grokreap"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/homeowner"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/housekeeping"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/layout"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/maintenance"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/posix"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/signing"
	coreupdate "github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/update"
)

const (
	Marker            = "# cxx-managed-cron"
	EngineOnlyEnv     = "CXX_CRON_ENGINE_ONLY"
	CoordinatedEnv    = "CXX_CRON_COORDINATED"
	cronPATHEnv       = "PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"
	coordinatorTimout = 12 * time.Minute
)

// IsCoordinated reports whether a persona tick is running under the shared
// host coordinator. This keeps the coordination knob owned in one package.
func IsCoordinated() bool { return os.Getenv(CoordinatedEnv) == "1" }

var legacyMarkers = []string{"# cdx-managed-cron", "# clx-managed-cron"}

// systemCronPath and legacySystemPaths are vars so tests can point them at a
// temporary directory instead of the host's real /etc/cron.d.
var systemCronPath = "/etc/cron.d/cxx-managed"
var legacySystemPaths = []string{"/etc/cron.d/cdx-managed", "/etc/cron.d/clx-managed"}
var userCrontabSpoolDirs = []string{
	"/var/spool/cron",
	"/var/spool/cron/crontabs",
	"/var/at/tabs",
	"/var/cron/tabs",
	"/usr/lib/cron/tabs",
}

type userCrontabChange struct {
	user     string
	original string
}

type userCrontabRollback func() error

var (
	fetchAuthoritative     = fleetconfig.FetchDirect
	persistAuthoritative   = fleetconfig.Persist
	removeEngineConfig     = fleetconfig.Remove
	runEngineTick          = defaultRunEngineTick
	installSystemSchedule  = installSystemCron
	reconcileUserSchedules = reconcileManagedUserCrontabs
	removeLegacySchedules  = removeLegacySystemSchedules
	removeSystemSchedule   = removeSystemFile
	discoverCrontabOwners  = discoverManagedCrontabOwners
	readUserCrontab        = readCrontabForUser
	writeUserCrontab       = writeCrontabForUser
	lookupCrontabUser      = user.Lookup
	currentCrontabUser     = user.Current
	resolveCronIdentity    = resolveSystemCronIdentity
	ensureAgentService     = defaultEnsureAgentService
	refreshRunConfigs      = refreshAuthoritative
	reconcileRunSchedule   = reconcileSchedule
	runHousekeeping        = housekeeping.Automatic
	reapOrphans            = grokreap.Automatic
	reconcilePersonaLinks  = layout.ReconcilePersonaLinks
	checkHome              = homeowner.CheckHome
	loadRunSeed            = loadAnySeedConfig
)

// foreignHomeRun is the coordinator of a root run whose HOME belongs to another
// user, typically a schedule line written by an older cxx. Writing maintenance
// state, refreshed configs or engine content there would leave root-owned
// files the owner can no longer read, so none of that runs. Only the schedule
// is reconciled (from a read-only seed), because that is what rewrites such a
// line to run as the home's owner; the refusal is still returned. The system
// schedule's log file in that home is created owned by the home's owner.
func foreignHomeRun(ctx context.Context, seed *config.Config, homeErr error) error {
	errs := []error{homeErr}
	if callerCrontabOnly() {
		// FreeBSD and macOS keep the schedule in the caller's crontab and its
		// log under HOME; reconciling it as root here would recreate the line.
		return homeErr
	}
	if seed == nil {
		var err error
		if seed, err = loadRunSeed(); err != nil {
			return errors.Join(append(errs, err)...)
		}
	}
	exe, err := os.Executable()
	if err == nil {
		var canonical string
		if canonical, err = layout.CanonicalExecutable(exe); err == nil {
			err = reconcileRunSchedule(ctx, canonical, nightlyMaintenance([]*config.Config{seed}))
		}
	}
	if err != nil {
		errs = append(errs, fmt.Errorf("reconcile cxx cron schedule: %w", err))
	}
	return errors.Join(errs...)
}

// Install reconciles aliases first, then writes exactly one cxx schedule and
// removes both legacy persona schedules. cfg is a verified seed config.
func Install(ctx context.Context, cfg *config.Config) error {
	exe, err := os.Executable()
	if err != nil {
		return err
	}
	configs, _, canonical, err := refreshAuthoritative(ctx, cfg, exe, os.Stderr)
	if err != nil {
		return err
	}
	return reconcileSchedule(ctx, canonical, nightlyMaintenance(configs))
}

// Remove deletes the shared schedule and all historical persona schedules.
// It intentionally does not touch aliases, configs, auth, or native CLIs.
func Remove(ctx context.Context) error {
	exe, err := os.Executable()
	if err != nil {
		return err
	}
	canonical, err := layout.CanonicalExecutable(exe)
	if err != nil {
		return err
	}
	return layout.WithTargetLock(ctx, canonical, func() error {
		return removeSchedulesLocked(canonical, os.Geteuid() == 0 || passwordlessSudo())
	})
}

func removeSchedulesLocked(canonical string, allUsers bool) error {
	if runtime.GOOS == "freebsd" {
		return stripUserManaged()
	}
	rollbackUsers := userCrontabRollback(func() error { return nil })
	if allUsers {
		var err error
		rollbackUsers, err = reconcileUserSchedules(canonical)
		if err != nil {
			return err
		}
		if rollbackUsers == nil {
			rollbackUsers = func() error { return nil }
		}
	} else if err := stripUserManaged(); err != nil {
		return err
	}

	var errs []error
	for _, path := range append([]string{systemCronPath}, legacySystemPaths...) {
		if err := removeOwnedSystemSchedule(path); err != nil {
			errs = append(errs, err)
		}
	}
	if cleanupErr := errors.Join(errs...); cleanupErr != nil {
		if allUsers {
			return errors.Join(cleanupErr, rollbackUsers())
		}
		return cleanupErr
	}
	return nil
}

// Run verifies every enabled signed config targets the same cxx bytes, then
// executes each persona tick once in a deterministic order. Child ticks are
// marked engine-only so alias forwarding cannot recurse.
func Run(ctx context.Context, seed *config.Config, minimal bool, stdout, stderr io.Writer) error {
	return run(ctx, seed, minimal, false, stdout, stderr)
}

// RunDue shares the coordinator with explicit maintenance, but skips work while
// another coordinator owns the lease or a successful/retry cooldown is active.
func RunDue(ctx context.Context, seed *config.Config, minimal bool, stdout, stderr io.Writer) error {
	return run(ctx, seed, minimal, true, stdout, stderr)
}

func run(ctx context.Context, seed *config.Config, minimal, due bool, stdout, stderr io.Writer) (runErr error) {
	signalCtx, stop := signal.NotifyContext(ctx, os.Interrupt, syscall.SIGTERM)
	defer stop()
	runCtx, cancel := context.WithTimeout(signalCtx, coordinatorTimout)
	defer cancel()
	if homeErr := checkHome(); homeErr != nil {
		return foreignHomeRun(runCtx, seed, homeErr)
	}
	lease, err := maintenance.Begin(runCtx, due)
	if errors.Is(err, maintenance.ErrBusy) || errors.Is(err, maintenance.ErrNotDue) {
		return nil
	}
	if err != nil {
		return err
	}
	defer func() {
		finishErr := lease.Finish(runErr)
		runErr = errors.Join(runErr, finishErr)
		fmt.Fprintln(stdout, maintenanceSummary(lease.Outcome(), finishErr))
	}()

	exe, err := os.Executable()
	if err != nil {
		return err
	}
	configs, engines, canonical, err := refreshRunConfigs(runCtx, seed, exe, stderr)
	if err != nil {
		// A signed local seed remains sufficient to repair our schedule and
		// auth worker during an API outage. It cannot authorize engine changes:
		// return the refresh failure after repair, without any persona tick or
		// speculative alias/config retirement.
		var repairErrors []error
		repairErrors = append(repairErrors, err)
		fallback := seed
		if fallback == nil {
			fallback, err = loadAnySeedConfig()
			if err != nil {
				return errors.Join(append(repairErrors, err)...)
			}
		}
		canonical, err = layout.CanonicalExecutable(exe)
		if err != nil {
			return errors.Join(append(repairErrors, err)...)
		}
		if err := reconcileRunSchedule(runCtx, canonical, nightlyMaintenance([]*config.Config{fallback})); err != nil {
			failure := fmt.Errorf("reconcile cxx cron schedule: %w", err)
			fmt.Fprintln(warnWriter(stderr), failure)
			repairErrors = append(repairErrors, failure)
		}
		if backgroundWorkerRequired([]*config.Config{fallback}) {
			if err := ensureAgentService(runCtx, canonical, stdout, stderr); err != nil {
				failure := fmt.Errorf("cxx background worker service unavailable: %w", err)
				fmt.Fprintln(warnWriter(stderr), failure)
				repairErrors = append(repairErrors, failure)
			}
		}
		return errors.Join(repairErrors...)
	}
	// A legacy cdx/clx schedule reaches this path first. Collapse both old
	// markers/files into the one cxx schedule before any child tick can recurse.
	var errs []error
	if err := reconcileRunSchedule(runCtx, canonical, nightlyMaintenance(configs)); err != nil {
		failure := fmt.Errorf("reconcile cxx cron schedule: %w", err)
		fmt.Fprintln(warnWriter(stderr), failure)
		errs = append(errs, failure)
	}
	workerRequired := backgroundWorkerRequired(configs)
	ensureWorker := func() {
		// Service managers are not uniformly available in SSH/headless user
		// contexts. Keep the engine ticks running and surface the exact retry.
		// Engine auth rotation coverage must not depend on agent messaging being
		// enabled: detached native daemons write the same credential file. Ensure
		// it before the engine ticks so a failed auth tick cannot prevent healing.
		if err := ensureAgentService(runCtx, canonical, stdout, stderr); err != nil {
			failure := fmt.Errorf("cxx background worker service unavailable: %w", err)
			fmt.Fprintln(warnWriter(stderr), failure)
			errs = append(errs, failure)
		}
	}
	if workerRequired {
		ensureWorker()
	}
	if err := runEnabledTicks(runCtx, canonical, activeTickEngines(configs, engines, stdout), minimal, stdout, stderr); err != nil {
		errs = append(errs, err)
	}
	for _, cfg := range configs {
		// Orphaned native leaders count as running natives for housekeeping;
		// reap them first so a leftover can no longer defer it (grok only).
		if err := reapOrphans(runCtx, cfg, stdout); err != nil {
			errs = append(errs, fmt.Errorf("orphan reaper: %w", err))
		}
		if err := runHousekeeping(runCtx, cfg, stdout); err != nil {
			errs = append(errs, fmt.Errorf("session housekeeping: %w", err))
		}
	}
	// A child may have atomically replaced cxx. Reconcile the service using the
	// installed executable so a long-running worker picks up that release too.
	if workerRequired {
		ensureWorker()
	}
	if runtime.GOOS == "linux" {
		daemonCtx, daemonCancel := context.WithTimeout(runCtx, 30*time.Second)
		daemonCmd := exec.CommandContext(daemonCtx, canonical, "daemon", "reconcile")
		boundCommandChildren(daemonCmd)
		daemonCmd.Stdout, daemonCmd.Stderr = stdout, stderr
		if err := daemonCmd.Run(); err != nil {
			fmt.Fprintln(stderr, "optional host daemon:", err)
		}
		daemonCancel()
	}
	if err := runCtx.Err(); err != nil {
		errs = append(errs, err)
	}
	return errors.Join(errs...)
}

// maintenanceSummary is the coordinator's one closing cron.log line. Per-engine
// "cron: ok" lines describe only that engine's update tick; this line mirrors
// the outcome just recorded in ~/.cxx/maintenance.json for the whole run.
func maintenanceSummary(outcome string, finishErr error) string {
	if finishErr != nil {
		return fmt.Sprintf("maintenance: %s (state not recorded; error follows)", outcome)
	}
	if outcome == "ok" {
		return "maintenance: ok"
	}
	return fmt.Sprintf("maintenance: %s (error follows; retry scheduled)", outcome)
}

func defaultEnsureAgentService(ctx context.Context, canonical string, stdout, stderr io.Writer) error {
	// canonical is this build's own path. A development build (`go build` in a
	// scratch directory) would repoint the user's shared worker unit at itself
	// (feedback 3e2df8d1); leave the unit to the installed release instead.
	if !buildinfo.Release() {
		fmt.Fprintf(stderr, "cxx background worker: development build (version %q) leaves the shared cxx-agent service unchanged; run 'cxx agent service install' explicitly to point it at this binary\n", buildinfo.Version)
		return nil
	}
	serviceCtx, cancel := context.WithTimeout(ctx, 30*time.Second)
	defer cancel()
	cmd := exec.CommandContext(serviceCtx, canonical, "agent", "service", "install")
	boundCommandChildren(cmd)
	cmd.Stdout, cmd.Stderr = stdout, stderr
	return cmd.Run()
}

// nightlyMaintenance reports whether this host updates itself: the signed
// effective auto-update setting of any engine that is not suspended. Only such
// a host keeps a (nightly) maintenance line.
func nightlyMaintenance(configs []*config.Config) bool {
	for _, cfg := range configs {
		if cfg != nil && !cfg.EngineSuspended(cfg.Engine) && cfg.Wrapper.AutoUpdate {
			return true
		}
	}
	return false
}

// backgroundWorkerRequired ignores engines switched off fleet-wide: nothing
// may launch them, and the server stops baking their messaging block. The
// worker is never uninstalled here, so re-enabling needs no reinstall.
func backgroundWorkerRequired(configs []*config.Config) bool {
	for _, cfg := range configs {
		if cfg == nil || cfg.EngineSuspended(cfg.Engine) {
			continue
		}
		if cfg.Engine == config.EngineClaude || cfg.Engine == config.EngineCodex || cfg.AgentMessaging.Enabled {
			return true
		}
	}
	return false
}

// activeTickEngines drops engines whose own freshly fetched signed config says
// they are switched off fleet-wide. Suspension pauses maintenance (no CLI or
// wrapper update, no managed sync) without retiring anything: the config and
// alias were persisted by refreshAuthoritative and stay on disk, so turning
// the switch back on resumes the tick on the next run.
func activeTickEngines(configs []*config.Config, engines []string, w io.Writer) []string {
	suspended := map[string]bool{}
	for _, cfg := range configs {
		if cfg != nil && cfg.EngineSuspended(cfg.Engine) {
			suspended[cfg.Engine] = true
		}
	}
	active := make([]string, 0, len(engines))
	for _, engine := range engines {
		if suspended[engine] {
			if w != nil {
				fmt.Fprintf(w, "%s suspended fleet-wide; skipping maintenance tick\n", engine)
			}
			continue
		}
		active = append(active, engine)
	}
	return active
}

type concurrentSyncKey struct{}

// WithConcurrentSync carries an explicit operator override to engine ticks.
func WithConcurrentSync(ctx context.Context, enabled bool) context.Context {
	return context.WithValue(ctx, concurrentSyncKey{}, enabled)
}

func runEnabledTicks(ctx context.Context, canonical string, engines []string, minimal bool, stdout, stderr io.Writer) error {
	var errs []error
	for _, engine := range engines {
		args := []string{engine, "--cron", "run"}
		if (engine == "grok" || engine == "kimi") && ctx.Value(concurrentSyncKey{}) == true {
			args = append(args, "--allow-concurrent-sync")
		}
		if minimal {
			args = append(args, "--minimal")
		}
		env := setEnv(setEnv(os.Environ(), EngineOnlyEnv, "1"), CoordinatedEnv, "1")
		if err := runEngineTick(ctx, canonical, args, env, stdout, stderr); err != nil {
			errs = append(errs, fmt.Errorf("%s maintenance did not finish: %w", config.EngineLabel(engine), err))
		}
	}
	return errors.Join(errs...)
}

func defaultRunEngineTick(ctx context.Context, canonical string, args, env []string, stdout, stderr io.Writer) error {
	cmd := exec.CommandContext(ctx, canonical, args...)
	boundCommandChildren(cmd)
	cmd.Env = env
	cmd.Stdout = stdout
	cmd.Stderr = stderr
	return cmd.Run()
}

func IsEngineOnly() bool { return os.Getenv(EngineOnlyEnv) == "1" }

// refreshAuthoritative probes every engine before mutating anything. Only a
// verified 200 enables an engine and only an explicit engine_disabled response
// disables one; transport/auth/signature uncertainty preserves the old layout.
// A fleet-suspended engine still answers 200: its config and alias are
// persisted like any other, and run() skips only its tick.
func refreshAuthoritative(ctx context.Context, seed *config.Config, executable string, warn io.Writer) ([]*config.Config, []string, string, error) {
	return refreshAssignments(ctx, seed, executable, warn, false)
}

func refreshAssignments(ctx context.Context, seed *config.Config, executable string, warn io.Writer, strictCleanup bool) ([]*config.Config, []string, string, error) {
	if seed == nil {
		var err error
		seed, err = loadAnySeedConfig()
		if err != nil {
			return nil, nil, "", err
		}
	}
	fetched := make(map[string]*fleetconfig.Fetched, 3)
	var disabled []string
	probes := []string{config.EngineCodex, config.EngineClaude}
	if hasEngine(config.EnabledEngines(seed.Host, seed.Engine), config.EngineGrok) || grokConfigPresent() {
		probes = append(probes, config.EngineGrok)
	}
	if hasEngine(config.EnabledEngines(seed.Host, seed.Engine), config.EngineKimi) || kimiConfigPresent() {
		probes = append(probes, config.EngineKimi)
	}
	for index := 0; index < len(probes); index++ {
		engine := probes[index]
		item, err := fetchAuthoritative(ctx, seed, engine)
		if errors.Is(err, fleetconfig.ErrEngineDisabled) {
			disabled = append(disabled, engine)
			continue
		}
		if errors.Is(err, fleetconfig.ErrEngineSuspended) {
			// Defensive: suspension is specified as a 200 config. If a server
			// refuses it instead, leave this engine's config and alias exactly
			// as they are and run no tick for it — never treat it as removal.
			fmt.Fprintf(warnWriter(warn), "%s suspended fleet-wide; keeping its signed config and alias\n", engine)
			continue
		}
		if err != nil {
			return nil, nil, "", fmt.Errorf("authoritative %s engine probe: %w", engine, err)
		}
		if item == nil || item.Config == nil {
			return nil, nil, "", fmt.Errorf("authoritative %s engine probe returned an empty config", engine)
		}
		fetched[engine] = item
		// A fresh sibling config notices Grok enabled after an older install.
		if hasEngine(config.EnabledEngines(item.Config.Host, item.Config.Engine), config.EngineGrok) && !hasEngine(probes, config.EngineGrok) {
			probes = append(probes, config.EngineGrok)
		}
		if hasEngine(config.EnabledEngines(item.Config.Host, item.Config.Engine), config.EngineKimi) && !hasEngine(probes, config.EngineKimi) {
			probes = append(probes, config.EngineKimi)
		}

	}
	// Fleet-wide "destroy engine": act before anything is persisted, and treat
	// the destroyed engines like disabled ones for config/alias cleanup below.
	disabled = append(disabled, applyDestroyRequests(ctx, seed, fetched, executable, warn)...)
	configs := make([]*config.Config, 0, len(fetched))
	engines := make([]string, 0, len(fetched))
	for _, engine := range []string{config.EngineCodex, config.EngineClaude, config.EngineGrok, config.EngineKimi} {
		item := fetched[engine]
		if item == nil || item.Config == nil {
			continue
		}
		if item.Config.Host.ID != seed.Host.ID || item.Config.Host.FQDN != seed.Host.FQDN {
			return nil, nil, "", fmt.Errorf("authoritative %s config belongs to a different host", engine)
		}
		configs = append(configs, item.Config)
		engines = append(engines, engine)
	}
	// All probes and identity checks succeeded. Persist enabled configs before
	// adding aliases, then remove explicitly disabled config/alias state.
	for _, engine := range engines {
		if err := persistAuthoritative(ctx, fetched[engine]); err != nil {
			return nil, nil, "", fmt.Errorf("persist authoritative %s config: %w", engine, err)
		}
	}
	canonical, err := ensureEnabledAliases(ctx, executable, engines, configs)
	if err != nil {
		return nil, nil, "", err
	}
	// A cleanup failure for one disabled engine must not block the other,
	// still-enabled engine's maintenance (runEnabledTicks runs after this
	// function returns) — warn and retry on a later tick instead of aborting.
	var cleanupErrors []error
	for _, engine := range disabled {
		if err := layout.RemoveAlias(ctx, filepath.Dir(canonical), engine); err != nil {
			fmt.Fprintf(warnWriter(warn), "remove disabled %s alias: %v\n", engine, err)
			cleanupErrors = append(cleanupErrors, fmt.Errorf("remove disabled %s alias: %w", engine, err))
			continue
		}
		if err := removeEngineConfig(ctx, engine); err != nil {
			fmt.Fprintf(warnWriter(warn), "remove disabled %s config: %v\n", engine, err)
			cleanupErrors = append(cleanupErrors, fmt.Errorf("remove disabled %s config: %w", engine, err))
		}
	}
	// The aliases above live beside the artifact only. A host whose persona
	// links sit in another PATH directory (absolute links from a healed
	// transition shim, or a link written by hand) kept a stale cdx and never
	// got clx after an engine change. Converge every directory holding our
	// links; an unwritable one is left alone here and reported by doctor.
	if _, err := reconcilePersonaLinks(ctx, canonical, engines, disabled); err != nil {
		fmt.Fprintf(warnWriter(warn), "reconcile persona links: %v\n", err)
		cleanupErrors = append(cleanupErrors, fmt.Errorf("reconcile persona links: %w", err))
	}
	if strictCleanup {
		return configs, engines, canonical, errors.Join(cleanupErrors...)
	}
	return configs, engines, canonical, nil
}

// RefreshForUpdate shares cron's authoritative assignment reconciliation with
// explicit host updates. Cleanup failures make the explicit update incomplete;
// cron retains its best-effort cleanup so healthy engines still get their tick.
func RefreshForUpdate(ctx context.Context, seed *config.Config, executable string, output io.Writer) ([]*config.Config, error) {
	configs, _, _, err := refreshAssignments(ctx, seed, executable, output, true)
	return configs, err
}

func grokConfigPresent() bool {
	path, err := config.DefaultPathForEngine(config.EngineGrok)
	if err != nil {
		return false
	}
	_, err = os.Stat(path)
	return err == nil
}

func kimiConfigPresent() bool {
	path, err := config.DefaultPathForEngine(config.EngineKimi)
	if err != nil {
		return false
	}
	_, err = os.Stat(path)
	return err == nil
}

func hasEngine(engines []string, engine string) bool {
	for _, value := range engines {
		if value == engine {
			return true
		}
	}
	return false
}

func warnWriter(w io.Writer) io.Writer {
	if w == nil {
		return os.Stderr
	}
	return w
}

func ensureEnabledAliases(ctx context.Context, executable string, engines []string, configs []*config.Config) (string, error) {
	canonical, err := convergeAliases(ctx, executable, engines, configs)
	if err != nil {
		return canonical, err
	}
	// Cron is the only thing that runs on a host nobody logs into, so it is
	// also the only chance a legacy transition install gets to publish cxx
	// where PATH can find it.
	if _, pathErr := layout.EnsurePathVisible(ctx, executable); pathErr != nil {
		fmt.Fprintf(warnWriter(nil), "publish cxx on PATH: %v\n", pathErr)
	}
	return canonical, nil
}

func convergeAliases(ctx context.Context, executable string, engines []string, configs []*config.Config) (string, error) {
	for _, cfg := range configs {
		if cfg != nil && coreupdate.VerifyChecksum(executable, cfg.Wrapper.BinarySHA256) == nil {
			return layout.EnsureAliasesForSHA(ctx, executable, engines, cfg.Wrapper.BinarySHA256)
		}
	}
	// A rolling config refresh may advertise bytes newer than the running cxx.
	// The executable is nevertheless a trusted combined binary; let the child
	// tick update it after authoritative alias convergence.
	return layout.EnsureAliases(ctx, executable, engines)
}

func loadAnySeedConfig() (*config.Config, error) {
	pubkey, err := signing.PublicKey()
	if err != nil {
		return nil, err
	}
	return loadAnySeedConfigWithKey(pubkey)
}

// loadAnySeedConfigWithKey picks the seed the authoritative refresh fetches
// with. An expired config is accepted as a last resort: it is still signed, so
// its orchestrator credentials are authentic, and the refresh it seeds is
// exactly what replaces it. Without this, expiry would be unrecoverable — the
// self-heal path needs a seed and the only seed on the host is the expired one.
// The unexpired config of the sibling engine is always preferred, so the fallback
// is a second pass rather than first-match.
func loadAnySeedConfigWithKey(pubkey ed25519.PublicKey) (*config.Config, error) {
	var errs []error
	var expiredSeed *config.Config
	for _, engine := range []string{config.EngineCodex, config.EngineClaude, config.EngineGrok, config.EngineKimi} {
		path, pathErr := config.DefaultPathForEngine(engine)
		if pathErr != nil {
			errs = append(errs, pathErr)
			continue
		}
		cfg, loadErr := config.LoadForEngine(path, pubkey, false, engine)
		if loadErr == nil {
			return cfg, nil
		}
		var expired *config.ExpiredError
		if expiredSeed == nil && errors.As(loadErr, &expired) && expired.Config != nil {
			expiredSeed = expired.Config
		}
		errs = append(errs, loadErr)
	}
	if expiredSeed != nil {
		return expiredSeed, nil
	}
	return nil, fmt.Errorf("no usable signed cxx engine config found: %w", errors.Join(errs...))
}

func installUserCron(bin string, minute, hour int) error {
	cur, err := readCrontab()
	if err != nil {
		return err
	}
	body, _ := stripManagedBody(cur)
	home, err := os.UserHomeDir()
	if err != nil {
		return err
	}
	cdxPath, clxPath, err := resolveCronConfigPaths(home)
	if err != nil {
		return err
	}
	codexHome, err := resolveCronCodexHome(home)
	if err != nil {
		return err
	}
	ckxPath, kimiHome, err := resolveCronKimiPaths(home, cdxPath)
	if err != nil {
		return err
	}
	cgxPath, grokHome, err := resolveCronGrokPaths(home, cdxPath)
	if err != nil {
		return err
	}
	logFile := filepath.Join(home, ".cxx", "cron.log")
	if err := os.MkdirAll(filepath.Dir(logFile), 0o700); err != nil {
		return err
	}
	if body != "" && !strings.HasSuffix(body, "\n") {
		body += "\n"
	}
	body += buildCronLine(minute, hour, bin, logFile, map[string]string{
		"CDX_CONFIG_PATH": cdxPath,
		"CLX_CONFIG_PATH": clxPath,
		"CGX_CONFIG_PATH": cgxPath,
		"CODEX_HOME":      codexHome,
		"GROK_HOME":       grokHome,
		"CKX_CONFIG_PATH": ckxPath, "KIMI_CODE_HOME": kimiHome,
	}) + "\n"
	return writeCrontab(body)
}

// cronGOOS is runtime.GOOS; tests select the platform's schedule location.
var cronGOOS = runtime.GOOS

// callerCrontabOnly reports platforms whose schedule always lives in the
// calling account's crontab, root's included (under sudo, SUDO_USER's), never
// in /etc/cron.d. pfSense regenerates its system crontab, while FreeBSD cron
// keeps per-user spools across appliance config reloads. macOS cron reads no
// /etc/cron.d at all, so a root-owned cxx there would get no schedule.
func callerCrontabOnly() bool { return cronGOOS == "freebsd" || cronGOOS == "darwin" }

// reconcileSchedule installs the nightly maintenance line on an auto-update
// host and removes every managed maintenance line otherwise: a normal host runs
// nothing on its own (docs/host-runtime-policy.md).
func reconcileSchedule(ctx context.Context, canonical string, nightly bool) error {
	if !nightly {
		return layout.WithTargetLock(ctx, canonical, func() error {
			return removeSchedulesLocked(canonical, os.Geteuid() == 0 || passwordlessSudo())
		})
	}
	return layout.WithTargetLock(ctx, canonical, func() error {
		host, _ := os.Hostname()
		minute, hour := deterministicTime(host)
		if callerCrontabOnly() {
			return installUserCron(canonical, minute, hour)
		}
		if os.Geteuid() != 0 && canWriteBinary(canonical) {
			if err := installUserCron(canonical, minute, hour); err != nil {
				return err
			}
			var errs []error
			for _, path := range append([]string{systemCronPath}, legacySystemPaths...) {
				if err := removeOwnedSystemSchedule(path); err != nil {
					errs = append(errs, err)
				}
			}
			if cleanupErr := errors.Join(errs...); cleanupErr != nil {
				// Do not leave two daily coordinators when an old root-owned
				// schedule cannot be removed. Roll back the new user entry and
				// preserve the existing system schedule.
				return errors.Join(cleanupErr, stripUserManaged())
			}
			return nil
		}
		return reconcileSystemSchedule(canonical, minute, hour)
	})
}

func reconcileSystemSchedule(canonical string, minute, hour int) error {
	if err := installSystemSchedule(canonical, minute, hour); err != nil {
		return err
	}
	rollbackUsers, cleanupErr := reconcileUserSchedules(canonical)
	if cleanupErr != nil {
		// User cleanup is transactional internally. The new system entry must
		// not survive if any owner could not be inspected or reconciled.
		return errors.Join(cleanupErr, removeSystemSchedule(systemCronPath))
	}
	if rollbackUsers == nil {
		rollbackUsers = func() error { return nil }
	}
	if cleanupErr = removeLegacySchedules(); cleanupErr != nil {
		// A later legacy-file failure restores every user crontab byte-for-byte
		// before removing the new host-wide entry.
		return errors.Join(cleanupErr, rollbackUsers(), removeSystemSchedule(systemCronPath))
	}
	return nil
}

func installSystemCron(bin string, minute, hour int) error {
	privileged := os.Geteuid() != 0
	if privileged && !passwordlessSudo() {
		return fmt.Errorf("cxx at %s is not writable and passwordless sudo is unavailable", bin)
	}
	identity, err := resolveCronIdentity()
	if err != nil {
		return err
	}
	if err := ensureCronLog(identity.logFile, identity.home); err != nil {
		return fmt.Errorf("prepare cxx cron log: %w", err)
	}
	body := buildSystemCronBody(bin, identity.cdxPath, identity.clxPath, identity.logFile, identity.userName, identity.home, identity.codexHome, minute, hour)
	return writeManagedFileAtomic(systemCronPath, []byte(body), privileged)
}

type systemCronIdentity struct {
	userName  string
	home      string
	codexHome string
	cdxPath   string
	clxPath   string
	logFile   string
}

func resolveSystemCronIdentity() (systemCronIdentity, error) {
	userName, home := installUserContext()
	cdxPath, clxPath, err := resolveCronConfigPaths(home)
	if err != nil {
		return systemCronIdentity{}, err
	}
	home = inferConfigHome(home, cdxPath, clxPath)
	if _, _, err := resolveCronKimiPaths(home, cdxPath); err != nil {
		return systemCronIdentity{}, err
	}
	if _, _, err := resolveCronGrokPaths(home, cdxPath); err != nil {
		return systemCronIdentity{}, err
	}
	codexHome, err := resolveCronCodexHome(home)
	if err != nil {
		return systemCronIdentity{}, err
	}
	userName = inferHomeOwner(userName, home)
	if strings.TrimSpace(userName) == "" {
		userName = "root"
	}
	logFile := filepath.Join(home, ".cxx", "cron.log")
	return systemCronIdentity{
		userName:  userName,
		home:      home,
		codexHome: codexHome,
		cdxPath:   cdxPath,
		clxPath:   clxPath,
		logFile:   logFile,
	}, nil
}

func buildSystemCronBody(bin, cdxPath, clxPath, logFile, userName, home, codexHome string, minute, hour int) string {
	if strings.TrimSpace(userName) == "" {
		userName = "root"
	}
	// Assign through the shell, whose quoting handles embedded quote characters;
	// cron's environment-line parser is not a shell parser. Escape percent only
	// after constructing the command, since cron processes it before /bin/sh.
	ckxPath, kimiHome, _ := resolveCronKimiPaths(home, cdxPath)
	cgxPath, grokHome, _ := resolveCronGrokPaths(home, cdxPath)
	command := fmt.Sprintf("CODEX_HOME=%s GROK_HOME=%s KIMI_CODE_HOME=%s %s cron run --due >> %s 2>&1", shellEscape(codexHome), shellEscape(grokHome), shellEscape(kimiHome), shellEscape(bin), shellEscape(logFile))
	command = strings.ReplaceAll(command, "%", `\%`)
	return fmt.Sprintf(`# cxx-managed-cron - host-wide wrapper and engine maintenance. Do not edit by hand.
SHELL=/bin/sh
PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
HOME=%s
CDX_CONFIG_PATH=%s
CLX_CONFIG_PATH=%s
CGX_CONFIG_PATH=%s
CKX_CONFIG_PATH=%s
%s %s %s
`, shellEscape(home), shellEscape(cdxPath), shellEscape(clxPath), shellEscape(cgxPath), shellEscape(ckxPath), cronSchedule(minute, hour), userName, command)
}

func resolveCronGrokPaths(home, cdxPath string) (string, string, error) {
	path := strings.TrimSpace(os.Getenv("CGX_CONFIG_PATH"))
	if path == "" {
		path = filepath.Join(filepath.Dir(cdxPath), "cgx.json")
	}
	nativeHome := strings.TrimSpace(os.Getenv("GROK_HOME"))
	if nativeHome == "" {
		nativeHome = filepath.Join(home, ".grok")
	}
	if !filepath.IsAbs(path) || !filepath.IsAbs(nativeHome) || strings.ContainsAny(path+nativeHome, "\x00\r\n") {
		return "", "", errors.New("cron Grok paths must be absolute and contain no control characters")
	}
	return path, nativeHome, nil
}

func resolveCronKimiPaths(home, cdxPath string) (string, string, error) {
	path := strings.TrimSpace(os.Getenv("CKX_CONFIG_PATH"))
	if path == "" {
		path = filepath.Join(filepath.Dir(cdxPath), "ckx.json")
	}
	nativeHome := strings.TrimSpace(os.Getenv("KIMI_CODE_HOME"))
	if nativeHome == "" {
		nativeHome = filepath.Join(home, ".kimi-code")
	}
	if !filepath.IsAbs(path) || !filepath.IsAbs(nativeHome) || strings.ContainsAny(path+nativeHome, "\x00\r\n") {
		return "", "", errors.New("cron Kimi paths must be absolute and contain no control characters")
	}
	return path, nativeHome, nil
}

func resolveCronCodexHome(home string) (string, error) {
	configured := strings.TrimSpace(os.Getenv("CODEX_HOME"))
	if configured == "" {
		configured = filepath.Join(home, ".codex")
	}
	resolved, err := filepath.Abs(configured)
	if err != nil {
		return "", fmt.Errorf("resolve cron CODEX_HOME: %w", err)
	}
	if strings.ContainsAny(resolved, "\x00\r\n") {
		return "", errors.New("cron CODEX_HOME contains an invalid character")
	}
	return resolved, nil
}

func resolveCronConfigPaths(home string) (string, string, error) {
	cdxOverride := strings.TrimSpace(os.Getenv("CDX_CONFIG_PATH"))
	clxOverride := strings.TrimSpace(os.Getenv("CLX_CONFIG_PATH"))
	for _, key := range []string{"CGX_CONFIG_PATH", "CKX_CONFIG_PATH"} {
		if grokOverride := strings.TrimSpace(os.Getenv(key)); grokOverride != "" {
			if cdxOverride == "" {
				cdxOverride = filepath.Join(filepath.Dir(grokOverride), "cdx.json")
			}
			if clxOverride == "" {
				clxOverride = filepath.Join(filepath.Dir(grokOverride), "clx.json")
			}
		}
	}
	if cdxOverride != "" && clxOverride == "" {
		clxOverride = filepath.Join(filepath.Dir(cdxOverride), "clx.json")
	}
	if clxOverride != "" && cdxOverride == "" {
		cdxOverride = filepath.Join(filepath.Dir(clxOverride), "cdx.json")
	}
	if cdxOverride == "" {
		if xdg := strings.TrimSpace(os.Getenv("XDG_CONFIG_HOME")); xdg != "" {
			cdxOverride = filepath.Join(xdg, "codex-orchestrator", "cdx.json")
		} else {
			cdxOverride = filepath.Join(home, ".config", "codex-orchestrator", "cdx.json")
		}
	}
	if clxOverride == "" {
		if xdg := strings.TrimSpace(os.Getenv("XDG_CONFIG_HOME")); xdg != "" {
			clxOverride = filepath.Join(xdg, "codex-orchestrator", "clx.json")
		} else {
			clxOverride = filepath.Join(home, ".config", "codex-orchestrator", "clx.json")
		}
	}
	if !filepath.IsAbs(cdxOverride) || !filepath.IsAbs(clxOverride) {
		return "", "", errors.New("cron config paths must be absolute")
	}
	if strings.ContainsAny(cdxOverride+clxOverride, "\x00\r\n") {
		return "", "", errors.New("cron config paths contain an invalid character")
	}
	return cdxOverride, clxOverride, nil
}

func inferConfigHome(fallback string, paths ...string) string {
	for _, path := range paths {
		dir := filepath.Dir(path)
		if filepath.Base(dir) == "codex-orchestrator" && filepath.Base(filepath.Dir(dir)) == ".config" {
			return filepath.Dir(filepath.Dir(dir))
		}
	}
	return fallback
}

// inferHomeOwner names the account a root-written host-wide line runs as: the
// owner of the home it uses. A line whose user differs from its HOME's owner
// made root recreate root-owned files in another user's home every night
// (feedback d7db6710).
func inferHomeOwner(fallback, home string) string {
	if os.Geteuid() != 0 {
		return fallback
	}
	if info, err := os.Stat(home); err == nil {
		if st, ok := info.Sys().(*posix.Stat_t); ok {
			if u, lookupErr := user.LookupId(fmt.Sprintf("%d", st.Uid)); lookupErr == nil {
				return u.Username
			}
		}
	}
	return fallback
}

func ensureCronLog(logFile, home string) error {
	dir := filepath.Dir(logFile)
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return err
	}
	f, err := os.OpenFile(logFile, os.O_CREATE|os.O_APPEND|os.O_WRONLY, 0o644)
	if err != nil {
		return err
	}
	if err := f.Close(); err != nil {
		return err
	}
	if err := os.Chmod(logFile, 0o644); err != nil {
		return err
	}
	if os.Geteuid() == 0 {
		if info, err := os.Stat(home); err == nil {
			if st, ok := info.Sys().(*posix.Stat_t); ok {
				_ = os.Chown(dir, int(st.Uid), int(st.Gid))
				_ = os.Chown(logFile, int(st.Uid), int(st.Gid))
			}
		}
	}
	return nil
}

// rootEnrolled reports whether root has its own enrolled engine config. On such
// a host the host-wide schedule belongs to root whoever ran sudo, so its
// identity no longer depends on who invoked the command last (feedback d7db6710).
var rootEnrolled = func() bool {
	if os.Geteuid() != 0 {
		return false
	}
	root, err := user.LookupId("0")
	if err != nil {
		return false
	}
	for _, name := range []string{"cdx.json", "clx.json", "cgx.json", "ckx.json"} {
		if _, err := os.Stat(filepath.Join(root.HomeDir, ".config", "codex-orchestrator", name)); err == nil {
			return true
		}
	}
	return false
}

func installUserContext() (string, string) {
	if rootEnrolled() {
		if u, err := user.LookupId("0"); err == nil {
			return u.Username, u.HomeDir
		}
	}
	if sudoUser := strings.TrimSpace(os.Getenv("SUDO_USER")); sudoUser != "" && sudoUser != "root" {
		if u, err := user.Lookup(sudoUser); err == nil {
			return u.Username, u.HomeDir
		}
	}
	if u, err := user.Current(); err == nil {
		return u.Username, u.HomeDir
	}
	home, _ := os.UserHomeDir()
	return "", home
}

func buildCronLine(minute, hour int, bin, logFile string, environment map[string]string) string {
	assignments := []string{cronPATHEnv}
	for _, key := range []string{"CDX_CONFIG_PATH", "CLX_CONFIG_PATH", "CODEX_HOME"} {
		if value, ok := environment[key]; ok {
			assignments = append(assignments, key+"="+shellEscape(value))
		}
	}
	cmd := fmt.Sprintf("%s %s cron run --due >> %s 2>&1", strings.Join(assignments, " "), shellEscape(bin), shellEscape(logFile))
	cmd = strings.ReplaceAll(cmd, "%", `\%`)
	return fmt.Sprintf("%s %s %s", cronSchedule(minute, hour), cmd, Marker)
}

func isManagedCrontabLine(line string) bool {
	trimmed := strings.TrimSpace(line)
	for _, marker := range append([]string{Marker}, legacyMarkers...) {
		if strings.HasSuffix(trimmed, marker) {
			return true
		}
	}
	return false
}

// stripManagedBody removes only marker-owned cron lines and preserves every
// other byte, including comments, blank lines, and a missing final newline.
func stripManagedBody(body string) (string, bool) {
	var kept strings.Builder
	changed := false
	for len(body) > 0 {
		line := body
		body = ""
		if newline := strings.IndexByte(line, '\n'); newline >= 0 {
			body = line[newline+1:]
			line = line[:newline+1]
		}
		if isManagedCrontabLine(line) {
			changed = true
			continue
		}
		kept.WriteString(line)
	}
	return kept.String(), changed
}

// reconcileManagedUserCrontabs transactionally removes every cxx/cdx/clx
// marker from all discovered per-user crontabs. Discovery includes standard
// cron spool owners plus root/current/sudo/config-owner safeguards. The one
// exception is another account's own private install (privateInstallSchedule):
// the host-wide line maintains only the configs of its single cron identity,
// so removing that account's line would leave its install unmaintained
// (feedback 64e69d0d). canonical is the binary of the reconciling install.
func reconcileManagedUserCrontabs(canonical string) (userCrontabRollback, error) {
	users, err := discoverCrontabOwners()
	if err != nil {
		return nil, err
	}
	coveredUser := ""
	if identity, identityErr := resolveCronIdentity(); identityErr == nil {
		coveredUser = identity.userName
	}
	changes := make([]userCrontabChange, 0, len(users))
	for _, userName := range users {
		original, readErr := readUserCrontab(userName)
		if errors.Is(readErr, errCrontabUserUnknown) {
			fmt.Fprintf(os.Stderr, "cxx cron: skipping crontab of deleted user %s: %v\n", userName, readErr)
			continue
		}
		if readErr != nil {
			rollbackErr := restoreUserCrontabs(changes)
			return nil, errors.Join(fmt.Errorf("read managed crontab for %s: %w", userName, readErr), rollbackErr)
		}
		updated, changed := stripManagedBodyKeeping(original, func(line string) bool {
			return privateInstallSchedule(userName, line, canonical, coveredUser)
		})
		if !changed {
			continue
		}
		// Include this user before writing: crontab implementations may replace
		// the spool file and still report a later failure.
		changes = append(changes, userCrontabChange{user: userName, original: original})
		if writeErr := writeUserCrontab(userName, updated); writeErr != nil {
			rollbackErr := restoreUserCrontabs(changes)
			return nil, errors.Join(fmt.Errorf("write managed crontab for %s: %w", userName, writeErr), rollbackErr)
		}
	}
	return func() error { return restoreUserCrontabs(changes) }, nil
}

// stripManagedBodyKeeping is stripManagedBody except that the first managed
// line keep accepts survives; every further managed line is still removed, so
// an account never keeps more than one maintenance line.
func stripManagedBodyKeeping(body string, keep func(line string) bool) (string, bool) {
	var kept strings.Builder
	changed, retained := false, false
	for len(body) > 0 {
		line := body
		body = ""
		if newline := strings.IndexByte(line, '\n'); newline >= 0 {
			body = line[newline+1:]
			line = line[:newline+1]
		}
		if isManagedCrontabLine(line) {
			if !retained && keep != nil && keep(line) {
				retained = true
				kept.WriteString(line)
				continue
			}
			changed = true
			continue
		}
		kept.WriteString(line)
	}
	return kept.String(), changed
}

var statCronBinary = os.Stat

// privateInstallSchedule reports whether a managed user crontab line belongs
// to that account's own private cxx install, which the host-wide schedule does
// not maintain. It keeps the line only when all of these hold:
//   - it carries the current cxx marker (legacy cdx/clx lines always go) and a
//     nightly "M H * * *" schedule (legacy 15-minute lines always go);
//   - the account is neither root nor the host-wide line's cron identity,
//     whose configs the host-wide line already maintains;
//   - its command is "<bin> cron run --due", bin is not the reconciling
//     install's binary and is an existing regular file owned by that account;
//   - at least one config the line points at (CDX/CLX_CONFIG_PATH or the
//     sibling cgx.json) exists.
//
// Anything it cannot attribute is removed, as before.
func privateInstallSchedule(userName, line, canonical, coveredUser string) bool {
	trimmed := strings.TrimSpace(line)
	if !strings.HasSuffix(trimmed, Marker) || userName == "" || userName == "root" || userName == coveredUser {
		return false
	}
	fields := strings.Fields(trimmed)
	if len(fields) < 6 || !cronNumber(fields[0], 59) || !cronNumber(fields[1], 23) ||
		fields[2] != "*" || fields[3] != "*" || fields[4] != "*" {
		return false
	}
	rest := strings.TrimSpace(strings.TrimSuffix(trimmed, Marker))
	for i := 0; i < 5; i++ {
		rest = strings.TrimSpace(rest)
		if cut := strings.IndexAny(rest, " \t"); cut >= 0 {
			rest = rest[cut:]
		}
	}
	tokens, ok := shellTokens(strings.ReplaceAll(rest, `\%`, "%"))
	if !ok {
		return false
	}
	env := map[string]string{}
	idx := 0
	for ; idx < len(tokens); idx++ {
		key, value, isAssign := strings.Cut(tokens[idx], "=")
		if !isAssign || key == "" || strings.ContainsAny(key, "/'") {
			break
		}
		env[key] = value
	}
	if idx+3 >= len(tokens) || tokens[idx+1] != "cron" || tokens[idx+2] != "run" || tokens[idx+3] != "--due" {
		return false
	}
	bin := tokens[idx]
	if !filepath.IsAbs(bin) || sameFile(bin, canonical) {
		return false
	}
	account, err := lookupCrontabUser(userName)
	if err != nil || account.Uid == "0" {
		return false
	}
	info, err := statCronBinary(bin)
	if err != nil || !info.Mode().IsRegular() {
		return false
	}
	st, ok := info.Sys().(*posix.Stat_t)
	if !ok || fmt.Sprintf("%d", st.Uid) != account.Uid {
		return false
	}
	var configs []string
	for _, key := range []string{"CDX_CONFIG_PATH", "CLX_CONFIG_PATH", "CGX_CONFIG_PATH", "CKX_CONFIG_PATH"} {
		if path := env[key]; filepath.IsAbs(path) {
			configs = append(configs, path, filepath.Join(filepath.Dir(path), "cgx.json"), filepath.Join(filepath.Dir(path), "ckx.json"))
		}
	}
	for _, path := range configs {
		if _, err := statCronBinary(path); err == nil {
			fmt.Fprintf(os.Stderr, "cxx cron: keeping %s's schedule for its private install %s\n", userName, bin)
			return true
		}
	}
	return false
}

func cronNumber(field string, max int) bool {
	if field == "" || len(field) > 2 {
		return false
	}
	n := 0
	for _, r := range field {
		if r < '0' || r > '9' {
			return false
		}
		n = n*10 + int(r-'0')
	}
	return n <= max
}

func sameFile(a, b string) bool {
	if a == b {
		return true
	}
	if b == "" {
		return false
	}
	ra, errA := filepath.EvalSymlinks(a)
	rb, errB := filepath.EvalSymlinks(b)
	return errA == nil && errB == nil && ra == rb
}

// shellTokens splits the POSIX-sh subset buildCronLine emits: whitespace
// separated words with single-quoted segments, including the quote-backslash-quote escape.
func shellTokens(s string) ([]string, bool) {
	var tokens []string
	var cur strings.Builder
	inWord, quoted := false, false
	for i := 0; i < len(s); i++ {
		c := s[i]
		switch {
		case quoted:
			if c == '\'' {
				quoted = false
			} else {
				cur.WriteByte(c)
			}
		case c == '\'':
			quoted, inWord = true, true
		case c == '\\' && i+1 < len(s):
			i++
			cur.WriteByte(s[i])
			inWord = true
		case c == ' ' || c == '\t':
			if inWord {
				tokens = append(tokens, cur.String())
				cur.Reset()
				inWord = false
			}
		default:
			cur.WriteByte(c)
			inWord = true
		}
	}
	if quoted {
		return nil, false
	}
	if inWord {
		tokens = append(tokens, cur.String())
	}
	return tokens, true
}

func restoreUserCrontabs(changes []userCrontabChange) error {
	var errs []error
	for i := len(changes) - 1; i >= 0; i-- {
		change := changes[i]
		if err := writeUserCrontab(change.user, change.original); err != nil {
			errs = append(errs, fmt.Errorf("restore crontab for %s: %w", change.user, err))
		}
	}
	return errors.Join(errs...)
}

func discoverManagedCrontabOwners() ([]string, error) {
	seen := map[string]struct{}{}
	addValidated := func(candidate string, required bool) error {
		candidate = strings.TrimSpace(candidate)
		if !validCrontabOwnerName(candidate) {
			if required {
				return fmt.Errorf("invalid crontab owner %q", candidate)
			}
			return nil
		}
		u, err := lookupCrontabUser(candidate)
		if err != nil {
			if required {
				return fmt.Errorf("resolve crontab owner %q: %w", candidate, err)
			}
			return nil
		}
		name := strings.TrimSpace(u.Username)
		if name == "" || strings.ContainsAny(name, "/\x00\r\n") || strings.HasPrefix(name, "-") {
			return fmt.Errorf("resolved invalid crontab owner %q", name)
		}
		seen[name] = struct{}{}
		return nil
	}

	for _, dir := range userCrontabSpoolDirs {
		entries, err := listCrontabSpool(dir)
		if err != nil {
			return nil, fmt.Errorf("list crontab spool %s: %w", dir, err)
		}
		for _, entry := range entries {
			if validCrontabOwnerName(entry) {
				// Protected spool filenames are authoritative account identities.
				// Static CGO-free builds cannot resolve NSS/SSSD-only users through
				// os/user, but crontab -u and the system cron daemon can.
				seen[entry] = struct{}{}
			}
		}
	}

	identity, err := resolveCronIdentity()
	if err != nil {
		return nil, fmt.Errorf("resolve system cron owner: %w", err)
	}
	if err := addValidated(identity.userName, true); err != nil {
		return nil, err
	}
	if current, currentErr := currentCrontabUser(); currentErr == nil {
		if err := addValidated(current.Username, true); err != nil {
			return nil, err
		}
	}
	if sudoUser := strings.TrimSpace(os.Getenv("SUDO_USER")); sudoUser != "" && sudoUser != "root" {
		if err := addValidated(sudoUser, false); err != nil {
			return nil, err
		}
	}
	if err := addValidated("root", true); err != nil {
		return nil, err
	}

	users := make([]string, 0, len(seen))
	for userName := range seen {
		users = append(users, userName)
	}
	sort.Strings(users)
	return users, nil
}

func validCrontabOwnerName(candidate string) bool {
	return candidate != "" &&
		!strings.ContainsAny(candidate, " \t/\x00\r\n") &&
		!strings.HasPrefix(candidate, "-") &&
		!strings.HasPrefix(candidate, ".")
}

func listCrontabSpool(path string) ([]string, error) {
	entries, err := os.ReadDir(path)
	if err == nil {
		names := make([]string, 0, len(entries))
		for _, entry := range entries {
			if entry.IsDir() || entry.Type()&os.ModeSymlink != 0 {
				continue
			}
			names = append(names, entry.Name())
		}
		return names, nil
	}
	if errors.Is(err, os.ErrNotExist) {
		return nil, nil
	}
	if os.Geteuid() == 0 {
		return nil, err
	}
	// A sudo-backed system install cannot normally read protected cron spools
	// directly. Probe optional directories first, then list names only; every
	// candidate is validated through os/user before it reaches crontab -u.
	if out, testErr := runCronSudo("test", "-d", path); testErr != nil {
		if strings.TrimSpace(string(out)) == "" {
			return nil, nil
		}
		return nil, fmt.Errorf("privileged spool probe: %w: %s", testErr, strings.TrimSpace(string(out)))
	}
	out, err := runCronSudo("ls", "-1A", "--", path)
	if err != nil {
		return nil, fmt.Errorf("privileged spool list: %w: %s", err, strings.TrimSpace(string(out)))
	}
	var names []string
	for _, name := range strings.Split(string(out), "\n") {
		if name != "" {
			names = append(names, name)
		}
	}
	return names, nil
}

func stripUserManaged() error {
	cur, err := readCrontab()
	if err != nil {
		return err
	}
	body, changed := stripManagedBody(cur)
	if !changed {
		return nil
	}
	return writeCrontab(body)
}

func readCrontab() (string, error) {
	cmd, cancel := boundedCronCommand("crontab", crontabArgs("-l")...)
	defer cancel()
	cmd.Env = setEnv(setEnv(os.Environ(), "LC_ALL", "C"), "LANG", "C")
	out, err := cmd.CombinedOutput()
	if err != nil {
		var exitErr *exec.ExitError
		if errors.As(err, &exitErr) && exitErr.ExitCode() == 1 && strings.Contains(strings.ToLower(string(out)), "no crontab for") {
			return "", nil
		}
		return "", fmt.Errorf("read crontab: %w: %s", err, strings.TrimSpace(string(out)))
	}
	return string(out), nil
}

func writeCrontab(body string) error {
	cmd, cancel := boundedCronCommand("crontab", crontabArgs("-")...)
	defer cancel()
	cmd.Stdin = strings.NewReader(body)
	cmd.Stderr = os.Stderr
	return cmd.Run()
}

func readCrontabForUser(userName string) (string, error) {
	cmd, cancel := crontabCommandForUser(userName, "-l")
	defer cancel()
	out, err := cmd.CombinedOutput()
	if err == nil {
		return string(out), nil
	}
	var exitErr *exec.ExitError
	if errors.As(err, &exitErr) && exitErr.ExitCode() == 1 && strings.Contains(strings.ToLower(string(out)), "no crontab for") {
		return "", nil
	}
	if text := strings.ToLower(string(out)); strings.Contains(text, "unknown") && strings.Contains(text, "user") {
		return "", fmt.Errorf("%w: %s", errCrontabUserUnknown, strings.TrimSpace(string(out)))
	}
	return "", fmt.Errorf("%w: %s", err, strings.TrimSpace(string(out)))
}

// errCrontabUserUnknown marks a spool file left behind by a deleted account
// (crontab: user X unknown). It holds no cxx line anyone can run, so
// reconciliation skips it instead of aborting (feedback d9e0124c).
var errCrontabUserUnknown = errors.New("crontab owner no longer exists")

func writeCrontabForUser(userName, body string) error {
	cmd, cancel := crontabCommandForUser(userName, "-")
	defer cancel()
	cmd.Stdin = strings.NewReader(body)
	out, err := cmd.CombinedOutput()
	if err != nil {
		return fmt.Errorf("%w: %s", err, strings.TrimSpace(string(out)))
	}
	return nil
}

func crontabCommandForUser(userName string, args ...string) (*exec.Cmd, context.CancelFunc) {
	name, commandArgs := crontabCommandSpecFor(os.Geteuid(), userName, args...)
	cmd, cancel := boundedCronCommand(name, commandArgs...)
	cmd.Env = setEnv(setEnv(os.Environ(), "LC_ALL", "C"), "LANG", "C")
	return cmd, cancel
}

func boundedCronCommand(name string, args ...string) (*exec.Cmd, context.CancelFunc) {
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	cmd := exec.CommandContext(ctx, name, args...)
	boundCommandChildren(cmd)
	return cmd, cancel
}

func crontabCommandSpecFor(euid int, userName string, args ...string) (string, []string) {
	crontabArgs := append([]string{"-u", userName}, args...)
	if euid == 0 {
		return "crontab", crontabArgs
	}
	return "sudo", append([]string{"-n", "crontab"}, crontabArgs...)
}

// crontabArgs keeps user-crontab cleanup attached to the install user when
// cxx is invoked via sudo. Without -u, a direct-root install would write the
// shared /etc/cron.d entry but inspect root's crontab, leaving the caller's
// legacy cdx/clx entry active beside it.
func crontabArgs(args ...string) []string {
	return crontabArgsFor(os.Geteuid(), os.Getenv("SUDO_USER"), args...)
}

func crontabArgsFor(euid int, sudoUser string, args ...string) []string {
	sudoUser = strings.TrimSpace(sudoUser)
	if euid == 0 && sudoUser != "" && sudoUser != "root" {
		return append([]string{"-u", sudoUser}, args...)
	}
	return args
}

func removeLegacySystemSchedules() error {
	var errs []error
	for _, path := range legacySystemPaths {
		if err := removeSystemFile(path); err != nil {
			errs = append(errs, err)
		}
	}
	return errors.Join(errs...)
}

// removeOwnedSystemSchedule removes a host-wide schedule unless a non-root
// caller would displace another account's job: a private install updated as
// chris must not delete the root-enrolled /etc/cron.d line, whose run
// maintains root's configs, not chris's. Only root decides about another
// account's host-wide schedule.
func removeOwnedSystemSchedule(path string) error {
	if owner, foreign := foreignSystemSchedule(path); foreign {
		fmt.Fprintf(os.Stderr, "cron: keeping %s, it runs as %s, not this account\n", path, owner)
		return nil
	}
	return removeSystemSchedule(path)
}

var effectiveUID = os.Geteuid

// foreignSystemSchedule reports the cron user of a host-wide schedule when it
// is not the calling account. An unreadable file or an unknown caller counts
// as foreign, so a non-root run keeps what it cannot attribute.
func foreignSystemSchedule(path string) (string, bool) {
	if effectiveUID() == 0 {
		return "", false
	}
	data, err := os.ReadFile(path)
	if errors.Is(err, os.ErrNotExist) {
		return "", false
	}
	if err != nil {
		return "unknown", true
	}
	owner := systemScheduleUser(string(data))
	if owner == "" {
		return "", false
	}
	current, err := currentCrontabUser()
	if err != nil {
		return owner, true
	}
	return owner, owner != current.Username
}

// systemScheduleUser returns the user field of the first job line of an
// /etc/cron.d file ("m h dom mon dow user cmd" or "@nickname user cmd").
func systemScheduleUser(body string) string {
	for _, line := range strings.Split(body, "\n") {
		fields := strings.Fields(line)
		if len(fields) == 0 || strings.HasPrefix(fields[0], "#") || strings.Contains(fields[0], "=") {
			continue
		}
		if strings.HasPrefix(fields[0], "@") {
			if len(fields) >= 3 {
				return fields[1]
			}
			continue
		}
		if len(fields) >= 7 {
			return fields[5]
		}
	}
	return ""
}

func removeSystemFile(path string) error {
	if _, err := os.Lstat(path); errors.Is(err, os.ErrNotExist) {
		return nil
	}
	if err := os.Remove(path); err == nil || errors.Is(err, os.ErrNotExist) {
		return nil
	}
	if !passwordlessSudo() {
		return fmt.Errorf("remove %s: passwordless sudo unavailable", path)
	}
	out, err := runCronSudo("rm", "-f", path)
	if err != nil {
		return fmt.Errorf("remove %s: %w: %s", path, err, strings.TrimSpace(string(out)))
	}
	return nil
}

func passwordlessSudo() bool {
	if _, err := exec.LookPath("sudo"); err != nil {
		return false
	}
	cmd, cancel := boundedCronCommand("sudo", "-n", "true")
	defer cancel()
	return cmd.Run() == nil
}

var runCronSudo = func(args ...string) ([]byte, error) {
	cmd, cancel := boundedCronCommand("sudo", append([]string{"-n"}, args...)...)
	defer cancel()
	return cmd.CombinedOutput()
}

func writeManagedFileAtomic(path string, body []byte, privileged bool) error {
	if info, err := os.Lstat(path); err == nil && info.IsDir() {
		return fmt.Errorf("managed cron path %s is a directory", path)
	} else if err != nil && !errors.Is(err, os.ErrNotExist) {
		return err
	}
	if !privileged {
		f, err := os.CreateTemp(filepath.Dir(path), ".cxx-managed-cron-*.new")
		if err != nil {
			return err
		}
		tmp := f.Name()
		defer os.Remove(tmp)
		if err := f.Chmod(0o644); err != nil {
			_ = f.Close()
			return err
		}
		if _, err := f.Write(body); err != nil {
			_ = f.Close()
			return err
		}
		if err := f.Sync(); err != nil {
			_ = f.Close()
			return err
		}
		if err := f.Close(); err != nil {
			return err
		}
		return os.Rename(tmp, path)
	}
	local, err := os.CreateTemp("", "cxx-managed-cron-*.new")
	if err != nil {
		return err
	}
	localPath := local.Name()
	defer os.Remove(localPath)
	if _, err := local.Write(body); err != nil {
		_ = local.Close()
		return err
	}
	if err := local.Close(); err != nil {
		return err
	}
	var nonce [16]byte
	if _, err := rand.Read(nonce[:]); err != nil {
		return err
	}
	stage := filepath.Join(filepath.Dir(path), "."+filepath.Base(path)+".new-"+hex.EncodeToString(nonce[:]))
	out, err := runCronSudo("install", "-m", "0644", localPath, stage)
	if err != nil {
		return fmt.Errorf("stage %s: %w: %s", path, err, strings.TrimSpace(string(out)))
	}
	defer runCronSudo("rm", "-f", stage)
	mvArgs := []string{"mv", "-f"}
	if runtime.GOOS == "linux" {
		mvArgs = append(mvArgs, "-T")
	}
	mvArgs = append(mvArgs, stage, path)
	out, err = runCronSudo(mvArgs...)
	if err != nil {
		return fmt.Errorf("atomically replace %s: %w: %s", path, err, strings.TrimSpace(string(out)))
	}
	return nil
}

func shellEscape(s string) string {
	return "'" + strings.ReplaceAll(s, "'", `'\''`) + "'"
}

// deterministicTime places a host's nightly maintenance run at a stable minute
// between 02:00 and 04:59 local time, so the fleet does not update at once.
// Maintenance runs only nightly and only on auto-update hosts; everything else
// happens when the user runs a wrapper (docs/host-runtime-policy.md).
func deterministicTime(host string) (int, int) {
	if host == "" {
		host = "unknown"
	}
	var sum uint32
	for _, b := range []byte(host) {
		sum = sum*33 + uint32(b)
	}
	slot := int(sum % 180)
	return slot % 60, 2 + slot/60
}

func cronSchedule(minute, hour int) string {
	return fmt.Sprintf("%d %d * * *", (minute%60+60)%60, (hour%24+24)%24)
}

func setEnv(env []string, key, value string) []string {
	prefix := key + "="
	for i, item := range env {
		if strings.HasPrefix(item, prefix) {
			env[i] = prefix + value
			return env
		}
	}
	return append(env, prefix+value)
}
