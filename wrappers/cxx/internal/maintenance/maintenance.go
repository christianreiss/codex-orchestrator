// Package maintenance coalesces cron and launch-triggered upkeep without putting
// network requests or installers on the interactive process's critical path.
package maintenance

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"time"

	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/buildinfo"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/config"
	engines "github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/engine"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/ipc"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/plannotice"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/posix"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/sessionnotice"
)

const (
	successInterval = 15 * time.Minute
	retryInterval   = 5 * time.Minute
	queueInterval   = 30 * time.Second
	maxLogBytes     = 4 << 20
)

var (
	ErrBusy   = errors.New("maintenance already running")
	ErrNotDue = errors.New("maintenance is not due")
)

// State contains operational metadata only; config contents and error strings
// (which may contain provider credentials) are deliberately never persisted.
type State struct {
	RequestedUntil time.Time `json:"requested_until,omitempty"`
	StartedAt      time.Time `json:"started_at,omitempty"`
	FinishedAt     time.Time `json:"finished_at,omitempty"`
	NextAttempt    time.Time `json:"next_attempt,omitempty"`
	Outcome        string    `json:"outcome,omitempty"`
}

type Run struct {
	lock  *ipc.Lock
	dir   string
	state State
}

func stateDir() (string, error) {
	home, err := os.UserHomeDir()
	if err != nil {
		return "", err
	}
	return filepath.Join(home, ".cxx"), nil
}

// Begin holds a nonblocking lease for the entire coordinator run. Manual runs
// bypass the cooldown; neither manual nor scheduled runs overlap a live owner.
func Begin(ctx context.Context, due bool) (*Run, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	dir, err := stateDir()
	if err != nil {
		return nil, err
	}
	return beginAt(dir, due, time.Now().UTC())
}

func beginAt(dir string, due bool, now time.Time) (*Run, error) {
	lock, err := lockAt(dir)
	if err != nil {
		return nil, err
	}
	s, err := readState(dir)
	if err != nil {
		_ = lock.Release()
		return nil, err
	}
	if due && inFuture(s.NextAttempt, now, successInterval) {
		_ = lock.Release()
		return nil, ErrNotDue
	}
	s.RequestedUntil = time.Time{}
	s.StartedAt, s.FinishedAt = now, time.Time{}
	s.NextAttempt, s.Outcome = now.Add(retryInterval), "running"
	if err := writeState(dir, s); err != nil {
		_ = lock.Release()
		return nil, err
	}
	return &Run{lock: lock, dir: dir, state: s}, nil
}

// LockForLaunch coordinates a foreground wrapper replacement with cron and
// explicit update without reporting a full maintenance run or moving its due time.
func LockForLaunch() (*ipc.Lock, error) {
	dir, err := stateDir()
	if err != nil {
		return nil, err
	}
	return lockAt(dir)
}

func lockAt(dir string) (*ipc.Lock, error) {
	lock, err := ipc.TryAcquireExclusivePath(filepath.Join(dir, "maintenance.lock"))
	if errors.Is(err, ipc.ErrHeld) {
		return nil, ErrBusy
	}
	return lock, err
}

func (r *Run) Finish(runErr error) error {
	// Best effort: ledgers left behind are tried again by the next run.
	_ = sessionnotice.Prune()
	_ = plannotice.Prune()
	return r.finishAt(runErr, time.Now().UTC())
}

func (r *Run) finishAt(runErr error, now time.Time) error {
	if r == nil || r.lock == nil {
		return nil
	}
	r.state.FinishedAt = now
	r.state.Outcome, r.state.NextAttempt = "ok", now.Add(successInterval)
	if runErr != nil {
		r.state.Outcome, r.state.NextAttempt = "failed", now.Add(retryInterval)
	}
	err := writeState(r.dir, r.state)
	err = errors.Join(err, r.lock.Release())
	r.lock = nil
	return err
}

// Outcome is the outcome Finish recorded in maintenance.json ("running" before
// Finish). Callers print it verbatim so cron.log and the state file agree.
func (r *Run) Outcome() string {
	if r == nil {
		return ""
	}
	return r.state.Outcome
}

