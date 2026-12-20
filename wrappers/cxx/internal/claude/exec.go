package claude

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"golang.org/x/term"

	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/config"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/housekeeping"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/modelpolicy"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/nativeentry"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/nativeprocess"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/posix"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/quotaadvice"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/rtk"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/schedulewatch"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/sessionguard"
)

// captureMaxBytes caps the in-memory stdout buffer for pipe-mode runs. The
// upstream Claude CLI prints "Token usage:" near the tail; ~1 MiB is plenty.
const captureMaxBytes = 1 << 20 // 1 MiB

func claudeBinCachePath() (string, error) {
	home, err := os.UserHomeDir()
	if err != nil {
		return "", err
	}
	return filepath.Join(home, ".clx", "state", "claude-bin"), nil
}

func cacheClaudeContext(ctx context.Context, path string) error {
	p, err := claudeBinCachePath()
	if err != nil {
		return err
	}
	if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
		return err
	}
	unlock, err := lockClaudeInstall(ctx, p+".lock")
	if err != nil {
		return err
	}
	defer unlock()
	return atomicWriteLocked(p, []byte(path), 0o644)
}

// cacheDiscoveredClaude resolves the cold-cache race with background staging.
// It never waits: a busy publisher leaves this launch using its PATH candidate.
// A publisher that already won is authoritative over the earlier PATH lookup.
func cacheDiscoveredClaude(path string) string {
	p, err := claudeBinCachePath()
	if err != nil {
		return path
	}
	if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
		return path
	}
	f, err := os.OpenFile(p+".lock", os.O_CREATE|os.O_RDWR, 0o600)
	if err != nil {
		return path
	}
	defer f.Close()
	if err := posix.Flock(int(f.Fd()), posix.LOCK_EX|posix.LOCK_NB); err != nil {
		return path
	}
	if current := cachedClaudeBin(); current != "" && !isWrapperSelf(current) {
		return current
	}
	_ = atomicWriteLocked(p, []byte(path), 0o644)
	return path
}

// cachedClaudeBin returns the previously cached claude binary path, or "" if
// the cache is missing, empty, or the path is no longer accessible.
func cachedClaudeBin() string {
	p, err := claudeBinCachePath()
	if err != nil {
		return ""
	}
	b, err := os.ReadFile(p)
	if err != nil {
		return ""
	}
	cached := strings.TrimSpace(string(b))
	if cached == "" {
		return ""
	}
	if _, err := os.Stat(cached); err != nil {
		return ""
	}
	return cached
}

// FindCLI locates the upstream `claude` binary (override via $CLX_CLAUDE_BIN).
// Checks the path cache before PATH lookup; writes the cache on a successful
// lookup so future runs (e.g. cron) work without a full npm-bin PATH.
// Falls back to `claude-code` if `claude` is missing.
func FindCLI() (string, error) {
	if v := strings.TrimSpace(os.Getenv("CLX_CLAUDE_BIN")); v != "" {
		if _, err := os.Stat(v); err == nil && !isWrapperSelf(v) {
			return v, nil
		}
		return "", fmt.Errorf("CLX_CLAUDE_BIN points at %q which is not accessible", v)
	}
	if cached := cachedClaudeBin(); cached != "" && !isWrapperSelf(cached) {
		return cached, nil
	}
	// Self-shadow guard: skip any candidate that resolves to this running clx
	// wrapper. With `claude=clx` shell aliases in play, an operator may also
	// symlink/copy `claude` to clx on PATH; exec'ing that would re-enter clx
	// instead of the real Claude CLI, so interactive `claude auth login`
	// recovery could never reach the upstream login flow.
	self, _ := os.Executable()
	if path, err := nativeentry.ResolveVendor("claude", self); err == nil {
		return cacheDiscoveredClaude(path), nil
	}
	if path, err := exec.LookPath("claude-code"); err == nil && !isWrapperSelf(path) {
		return cacheDiscoveredClaude(path), nil
	}

	return "", errors.New("claude CLI not found on PATH (install it or set CLX_CLAUDE_BIN)")
}

