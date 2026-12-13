package main

import (
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"strings"
	"time"

	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/agentquiet"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/communicator"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/config"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/fleetconfig"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/layout"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/persona/codex/orchestrator"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/selfupdate"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/signing"
	coreupdate "github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/update"
)

func init() {
	communicator.RegisterUpdater(func(ctx context.Context, env communicator.UpdaterEnv) {
		newCommUpdater(env).run(ctx)
	})
}

// updateTarget is an update the server offers AND the signed config names.
type updateTarget struct {
	Version, SHA256 string
	// signed is the verified configuration that names the release.
	signed *config.Config
}

// commUpdater is the communicator's push-triggered updater. A trigger only
// starts a check: the target must be offered by the host's /cron/check (which
// applies auto-update, fleet locks and rollout policy) and match the signed
// configuration's wrapper version and digest. It prefetches immediately and
// applies, through the ordinary `cxx update`, only once no agent is running.
type commUpdater struct {
	env       communicator.UpdaterEnv
	running   string
	backstop  time.Duration
	quietPoll time.Duration
	now       func() time.Time
	// retryAfter/failures keep a staged target across transient apply
	// failures (for example the cron coordinator holding the maintenance
	// lease); the target is dropped only after maxApplyFailures in a row.
	retryAfter time.Time
	failures   int
	retryDelay time.Duration

	load     func(path string) (*config.Config, error)
	fetch    func(ctx context.Context, seed *config.Config) (*config.Config, error)
	check    func(ctx context.Context, cfg *config.Config) (*orchestrator.CronCheckResponse, error)
	prefetch func(ctx context.Context, signed *config.Config) error
	agents   func() int
	target   func() (string, error)
	writable func(path string) bool
	apply    func(ctx context.Context, exe string) error

	// apiVersion is this binary's protocol level (communicator.APIVersion; a
	// field so tests can model older binaries). apiStatePath persists the
	// below-minimum attempt/backoff across owner restarts; apiBase/apiCap
	// bound its exponential backoff. logf writes operator lines to serve.log.
	apiVersion   int
	apiStatePath string
	apiBase      time.Duration
	apiCap       time.Duration
	logf         func(format string, args ...any)
	// apiReplacing is set once this owner applied a below-minimum update and
	// is being replaced.
	apiReplacing bool
}

func newCommUpdater(env communicator.UpdaterEnv) *commUpdater {
	return &commUpdater{
		env: env, running: env.Version(), backstop: 6 * time.Hour, quietPoll: 5 * time.Second, now: time.Now, retryDelay: 2 * time.Minute,
		load: func(path string) (*config.Config, error) {
			key, err := signing.PublicKey()
			if err != nil {
				return nil, err
			}
			return config.Load(path, key, false)
		},
		fetch: func(ctx context.Context, seed *config.Config) (*config.Config, error) {
			fetched, err := fleetconfig.Fetch(ctx, seed, seed.Engine)
			if err != nil {
				return nil, err
			}
			return fetched.Config.WithSourcePath(seed.SourcePath()), nil
		},
		check: func(ctx context.Context, cfg *config.Config) (*orchestrator.CronCheckResponse, error) {
			client, err := updateClient(cfg)
			if err != nil {
				return nil, err
			}
			// Name the installed native CLI like `cxx update` does: an empty
			// version reads as "not installed" to the server.
			return client.CronCheck(ctx, orchestrator.CronCheckRequest{Engine: cfg.Engine, ClientVersion: installedNativeVersion(ctx, cfg.Engine), WrapperVersion: env.Version(), Probe: true})
		},
		// detect already judged the offer against a freshly fetched signed
		// config. Protect, Swap and Reexec run later in `cxx update` (apply).
		prefetch: func(ctx context.Context, signed *config.Config) error {
			_, err := coreupdate.Transaction{Resolve: coreupdate.Resolved(signed)}.Prefetch(ctx)
			return err
		},
		agents:   func() int { return env.Busy() + len(agentquiet.Busy()) },
		target:   userExecutable,
		writable: updaterTargetWritable,
		apply: func(ctx context.Context, exe string) error {
			run, cancel := context.WithTimeout(ctx, 12*time.Minute)
			defer cancel()
			cmd := exec.CommandContext(run, exe, "update", "--minimal")
			cmd.Stdout, cmd.Stderr = io.Discard, io.Discard
			return cmd.Run()
		},
		apiVersion:   communicator.APIVersion,
		apiStatePath: defaultAPIStatePath(),
		apiBase:      time.Minute,
		apiCap:       time.Hour,
		logf: func(format string, args ...any) {
			fmt.Fprintf(os.Stderr, "communicator: "+format+"\n", args...)
		},
	}
}

func (u *commUpdater) report(state string, t *updateTarget, agents int, reason string) {
	st := communicator.UpdateStatus{State: state, Running: u.running, Agents: agents, Reason: reason, At: u.now().UTC().Format(time.RFC3339)}
	if t != nil {
		st.Target = t.Version
	}
	u.env.Report(st)
}

