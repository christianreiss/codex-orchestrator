// Forced boundary: the wrapper's own pause round (cxx 0.9.222).
//
// This is the fallback path. A switch is normally written mid-turn as soon
// as it is committed (account_step.go); the turn boundary and this forced
// boundary only run when that path is turned off (CXX_CLAUDE_SWITCH_AT=turn)
// or has missed several writes in a row.
//
// A live switch waits for a moment in which no session of the scope runs a
// turn (account_turn.go), or for a pause round the server drives
// (account_pause.go). On a busy host neither may come: two sessions with
// background subagents never leave a common gap, and sessions the server
// does not count as pause-capable get no round at all (2026-11-29, host01: an
// admin switch off an account at 99 % waited 50 minutes and never ran).
//
// So a switch that may no longer wait (accountpool.Context.ForceDue: urgent
// and older than SwitchForceAfter, pending since the launch, any switch older
// than SwitchForceAfterBalancing, or a credentials file that lags a committed
// binding) is forced. One supervisor of the scope takes the scope's force
// lock and writes a pause file into the hook gate of every live managed
// launch of the scope, its own and lease-less ones included. The hooks then
// hold every thread at its next UserPromptSubmit, PostToolBatch,
// SubagentStart, PreCompact, Stop or SubagentStop, exactly as in a server
// round. When no gated thread is in a model request any more the scope counts
// as idle: flush, commit, write, and the pause files are removed.
//
// Two kinds of session are not held:
//   - A session with no gate: started by a wrapper before 0.9.216, without
//     the plugin, or before this wrapper gave lease-less launches a gate. It
//     cannot be held at all. Once a switch is forced it is not waited for: an
//     in-flight request finishes on the token it started with (measured for
//     the unheld side requests, docs/interface-clx.md), Claude Code reloads
//     the credentials file when its mtime changes before its next request,
//     the write is a strict generation CAS so a native rotation that landed
//     first wins and is flushed, and the repair flag brings back a file that
//     a rotation of the old account overwrote afterwards.
//   - A gated thread whose model request outlasts a round. A round waits
//     forceFirstWait, later rounds forceLaterWait; between rounds the hooks
//     run free for forceCooldown. When the switch has been due for forceHard
//     the scope is taken as it is at the end of a round: the threads that are
//     held stay held, and a request still in flight finishes on its token as
//     above. A model phase no hook touched for ten minutes never counted.
//
// The hold never outlives accountgate.MaxHold, the hooks stop waiting when
// the wrapper that wrote the pause file is gone, and a round the server
// starts (or another wrapper holds) wins: this one yields.
package lifecycle

import (
	"crypto/rand"
	"encoding/hex"
	"io"
	"log/slog"
	"os"
	"sync"
	"time"

	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/accountgate"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/accountpool"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/posix"
)

const (
	forceFirstWait = 90 * time.Second
	forceLaterWait = 240 * time.Second
	// forceWriteMargin is kept on top of a round's wait for flush, commit
	// and write while the sessions are held.
	forceWriteMargin = 45 * time.Second
	forceCooldown    = 10 * time.Second
	forceHard        = 10 * time.Minute
)

// forcePool is the slice of accountpool.Context a forced boundary uses.
type forcePool interface {
	ForceDue(now time.Time) (bool, string)
	ScopeGates() []string
	ForceLockPath() string
	Pause(now time.Time) (accountpool.PauseCommand, time.Time, bool)
}

type forcedBoundary struct {
	pool   forcePool
	logger *slog.Logger
	now    func() time.Time
	// Overrides of the constants above (tests).
	firstWait, laterWait, cooldown, hard time.Duration

	mu        sync.Mutex
	lock      *os.File
	round     string
	held      map[string]bool
	started   time.Time
	waitUntil time.Time
	rounds    int
	dueSince  time.Time
	coolUntil time.Time
	safe      bool
	why       string
	// spent counts rounds that reached the boundary while the switch stayed
	// due afterwards (a flush or commit that failed there): each one doubles
	// the pause before the next, so a failure that repeats does not hold the
	// scope every minute.
	spent int
}

// forceBackoffMax caps the pause between rounds that reached the boundary
// without the switch going through.
const forceBackoffMax = 10 * time.Minute

func newForcedBoundary(pool forcePool, logger *slog.Logger) *forcedBoundary {
	if logger == nil {
		logger = slog.New(slog.NewTextHandler(io.Discard, nil))
	}
	return &forcedBoundary{pool: pool, logger: logger, now: time.Now}
}

func (f *forcedBoundary) dur(v, def time.Duration) time.Duration {
	if v > 0 {
		return v
	}
	return def
}

