// Mid-turn account switches at the next request (cxx 0.9.222).
//
// Quota is used up while a turn runs, never while sessions sit idle, so a
// switch off an account near its ceiling that waits for a turn boundary (or
// even for a scope-wide pause between model requests) usually comes after
// the provider has refused the turn. A Claude switch is therefore written as
// soon as it is committed, whatever the sessions of the scope are doing.
//
// Measured against Claude Code 2.1.332 (docs/interface-clx.md, "Mid-turn
// switch"), with a local stand-in for the API that records the bearer token
// of every request:
//   - Claude Code compares the mtime of ~/.claude/.credentials.json before
//     every model request and reloads the file when it changed. Inside one
//     turn, each request after a rewrite carried the new token (three tool
//     rounds, three rewrites, three new tokens), in a subagent too.
//   - Two processes sharing the directory, the file rewritten from outside
//     while both had a request in flight: both requests finished on the old
//     token (none was repeated), and the next request of each carried the
//     new one.
//
// So nothing has to be held. The write is the same strict generation CAS as
// at a turn boundary: a rotation of the old account that lands first is
// flushed and the write repeated, and one that lands afterwards (a refresh
// that was already in flight) is caught by the background sync, which files
// it under its own account and sets the repair flag, and the repair is
// written the same way at once.
//
// The turn-boundary path (account_turn.go, with the forced boundary of
// account_force.go and the server's pause rounds) stays as the fallback:
//   - CXX_CLAUDE_SWITCH_AT=turn turns the mid-turn path off for a launch;
//   - after stepFallbackAfter mid-turn writes in a row that did not go
//     through (a CAS lost to rotations, a write error) the launch falls
//     back for stepFallbackFor, so a scope whose file keeps changing is
//     held at its hooks instead;
//   - a pause round the server is forming wins: the switch waits for the
//     round to be ready and then runs in it.
package lifecycle

import (
	"os"
	"strings"
	"sync"
	"time"
)

const (
	stepFallbackAfter = 3
	stepFallbackFor   = 10 * time.Minute
)

// stepSwitchEnv names the kill switch of the mid-turn path.
const stepSwitchEnv = "CXX_CLAUDE_SWITCH_AT"

// stepSwitch decides whether a switch is written mid-turn.
type stepSwitch struct {
	disabled bool
	now      func() time.Time
	// Overrides of the constants above (tests).
	after int
	cool  time.Duration

	mu       sync.Mutex
	failures int
	until    time.Time
}

func newStepSwitch() *stepSwitch {
	return &stepSwitch{disabled: strings.EqualFold(strings.TrimSpace(os.Getenv(stepSwitchEnv)), "turn"), now: time.Now}
}

// Enabled reports that a switch may be written now, mid-turn.
func (s *stepSwitch) Enabled() bool {
	if s == nil || s.disabled {
		return false
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if !s.until.IsZero() && !s.now().Before(s.until) {
		s.failures, s.until = 0, time.Time{}
	}
	return s.until.IsZero()
}

// RecordWrite counts a mid-turn write. A write that did not apply but whose
// target is already in the file (a sibling's supervisor or a sync wrote the
// committed head first) is no miss.
func (s *stepSwitch) RecordWrite(written bool, inPlace func() bool) {
	s.Record(written || (inPlace != nil && inPlace()))
}

// Record counts the outcome of a mid-turn write.
func (s *stepSwitch) Record(written bool) {
	if s == nil {
		return
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if written {
		s.failures, s.until = 0, time.Time{}
		return
	}
	after := s.after
	if after <= 0 {
		after = stepFallbackAfter
	}
	if s.failures++; s.failures >= after && s.until.IsZero() {
		cool := s.cool
		if cool <= 0 {
			cool = stepFallbackFor
		}
		s.until = s.now().Add(cool)
	}
}

// switchBoundary is the supervisor's idle check: when a switch may be
// performed. serverRound reports a pause round of the server for this
// scope: ready when every session is held for it.
func switchBoundary(step *stepSwitch, serverRound func() (forming, ready bool), force *forcedBoundary, natural func() bool) func() bool {
	return func() bool {
		forming, ready := serverRound()
		if ready {
			// A ready pause round is a turn boundary made on purpose: every
			// thread of every session waits at a hook or runs a tool.
			return true
		}
		if step.Enabled() {
			// The server's round decides once it has begun.
			return !forming
		}
		if force.Active() {
			return force.Ready()
		}
		return natural() || force.Ready()
	}
}

// writeBoundary tells the write which gate it needs: none when the sessions
// are held (a ready server round, a forced boundary) or when the write is a
// mid-turn one, the own turn gate otherwise.
func writeBoundary(step *stepSwitch, serverReady func() bool, force *forcedBoundary) (ungated, midTurn bool) {
	if serverReady() || force.Active() {
		return true, false
	}
	if step.Enabled() {
		return true, true
	}
	return false, false
}