// Request queues a detached coordinator, returning after local process creation.
// It never fetches config, probes a CLI, waits on a lock, or waits for the child.
// All personas share one queue and one coordinator lease in the user's home.
func Request(engine, configPath string) error {
	return request(engine, configPath, false)
}

// RequestNow is Request without the post-success cooldown: the caller has
// observed server state (e.g. a changed engine set) that the last run did not
// see. The queue de-dupe and the live-lease check still apply.
func RequestNow(engine, configPath string) error {
	return request(engine, configPath, true)
}

func request(engine, configPath string, force bool) error {
	if os.Getenv("CXX_BACKGROUND_MAINTENANCE") == "0" {
		return nil
	}
	if _, ok := engines.Lookup(engine); !ok {
		return errors.New("unknown maintenance engine")
	}
	exe, err := os.Executable()
	if err != nil {
		return err
	}
	if !automaticAllowed(exe) {
		return nil
	}
	dir, err := stateDir()
	if err != nil {
		return err
	}
	env, err := childEnv(engine, configPath, os.Environ())
	if err != nil {
		return err
	}
	return requestAt(dir, time.Now().UTC(), force, func() error { return spawn(exe, dir, env, !force) })
}

// automaticAllowed decides whether a launch may queue upkeep from exe.
// Unit/integration binaries must never recursively launch their test runner.
// Upkeep runs from the requesting binary and points the user's schedule and
// shared worker unit at it, so a development build (`go build`, version "dev")
// in a scratch directory must not queue it either (feedback 3e2df8d1); the
// installed release does that on its next launch. `cxx cron run` stays
// available for an explicit run.
func automaticAllowed(exe string) bool {
	return !strings.HasSuffix(exe, ".test") && buildinfo.Release()
}

func requestAt(dir string, now time.Time, force bool, start func() error) error {
	// The enqueue lock closes the interval between publishing the queue marker
	// and spawning the child; the child takes only the coordinator lock.
	queue, err := ipc.TryAcquireExclusivePath(filepath.Join(dir, "maintenance-queue.lock"))
	if errors.Is(err, ipc.ErrHeld) {
		return nil
	}
	if err != nil {
		return err
	}
	defer queue.Release()
	lock, err := ipc.TryAcquireExclusivePath(filepath.Join(dir, "maintenance.lock"))
	if errors.Is(err, ipc.ErrHeld) {
		return nil
	}
	if err != nil {
		return err
	}
	s, err := readState(dir)
	if err != nil {
		_ = lock.Release()
		return err
	}
	if (!force && inFuture(s.NextAttempt, now, successInterval)) || inFuture(s.RequestedUntil, now, queueInterval) {
		_ = lock.Release()
		return nil
	}
	s.RequestedUntil = now.Add(queueInterval)
	if err = writeState(dir, s); err != nil {
		_ = lock.Release()
		return err
	}
	// Release before Start: a fast child must be able to acquire its lease.
	_ = lock.Release()
	if err = start(); err == nil {
		return nil
	}
	// A spawn failure is retried, but never on every interactive command.
	if lock, lockErr := ipc.TryAcquireExclusivePath(filepath.Join(dir, "maintenance.lock")); lockErr == nil {
		defer lock.Release()
		latest, readErr := readState(dir)
		if readErr == nil && latest.RequestedUntil.Equal(s.RequestedUntil) {
			latest.RequestedUntil = time.Time{}
			latest.Outcome, latest.NextAttempt = "spawn_failed", now.Add(retryInterval)
			_ = writeState(dir, latest)
		}
	}
	return err
}

func inFuture(at, now time.Time, max time.Duration) bool {
	// A backward wall-clock adjustment must not silence maintenance indefinitely.
	return at.After(now) && !at.After(now.Add(max))
}

func readState(dir string) (State, error) {
	var s State
	raw, err := os.ReadFile(filepath.Join(dir, "maintenance.json"))
	if errors.Is(err, os.ErrNotExist) {
		return s, nil
	}
	if err != nil {
		return s, err
	}
	// A truncated/old state file is recoverable; the flock remains authoritative.
	if json.Unmarshal(raw, &s) != nil {
		return State{}, nil
	}
	return s, nil
}