// isWrapperSelf reports whether path resolves (through symlinks) to this running
// wrapper executable. Used by FindCLI to break a would-be exec recursion.
func isWrapperSelf(path string) bool {
	self, _ := os.Executable()
	return nativeentry.IsWrapperOrShim(path, self)
}

// HeadlessStdout, when set, observes the stdout of a headless (`-p`) native
// run: the writer sees every byte, done runs once the process has exited. The
// quota package installs it to relay the run's rate-limit events.
var HeadlessStdout func() (tap io.Writer, done func())

func RunWithAuthSession(ctx context.Context, cfg *config.Config, args []string, session *AuthSession) (int, error) {
	exit, _, err := RunCaptureWithAuthSession(ctx, cfg, args, session)
	return exit, err
}

// RunCaptureWithAuthSession execs `claude` with the wrapper env. Behaviour mirrors
// codex.RunCapture: tee stdout to a 1 MiB ring buffer when stdout is not a
// TTY, and set PROMPT_TOOLKIT_NO_CPR=1 when stdin or stdout is a pipe so the
// upstream CLI doesn't hang on a cursor-position probe.
func RunCaptureWithAuthSession(ctx context.Context, cfg *config.Config, args []string, session *AuthSession) (int, []byte, error) {
	return runCaptureWithHeldAuthLease(ctx, cfg, args, nil, session)
}

// RunExplicitLogout either runs the upstream logout under an exclusive
// active-child lease or, when a peer child is active, records durable intent and
// defers native removal without starting a destructive second child.
func RunExplicitLogout(ctx context.Context, cfg *config.Config, args []string, before AuthGeneration, session *AuthSession) (exit int, marked, deferred bool, retErr error) {
	guard, deferred, marked, err := beginExplicitLogout(before)
	if err != nil || guard == nil {
		marked, err = forgetKeychainLoginIf(ctx, marked, err)
		return 0, marked, deferred, err
	}
	exit, _, runErr := runCaptureWithHeldAuthLease(ctx, cfg, args, guard.writer, session)
	marked, finishErr := guard.finish(runErr == nil && exit == 0)
	if runErr != nil {
		return exit, marked, false, errors.Join(runErr, finishErr)
	}
	if exit == 0 {
		marked, finishErr = forgetKeychainLoginIf(ctx, marked, finishErr)
	}
	return exit, marked, false, finishErr
}

func runCaptureWithHeldAuthLease(ctx context.Context, cfg *config.Config, args []string, heldLease *authChildLease, session *AuthSession) (int, []byte, error) {
	return runCaptureWithHeldAuthLeaseUsing(ctx, cfg, args, heldLease, session, acquireAuthChildShared)
}