// Ready reports that the scope is at a forced boundary: the switch may no
// longer wait, this wrapper holds every gated session of the scope, and none
// of them is in a model request (or the hard bound has passed). It starts or
// continues the round as needed and is cheap to call repeatedly.
func (f *forcedBoundary) Ready() bool {
	if f == nil || f.pool == nil {
		return false
	}
	f.mu.Lock()
	defer f.mu.Unlock()
	now := f.now()
	due, why := f.pool.ForceDue(now)
	if !due {
		f.dueSince, f.spent = time.Time{}, 0
		f.releaseLocked()
		return false
	}
	if f.dueSince.IsZero() {
		f.dueSince = now
	}
	if _, _, serverRound := f.pool.Pause(now); serverRound {
		// The server drives a round for this scope; it decides.
		f.releaseLocked()
		return false
	}
	if f.round == "" {
		if now.Before(f.coolUntil) || !f.beginLocked(now, why) {
			return false
		}
	}
	// Launches that started since the round began are held too.
	for _, dir := range f.pool.ScopeGates() {
		if f.held[dir] {
			continue
		}
		if !accountgate.ActivateIfFree(dir, accountgate.Pause{Round: f.round, Deadline: f.started.Add(f.holdLocked())}, now) {
			if _, active := accountgate.Active(dir, now); active {
				// Another round holds that session: yield to it.
				f.logger.Info("forced account boundary yields to another pause round")
				f.releaseLocked()
				f.coolUntil = now.Add(f.dur(f.cooldown, forceCooldown))
				return false
			}
			continue // no gate directory: a session that cannot be held
		}
		f.held[dir] = true
	}
	safe, reason := true, ""
	for dir := range f.held {
		if !accountgate.Ready(dir) {
			continue // no hook has run there: nothing of it can be held
		}
		if ok, why := accountgate.Safe(dir, f.round, now); !ok {
			safe, reason = false, why
			break
		}
	}
	if safe {
		if !f.safe {
			f.logger.Info("forced account boundary reached", "round", f.round, "sessions", len(f.held), "after", now.Sub(f.started).Round(time.Second), "why", f.why)
		}
		f.safe = true
		return true
	}
	if now.Before(f.waitUntil) {
		f.safe = false
		return false
	}
	if now.Sub(f.dueSince) >= f.dur(f.hard, forceHard) {
		if !f.safe {
			f.logger.Warn("forced account boundary: switching although a held session is still in a model request", "round", f.round, "waiting_for", reason, "due_for", now.Sub(f.dueSince).Round(time.Second))
		}
		f.safe = true
		return true
	}
	f.logger.Info("forced account boundary not reached; releasing the sessions", "round", f.round, "waiting_for", reason)
	f.releaseLocked()
	f.coolUntil = now.Add(f.dur(f.cooldown, forceCooldown))
	return false
}

// holdLocked is the pause deadline of the current round, measured from its
// start.
func (f *forcedBoundary) holdLocked() time.Duration {
	wait := f.dur(f.firstWait, forceFirstWait)
	if f.rounds > 1 {
		wait = f.dur(f.laterWait, forceLaterWait)
	}
	hold := wait + forceWriteMargin
	if limit := accountgate.MaxHold - 5*time.Second; hold > limit {
		hold = limit
	}
	return hold
}

func (f *forcedBoundary) beginLocked(now time.Time, why string) bool {
	path := f.pool.ForceLockPath()
	if path == "" {
		return false
	}
	lock, err := os.OpenFile(path, os.O_CREATE|os.O_RDWR, 0o600)
	if err != nil {
		return false
	}
	if posix.Flock(int(lock.Fd()), posix.LOCK_EX|posix.LOCK_NB) != nil {
		// Another wrapper of the scope forces the boundary.
		_ = lock.Close()
		return false
	}
	suffix := make([]byte, 6)
	_, _ = rand.Read(suffix)
	f.lock = lock
	f.round = "local-" + hex.EncodeToString(suffix)
	f.held = map[string]bool{}
	f.started = now
	f.rounds++
	wait := f.dur(f.firstWait, forceFirstWait)
	if f.rounds > 1 {
		wait = f.dur(f.laterWait, forceLaterWait)
	}
	f.waitUntil = now.Add(wait)
	f.safe = false
	f.why = why
	f.logger.Info("forcing an account boundary: holding the scope's sessions at their next hook", "round", f.round, "why", why, "wait", wait)
	return true
}

func (f *forcedBoundary) releaseLocked() {
	if f.round == "" {
		return
	}
	for dir := range f.held {
		accountgate.ReleaseRound(dir, f.round)
	}
	if f.lock != nil {
		_ = posix.Flock(int(f.lock.Fd()), posix.LOCK_UN)
		_ = f.lock.Close()
		f.lock = nil
	}
	f.round, f.held, f.safe = "", nil, false
}

// Active reports that the scope is held at a forced boundary right now: a
// write may go ahead without the session's own turn gate.
func (f *forcedBoundary) Active() bool {
	if f == nil {
		return false
	}
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.round != "" && f.safe
}

// Holding reports a round in progress (accountpool.AttemptObserver).
func (f *forcedBoundary) Holding() bool {
	if f == nil {
		return false
	}
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.round != ""
}

// Release ends the round: every held hook returns.
func (f *forcedBoundary) Release() {
	if f == nil {
		return
	}
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.round != "" && f.safe {
		f.spent++
		pause := f.dur(f.cooldown, forceCooldown)
		for i := 1; i < f.spent && pause < forceBackoffMax; i++ {
			pause *= 2
		}
		if pause > forceBackoffMax {
			pause = forceBackoffMax
		}
		f.coolUntil = f.now().Add(pause)
	}
	f.releaseLocked()
}