func writeState(dir string, s State) error {
	raw, err := json.MarshalIndent(s, "", "  ")
	if err != nil {
		return err
	}
	f, err := os.CreateTemp(dir, ".maintenance-*")
	if err != nil {
		return err
	}
	defer os.Remove(f.Name())
	if _, err = f.Write(append(raw, '\n')); err != nil {
		_ = f.Close()
		return err
	}
	if err = f.Close(); err != nil {
		return err
	}
	return os.Rename(f.Name(), filepath.Join(dir, "maintenance.json"))
}

func childEnv(engine, source string, env []string) ([]string, error) {
	// Read like the *_CONFIG_PATH keys the child receives it in: trimmed.
	source = strings.TrimSpace(source)
	if source == "" {
		return nil, errors.New("maintenance config path is empty")
	}
	source, err := filepath.Abs(source)
	if err != nil {
		return nil, err
	}
	// An engine without a descriptor keeps the historical Codex key.
	key := "CDX_CONFIG_PATH"
	if d, ok := engines.Lookup(engine); ok {
		key = d.ConfigEnv
	}
	trim, absolute := pathVariables()
	// The child is new work: it keeps none of the one-shot hand-offs of the
	// process that queued it, and sets its own config key below.
	drop := map[string]bool{key: true, "CODEX_ORCH_PEER_SPAWN": true}
	result := make([]string, 0, len(env)+1)
	for _, item := range env {
		name, value, ok := strings.Cut(item, "=")
		if !ok || drop[name] || engines.IsHandOffMarker(name) {
			continue
		}
		// Match each resolver's whitespace semantics before changing directory.
		if trim[name] {
			value = strings.TrimSpace(value)
		}
		if value != "" && absolute[name] {
			value, err = filepath.Abs(value)
			if err != nil {
				return nil, err
			}
		}
		result = append(result, name+"="+value)
	}
	return append(result, key+"="+source), nil
}

// pathVariables names the variables the child resolves as paths: trimmed
// like their resolvers, then made absolute because the child runs in the
// state directory.
//
// HOME and Claude's native home (CLAUDE_CONFIG_DIR) are made absolute but not
// trimmed: os.UserHomeDir and the agent bus, which resolve paths from them,
// read them raw (only the root-home check trims HOME). XDG_DATA_HOME is
// passed through unchanged: cxx never resolves it, and the XDG base directory
// specification has its readers ignore a relative value, which making it
// absolute would turn into a used one.
func pathVariables() (trim, absolute map[string]bool) {
	trim = map[string]bool{"XDG_CONFIG_HOME": true}
	for _, d := range engines.All() {
		trim[d.ConfigEnv], trim[d.BinEnv] = true, true
		if d.Name != config.EngineClaude {
			trim[d.HomeEnv] = true
		}
	}
	absolute = map[string]bool{"HOME": true, "CLAUDE_CONFIG_DIR": true}
	for name := range trim {
		absolute[name] = true
	}
	return trim, absolute
}

func spawn(exe, dir string, env []string, due bool) error {
	logPath := filepath.Join(dir, "cron.log")
	if st, err := os.Lstat(logPath); err == nil && st.Mode().IsRegular() && st.Size() >= maxLogBytes {
		if err := os.Rename(logPath, logPath+".1"); err != nil {
			return fmt.Errorf("rotate maintenance log: %w", err)
		}
	}
	log, err := posix.OpenFile(logPath, os.O_CREATE|os.O_APPEND|os.O_WRONLY|posix.O_NOFOLLOW, 0o600)
	if err != nil {
		return err
	}
	defer log.Close()
	if err := log.Chmod(0o600); err != nil {
		return err
	}
	args := []string{"cron", "run", "--due", "--minimal"}
	if !due {
		args = []string{"cron", "run", "--minimal"}
	}
	cmd := exec.Command(exe, args...)
	cmd.Args[0] = "cxx" // Preserve global dispatch even when exe was an alias.
	cmd.Env, cmd.Dir = env, dir
	cmd.Stdout, cmd.Stderr = log, log
	cmd.SysProcAttr = posix.NewSessionAttr()
	if err := cmd.Start(); err != nil {
		return fmt.Errorf("start background maintenance: %w", err)
	}
	go func() { _ = cmd.Wait() }() // Reap while parent lives; never await upkeep.
	return nil
}