func runCaptureWithHeldAuthLeaseUsing(
	ctx context.Context,
	cfg *config.Config,
	args []string,
	heldLease *authChildLease,
	session *AuthSession,
	acquireShared func() (*authChildLease, error),
) (int, []byte, error) {
	if _, subcommand := NativeSubcommandIndex(args); !subcommand {
		home, err := os.UserHomeDir()
		if err != nil {
			return 1, nil, err
		}
		args, err = modelpolicy.Apply(cfg, args, filepath.Join(home, ".claude"), NativeOptionValueEnd, os.Stderr)
		if err != nil {
			return 1, nil, err
		}
		// After the policy rewrite, before any session guard, credential read or
		// native start: an unsupported model must not touch auth or settings.
		if err := CheckModelSupport(ctx, cfg, args); err != nil {
			return 2, nil, err
		}
	}
	guard, guardErr := sessionguard.Launch("claude")
	if guardErr != nil {
		return 1, nil, guardErr
	}
	defer guard.Release()
	// A resumed session is fenced against a housekeeping run deleting it: wait
	// while it is set aside, and hold the fence for the native process's life.
	if root, rootErr := sessionguard.Root(config.EngineClaude); rootErr == nil {
		releaseResume, resumeErr := housekeeping.HoldClaudeResume(ctx, root, args)
		if resumeErr != nil {
			return 1, nil, resumeErr
		}
		defer releaseResume()
	}
	cli, err := FindCLI()
	if err != nil {
		return 127, nil, err
	}
	// PreExec returns an error only on an FQDN guard mismatch (a documented
	// launch refusal); honour it instead of launching Claude against the wrong
	// host identity. Mirrors cdx/internal/codex/exec.go.
	teardown, err := PreExec(ctx, cfg)
	if err != nil {
		return 1, nil, err
	}
	defer teardown()

	// Hold the active-child lease before reading or copying any credential.
	// Otherwise an explicit logout can win between managedRuntimeAuth and the
	// eventual shared-lock acquisition, while this child still launches with a
	// stale API key already copied into its environment/settings overlay.
	childLease := heldLease
	closeChildLease := false
	if childLease == nil {
		childLease, err = acquireShared()
		if err != nil {
			return 1, nil, fmt.Errorf("acquire Claude auth child lease: %w", err)
		}
		closeChildLease = true
	}

	stdoutIsTTY := term.IsTerminal(int(os.Stdout.Fd()))
	stdinIsTTY := term.IsTerminal(int(os.Stdin.Fd()))

	args, replacedBare := normalizeRuntimeAuthArgs(args)
	if replacedBare {
		fmt.Fprintln(os.Stderr, "clx: --bare ignores subscription OAuth; using --safe-mode so verified Claude login remains active.")
	}
	if stripped, dropped := stripAdvisorFlag(args); dropped {
		args = stripped
		fmt.Fprintln(os.Stderr, "cxx: --advisor ignored: Claude's native advisor is off fleet-wide; use the fleet advisor (advisor_ask)")
	}
	env, err := managedClaudeChildEnv(cli, buildEnv(cfg, args))
	if err != nil {
		if closeChildLease {
			_ = childLease.Close()
		}
		return 1, nil, err
	}
	if !stdoutIsTTY || !stdinIsTTY {
		env = append(env, "PROMPT_TOOLKIT_NO_CPR=1")
	}

	args, runtimeSettings, cleanupRuntimeAuth, err := prepareRuntimeAuthSettingsFile(args, cli)
	if err != nil {
		if closeChildLease {
			_ = childLease.Close()
		}
		return 1, nil, err
	}
	defer cleanupRuntimeAuth()
	if err := applyRuntimeAutoCompact(runtimeSettings, cfg.EngineOptions.ClaudeAutoCompact); err != nil {
		// The fleet's choice is a convenience: a launch without it still runs.
		fmt.Fprintf(os.Stderr, "clx: %v; continuing with the user's auto-compact setting\n", err)
	}
	if err := applyRuntimeAccountDialog(runtimeSettings, cfg.EngineOptions.ClaudeSkipAccountDialog); err != nil {
		// Without it Claude Code asks before a session continues on another account.
		fmt.Fprintf(os.Stderr, "clx: %v; Claude Code may ask before continuing on another account\n", err)
	}
	if err := applyRuntimeCleanupPeriod(runtimeSettings, fleetCleansSessions(cfg, time.Now())); err != nil {
		// Without it Claude Code may delete sessions housekeeping protects after 30 days.
		fmt.Fprintf(os.Stderr, "clx: %v; Claude Code's own 30-day session cleanup stays on\n", err)
	}
	rtkConfig := cfg
	if _, subcommand := NativeSubcommandIndex(args); subcommand {
		rtkConfig = nil
	}
	rtkNativeVersion := ""
	if rtkConfig != nil && rtkConfig.RTK != nil && rtkConfig.RTK.Enabled {
		rtkNativeVersion = Version(ctx)
	}
	rtkSession, rtkErr := rtk.Prepare(ctx, rtkConfig, args, env, "", os.Stderr, rtkNativeVersion)
	if rtkErr != nil {
		fmt.Fprintln(os.Stderr, "cxx: RTK unavailable; continuing without filtering")
	}
	defer rtkSession.Close()
	args, env = rtkSession.Args, rtkSession.Env
	if keychainPinsPath() {
		// The final PATH (stand-in first, RTK's directory included) must also
		// win over any settings env PATH; see pinRuntimeSettingsPATH.
		if err := pinRuntimeSettingsPATH(runtimeSettings, envValue(env, "PATH")); err != nil {
			if closeChildLease {
				_ = childLease.Close()
			}
			return 1, nil, err
		}
	}
	cmd := exec.CommandContext(ctx, cli, args...)
	rtkSession.Attach(cmd)
	cmd.Env = env
	cmd.Stdin = os.Stdin
	supervisor := nativeprocess.Prepare(ctx, cmd, nativeprocess.Headless(cmd.Stdin))
	defer supervisor.Close()
	cmd.Stderr = schedulewatch.Writer(ctx, os.Stderr)

	var capture *ringBuffer
	var headlessDone func()
	if stdoutIsTTY {
		cmd.Stdout = os.Stdout
	} else {
		capture = newRingBuffer(captureMaxBytes)
		writers := []io.Writer{os.Stdout, capture}
		if HeadlessStdout != nil && nativePrintMode(args) {
			if tap, done := HeadlessStdout(); tap != nil {
				writers, headlessDone = append(writers, tap), done
			}
		}
		cmd.Stdout = schedulewatch.Writer(ctx, io.MultiWriter(writers...))
	}

	closeExtras, err := attachAuthLeaseFiles(cmd, session, childLease, guard)
	if err != nil {
		if closeChildLease {
			_ = childLease.Close()
		}
		return 1, nil, fmt.Errorf("inherit Claude auth leases: %w", err)
	}
	if err := cmd.Start(); err != nil {
		closeExtras()
		if closeChildLease {
			_ = childLease.Close()
		}
		return 127, nil, fmt.Errorf("start claude: %w", err)
	}
	supervisor.StartControl()
	stopScheduleWatch := schedulewatch.Start(ctx, cmd)
	quotaadvice.MarkStarted(ctx)
	closeExtras()

	waitErr := cmd.Wait()
	supervisor.Close()
	stopScheduleWatch()
	if headlessDone != nil {
		headlessDone()
	}
	var leaseErr error
	if closeChildLease {
		leaseErr = childLease.Close()
	}

	var captured []byte
	if capture != nil {
		captured = capture.Bytes()
	}

	if waitErr == nil && leaseErr != nil {
		return 1, captured, fmt.Errorf("release Claude auth child lease: %w", leaseErr)
	}
	code, resultErr := supervisor.Result(waitErr)
	return code, captured, resultErr
}