// detect returns the update to stage, or nil with the reason there is none.
func (u *commUpdater) detect(ctx context.Context) (*updateTarget, string) {
	seed, err := u.load(u.env.ConfigPath())
	var expired *config.ExpiredError
	if errors.As(err, &expired) && expired.Config != nil {
		seed, err = expired.Config, nil
	}
	if err != nil {
		return nil, "config_unavailable"
	}
	cfg, err := u.fetch(ctx, seed)
	if err != nil || cfg == nil {
		return nil, "config_refresh_failed"
	}
	if cfg.Orchestrator.CommunicatorUpdateProtocol != communicator.UpdateProtocol {
		return nil, "capability_disabled"
	}
	check, err := u.check(ctx, cfg)
	if err != nil || check == nil {
		return nil, "check_failed"
	}
	if check.Action == "disable" {
		return nil, "updates_disabled"
	}
	w := check.Wrapper
	if w == nil || w.Action != "update" {
		return nil, ""
	}
	// The signed configuration is the integrity anchor: the offered version and
	// digest must be exactly what it names.
	switch selfupdate.Judge(cfg, selfupdate.Offer{Version: w.TargetVersion, SHA256: w.SHA256}, u.running) {
	case selfupdate.Invalid:
		return nil, "invalid_target"
	case selfupdate.Older:
		return nil, "downgrade_refused"
	case selfupdate.Current:
		return nil, ""
	case selfupdate.Unsigned:
		return nil, "unsigned_target"
	}
	return &updateTarget{Version: w.TargetVersion, SHA256: strings.ToLower(strings.TrimSpace(w.SHA256)), signed: cfg}, ""
}

// prefetchReason separates a release this host refuses from a failed download.
func prefetchReason(err error) string {
	if errors.As(err, new(*coreupdate.RefusedError)) {
		return "self_check_failed"
	}
	return "prefetch_failed"
}

func (u *commUpdater) run(ctx context.Context) {
	backstop := time.NewTicker(u.backstop)
	defer backstop.Stop()
	poll := time.NewTicker(u.quietPoll)
	defer poll.Stop()
	var pending *updateTarget
	for {
		checkNow := false
		select {
		case <-ctx.Done():
			return
		case <-u.env.Trigger():
			checkNow = true
		case <-backstop.C:
			checkNow = true
		case <-poll.C:
		}
		// Below the server's minimum the update is immediate and owns this
		// pass; the quiet-gated path below serves every other case (including
		// M <= C < S, whose level change fires the same trigger).
		if u.enforceMinimum(ctx) {
			continue
		}
		if checkNow {
			target, reason := u.detect(ctx)
			if target == nil {
				if pending == nil {
					state := "current"
					if reason != "" && reason != "capability_disabled" {
						state = "idle"
					}
					u.report(state, nil, 0, reason)
				}
				// A failed or empty re-check never discards an already
				// verified staged target; the next trigger re-evaluates it.
				if pending == nil || reason == "" || reason == "downgrade_refused" || reason == "updates_disabled" {
					pending = nil
				}
				continue
			}
			if err := u.prefetch(ctx, target.signed); err != nil {
				u.logf("cxx %s could not be staged: %v", target.Version, err)
				u.report("failed", target, 0, prefetchReason(err))
				continue
			}
			pending = target
			u.report("staged", pending, 0, "")
		}
		if pending == nil {
			continue
		}
		if done := u.tryApply(ctx, pending); done {
			pending = nil
		}
	}
}

// tryApply applies a staged target once the host is quiet. It reports and
// returns false while agents run, so the next poll re-evaluates the gate.
const maxApplyFailures = 5

func (u *commUpdater) tryApply(ctx context.Context, t *updateTarget) bool {
	if u.now().Before(u.retryAfter) {
		return false
	}
	if n := u.agents(); n > 0 {
		u.report("waiting_for_quiet", t, n, "")
		return false
	}
	exe, err := u.target()
	if err != nil {
		u.report("failed", t, 0, "executable_unresolved")
		return true
	}
	if !u.writable(exe) {
		// A shared or root-owned install cannot be checked for other users'
		// agents; cron and `cxx update` keep owning it.
		u.report("requires_root", t, 0, "")
		return true
	}
	u.report("applying", t, 0, "")
	if err := u.apply(ctx, exe); err != nil {
		u.failures++
		if u.failures >= maxApplyFailures {
			u.failures, u.retryAfter = 0, time.Time{}
			u.report("failed", t, 0, "apply_failed")
			return true
		}
		u.retryAfter = u.now().Add(u.retryDelay)
		u.report("failed", t, 0, "apply_failed_retrying")
		return false
	}
	u.failures, u.retryAfter = 0, time.Time{}
	u.report("applied", t, 0, "")
	u.env.Retire()
	return true
}

// userExecutable is the user's canonical cxx, the destination `cxx update`
// installs to.
func userExecutable() (string, error) {
	exe, err := os.Executable()
	if err != nil {
		return "", err
	}
	return layout.CanonicalExecutable(exe)
}