// ringBuffer is the same thread-safe append-with-trim buffer used by cdx.
type ringBuffer struct {
	mu  sync.Mutex
	buf bytes.Buffer
	cap int
}

func newRingBuffer(cap int) *ringBuffer {
	return &ringBuffer{cap: cap}
}

func (r *ringBuffer) Write(p []byte) (int, error) {
	r.mu.Lock()
	defer r.mu.Unlock()
	n, err := r.buf.Write(p)
	if r.buf.Len() > r.cap {
		excess := r.buf.Len() - r.cap
		_ = r.buf.Next(excess)
	}
	return n, err
}

func (r *ringBuffer) Bytes() []byte {
	r.mu.Lock()
	defer r.mu.Unlock()
	out := make([]byte, r.buf.Len())
	copy(out, r.buf.Bytes())
	return out
}

// housekeepingFresh is how recently a fleet housekeeping run must have
// completed for clx to switch Claude Code's own cleanup off: the age at which
// the fleet already calls housekeeping stalled. A run is due daily.
const housekeepingFresh = 7 * 24 * time.Hour

// fleetCleansSessions reports whether fleet session housekeeping cleans this
// Claude home: the signed policy turns it on and a run completed within
// housekeepingFresh. Enabled alone is not enough: on macOS and BSD any running
// Claude defers it, and a host without maintenance runs never runs it. Until
// a run completes, and while runs stall, Claude Code's own cleanup stays.
func fleetCleansSessions(cfg *config.Config, now time.Time) bool {
	if cfg == nil || cfg.SessionHousekeeping == nil || !cfg.SessionHousekeeping.Enabled {
		return false
	}
	root, err := sessionguard.Root(config.EngineClaude)
	if err != nil {
		return false
	}
	return housekeeping.CompletedWithin(root, now, housekeepingFresh)
}
