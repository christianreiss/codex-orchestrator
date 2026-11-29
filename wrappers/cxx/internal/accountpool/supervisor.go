// Live account switching inside a running session, engine-agnostic core.
//
// The server keeps one desired account per scope (all sessions sharing one
// credential home). The supervisor learns about a pending directive
// (heartbeat poll, communicator push, /auth responses), waits for a turn
// boundary, flushes the old account's pending native rotation, commits the
// switch server-side and only then writes the new credentials with a strict
// generation CAS. Engines differ only in how they tell a turn boundary, what
// a flush and a write are and how the native CLI adopts the new credentials;
// that is the SwitchAdapter.
//
// Commit and write are two steps on two machines. The server answers a
// repeated commit with the same credentials, and a repair flag next to the
// binding file is set before the commit and cleared by the write, so a lost
// answer, a killed process or a sibling that adopted the new binding all end
// in the same place: a supervisor of the scope writes the bound account's
// head at a turn boundary.
package accountpool

import (
	"context"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"strings"
	"sync"
	"time"
)

// Switch modes a launch advertises with its lease (`switch_modes`). The
// server moves or pauses only scopes whose every live lease advertises one.
const (
	// SwitchModeLive: the native CLI adopts new credentials in place.
	SwitchModeLive = "live"
	// SwitchModeRestart: the wrapper restarts the native backend at an idle
	// point (used for urgent directives only, see SwitchDirective.Urgent).
	SwitchModeRestart = "restart"
)

// Supervisor defaults. They are the knobs Claude has always used.
const (
	DefaultSwitchPollEvery  = 60 * time.Second
	DefaultSwitchGateEvery  = 5 * time.Second
	DefaultSwitchRetryEvery = 15 * time.Second
	// SwitchMinBeat is the shortest gap between two supervisor heartbeats.
	SwitchMinBeat = 2 * time.Second
	// SwitchWriteAttempts bounds CAS writes within one finish attempt.
	SwitchWriteAttempts = 5
	// SwitchFinishTries bounds retries of a committed but unwritten switch
	// (about five minutes at the retry interval).
	SwitchFinishTries = 20
	// DefaultRepairReportAfter is how old the repair flag has to be before
	// the server is told that the credentials are not written. The flag is
	// set before every commit and on every adopted sibling switch and is
	// normally gone within seconds; a busy scope only delays the check that
	// clears it. Reporting a young flag told the server of a missing write
	// after every ordinary switch of a scope with several sessions.
	DefaultRepairReportAfter = 5 * time.Minute
	// DefaultSwitchBusyWait bounds one wait for a turn that started between
	// the commit and the write. Without a bound the supervisor sat in that
	// wait for as long as the scope stayed busy, never counted an attempt and
	// so never told the server that the credentials were not written.
	DefaultSwitchBusyWait = 60 * time.Second
)

// ErrTurnBusy is what SwitchAdapter.Write returns (or wraps) when a turn
// started, so the credentials were not written.
var ErrTurnBusy = errors.New("a turn started; credentials not written")

type turnBusyError struct{ message string }

func (e turnBusyError) Error() string        { return e.message }
func (e turnBusyError) Is(target error) bool { return target == ErrTurnBusy }

// TurnBusyError returns an error with an engine-specific message that
// matches ErrTurnBusy under errors.Is.
func TurnBusyError(message string) error { return turnBusyError{message: message} }

// SwitchOutcome is the result of one attempt at a directive.
type SwitchOutcome int

const (
	SwitchRetry SwitchOutcome = iota
	SwitchDone
	SwitchDropped
	SwitchIncomplete
)

// FlushResult is what the server confirmed about the local credentials.
type FlushResult[G any] struct {
	// Generation is the exact local file with nothing left to upload.
	Generation G
	// Bound is set when that file is a login of another account than the one
	// the server has this scope bound to: the bound account's verified head.
	Bound *LeaseResponse
}

// SwitchPool is the slice of Context the supervisor uses.
type SwitchPool interface {
	Pending() *SwitchDirective
	DropPending(SwitchDirective)
	// DropUnsupported drops d after an account_switch_unsupported_engine
	// refusal: the scope's modes were empty at the commit.
	DropUnsupported(SwitchDirective)
	SwitchWake() <-chan struct{}
}

// SwitchAdapter is one engine's half of a live switch. G is the engine's
// local credential generation (the CAS token of a write). Every method is
// called from the supervisor goroutine only.
type SwitchAdapter[G any] interface {
	// SwitchModes is what this launch can do (SwitchModeLive,
	// SwitchModeRestart); empty: it cannot switch and needs no supervisor.
	SwitchModes() []string
	// Heartbeat renews the lease and refreshes generation and directive.
	Heartbeat(ctx context.Context) error
	// Idle reports that no turn is running in this scope.
	Idle() bool
	// Flush uploads any pending native rotation and returns the exact local
	// generation the server has confirmed. relaxed: the account being left
	// cannot confirm anything (paused, being removed, unverified); it is
	// enough that the server knows, accepted or refused the local file for good.
	Flush(ctx context.Context, relaxed bool) (FlushResult[G], error)
	// Commit performs the server half (Context.CommitSwitch).
	Commit(ctx context.Context, d SwitchDirective) (*LeaseResponse, error)
	// Report tells the server that a committed switch could not be written.
	Report(ctx context.Context, d SwitchDirective) error
	// The repair flag of the scope (Context.MarkRepair and friends).
	MarkRepair()
	ClearRepair()
	RepairPending() bool
	// Apply records the committed switch locally (binding file, Context).
	Apply(res *LeaseResponse) (previousID int64, previousLabel string, err error)
	// Write stores the new credentials with a strict generation CAS while no
	// turn runs. It returns an ErrTurnBusy error when a turn started.
	Write(ctx context.Context, res *LeaseResponse, expected G) (G, bool, error)
	// Matches reports whether the local credentials already are res.Auth (a
	// concurrent sync materialized the committed head first).
	Matches(ctx context.Context, res *LeaseResponse) (G, bool)
	// PauseSync/ResumeSync stop the background auth watcher across the
	// commit so it never runs with a half-switched binding.
	PauseSync()
	ResumeSync()
	// Done runs after the write: notice to the model, log line, native
	// adoption (a restart adapter restarts its backend here).
	Done(previousID int64, previousLabel string, res *LeaseResponse, generation G, reason string)
	// PauseRound returns the round the server asked this session to pause
	// for, and whether every session of the scope has reported paused
	// ("", false: none).
	PauseRound() (round string, ready bool)
	// ReportPause tells the server how the switch of a round ended.
	ReportPause(ctx context.Context, round, state, reason string)
	// ReportRepair repeats the unfinished report for a binding the file does
	// not follow, so the server can pause the scope for it.
	ReportRepair(ctx context.Context) error
	// RepairSince is when the repair flag was set (zero: unknown, never
	// reported).
	RepairSince() time.Time
}

// AttemptObserver is optionally implemented by an adapter that holds
// something for the length of an attempt (Claude's forced boundary holds the
// scope's sessions at their hooks). Settled is called whenever the
// supervisor stops working on the current directive or repair for now: done,
// dropped, failed with an error, or nothing left to do. A committed switch
// whose write is still outstanding keeps what it holds.
type AttemptObserver interface {
	AttemptSettled()
	// Holding reports that the adapter is bringing the scope to rest right
	// now; the supervisor then looks again at the gate pace instead of the
	// poll pace.
	Holding() bool
}

// SuccessorGate is implemented by an adapter whose new credentials only take
// effect through a successor of the native process (a restarted backend, a
// resumed session): Codex, Grok and Kimi in restart mode. A written switch or
// repair completes, clears the repair flag and is announced only once
// SuccessorReady confirms that the native side runs on accountID (0: the
// account the scope is bound to now, asked by the repair check); until then
// the repair flag stays set and the supervisor tries again at every poll
// (cxx 0.9.222). An adapter without it completes on the write (Claude:
// Claude Code rereads the file before its next request).
type SuccessorGate interface {
	SuccessorReady(ctx context.Context, accountID int64) (bool, error)
}

// successorReady asks the adapter's SuccessorGate, if any.
func (s *Supervisor[G]) successorReady(ctx context.Context, accountID int64) (bool, error) {
	gate, ok := s.Adapter.(SuccessorGate)
	if !ok {
		return true, nil
	}
	return gate.SuccessorReady(ctx, accountID)
}

// Supervisor runs the switch loop of one launch over an adapter.
type Supervisor[G any] struct {
	Pool    SwitchPool
	Adapter SwitchAdapter[G]
	Logger  *slog.Logger
	// Zero values take the Default* constants.
	PollEvery         time.Duration
	GateEvery         time.Duration
	RetryEvery        time.Duration
	BusyWait          time.Duration
	RepairReportAfter time.Duration
}

// CommittedSwitch is a switch the server has committed (the directive is
// gone) whose credentials are not on disk yet. The supervisor keeps it and
// retries the write with background sync still paused, so the watcher never
// runs with the new binding over the old account's credentials for long.
type CommittedSwitch[G any] struct {
	Res           *LeaseResponse
	Directive     SwitchDirective
	Expected      G
	Applied       bool
	PreviousID    int64
	PreviousLabel string
	Attempts      int
	// Repair: found by a sync, not committed by this supervisor. There is no
	// directive, and a later flush that finds no mismatch means it is done.
	Repair bool
}

func (s *Supervisor[G]) logger() *slog.Logger {
	if s.Logger != nil {
		return s.Logger
	}
	return slog.New(slog.NewTextHandler(io.Discard, nil))
}

func orDefault(v, def time.Duration) time.Duration {
	if v <= 0 {
		return def
	}
	return v
}

func (s *Supervisor[G]) gateEvery() time.Duration {
	return orDefault(s.GateEvery, DefaultSwitchGateEvery)
}

// Perform is the one place that performs a pending directive. Ordering:
// turn boundary, flush (old account confirmed), commit, write the new
// credentials, record the binding, notify. A rotation is never left
// unflushed: a CAS miss after the commit re-flushes and retries the write.
func (s *Supervisor[G]) Perform(ctx context.Context, directive SwitchDirective) (SwitchOutcome, *CommittedSwitch[G], error) {
	a := s.Adapter
	if !a.Idle() {
		return SwitchRetry, nil, nil
	}
	flushed, err := a.Flush(ctx, directive.LeavesUnusableAccount())
	if err != nil {
		return SwitchRetry, nil, fmt.Errorf("flush current account: %w", err)
	}
	if !a.Idle() {
		return SwitchRetry, nil, nil
	}
	a.PauseSync()
	// From here the server may hold the new binding while the file is still
	// the old account's, also when the answer is lost or this process dies.
	// The flag stays on a refusal too: an earlier attempt may have gone
	// through, and one sync that finds everything in place clears it.
	a.MarkRepair()
	res, err := a.Commit(ctx, directive)
	if err != nil {
		a.ResumeSync()
		if SwitchCommitFinal(err) {
			// The session stays on its current account. The server issues a
			// new directive when the move becomes possible.
			if SwitchErrorCode(err) == "account_switch_unsupported_engine" {
				s.Pool.DropUnsupported(directive)
			} else {
				s.Pool.DropPending(directive)
			}
			return SwitchDropped, nil, err
		}
		return SwitchRetry, nil, fmt.Errorf("commit account switch: %w", err)
	}
	return s.Finish(ctx, &CommittedSwitch[G]{Res: res, Directive: directive, Expected: flushed.Generation})
}

// Finish writes committed credentials, then records the binding (always: the
// server already moved every lease of the scope) and notifies. Background
// sync stays paused while the write is outstanding.
func (s *Supervisor[G]) Finish(ctx context.Context, c *CommittedSwitch[G]) (SwitchOutcome, *CommittedSwitch[G], error) {
	a := s.Adapter
	c.Attempts++
	generation, written := s.write(ctx, c)
	if !c.Applied {
		previousID, previousLabel, err := a.Apply(c.Res)
		if err != nil {
			s.logger().Warn("account binding file not updated", "err", err)
		}
		c.Applied, c.PreviousID, c.PreviousLabel = true, previousID, previousLabel
	}
	if !written {
		if ctx.Err() != nil {
			return SwitchIncomplete, nil, ctx.Err()
		}
		if c.Attempts < SwitchFinishTries {
			return SwitchIncomplete, c, errors.New("account switch committed but the new credentials are not written yet; retrying")
		}
		a.ResumeSync()
		if !c.Repair {
			if err := a.Report(ctx, c.Directive); err != nil {
				s.logger().Warn("unfinished account switch not reported", "err", err)
			}
		}
		// The repair flag is still set: every poll tries again.
		return SwitchIncomplete, nil, errors.New("account switch committed but the new credentials could not be written; retrying at every poll")
	}
	if ready, err := s.successorReady(ctx, c.Res.AccountID); !ready {
		// The credentials are in place, the native side is not on them yet
		// (its successor did not start or did not confirm). Not done: the
		// repair flag stays, nothing is announced, and the next attempt finds
		// the file written (Matches) and asks again.
		if err == nil {
			err = errors.New("successor not ready")
		}
		if c.Attempts < SwitchFinishTries && ctx.Err() == nil {
			return SwitchIncomplete, c, fmt.Errorf("account switch written but the native side has not taken it yet; retrying: %w", err)
		}
		a.ResumeSync()
		return SwitchIncomplete, nil, fmt.Errorf("account switch written but the native side has not taken it; retrying at every poll: %w", err)
	}
	a.ClearRepair()
	a.ResumeSync()
	a.Done(c.PreviousID, c.PreviousLabel, c.Res, generation, c.Directive.Reason)
	return SwitchDone, nil, nil
}

func (s *Supervisor[G]) write(ctx context.Context, c *CommittedSwitch[G]) (G, bool) {
	var zero G
	a := s.Adapter
	logger := s.logger()
	gate := s.gateEvery()
	if c.Attempts > 1 {
		// Already in the file (an earlier attempt or a sibling wrote it, and
		// only the successor was missing): nothing to write, so no quiet
		// scope is needed either. A restart engine whose backend is down
		// never reads idle, and must still reach SuccessorReady.
		if current, ok := a.Matches(ctx, c.Res); ok {
			return current, true
		}
		// Retrying later: wait for a quiet scope and confirm the current
		// local generation (it may hold a newer rotation of the old account).
		if !a.Idle() {
			return zero, false
		}
		flushed, err := a.Flush(ctx, c.Directive.LeavesUnusableAccount())
		if err != nil {
			logger.Warn("re-flush before switched write failed", "err", err)
			return zero, false
		}
		if c.Reflushed(flushed) {
			return flushed.Generation, true
		}
	}
	var busy time.Duration
	for attempt := 0; attempt < SwitchWriteAttempts && ctx.Err() == nil; attempt++ {
		generation, written, err := a.Write(ctx, c.Res, c.Expected)
		if written {
			return generation, true
		}
		if errors.Is(err, ErrTurnBusy) {
			limit := orDefault(s.BusyWait, DefaultSwitchBusyWait)
			// Wait for the turn to end, but not for ever: past the limit the
			// attempt goes back to the caller, which counts it, retries later
			// and reports a write that never gets its turn.
			for waiting := true; waiting; waiting = !a.Idle() {
				if busy += gate; busy > limit {
					return zero, false
				}
				if !sleepCtx(ctx, gate) {
					return zero, false
				}
			}
			attempt--
			continue
		}
		if err != nil {
			logger.Warn("switched credentials not written", "err", err)
		}
		if current, ok := a.Matches(ctx, c.Res); ok {
			return current, true
		}
		// A native rotation landed after the flush: upload it before the
		// committed credentials may replace it.
		flushed, err := a.Flush(ctx, c.Directive.LeavesUnusableAccount())
		if err != nil {
			logger.Warn("re-flush before switched write failed", "err", err)
			if !sleepCtx(ctx, gate) {
				break
			}
			continue
		}
		if c.Reflushed(flushed) {
			return flushed.Generation, true
		}
	}
	return zero, false
}

// Reflushed takes over a later flush and reports whether the write is already
// done. The server answers by its current binding: when it meanwhile serves a
// newer head, or the scope moved on to yet another account, that is what gets
// written. A repair ends when the server no longer sees a mismatch.
func (c *CommittedSwitch[G]) Reflushed(flushed FlushResult[G]) bool {
	c.Expected = flushed.Generation
	if bound := flushed.Bound; bound != nil {
		next := *bound
		if next.AccountID == c.Res.AccountID {
			if next.AccountLabel == "" {
				next.AccountLabel = c.Res.AccountLabel
			}
			next.BindingGeneration = c.Res.BindingGeneration
		} else {
			c.Applied = false
		}
		c.Res = &next
		return false
	}
	return c.Repair
}

// RepairOverdue reports that the repair flag is old enough to mean a write
// that is really outstanding.
func (s *Supervisor[G]) RepairOverdue() bool {
	since := s.Adapter.RepairSince()
	if since.IsZero() {
		return false
	}
	return time.Since(since) >= orDefault(s.RepairReportAfter, DefaultRepairReportAfter)
}

func (s *Supervisor[G]) reportPause(ctx context.Context, round, state, reason string) {
	if round != "" {
		s.Adapter.ReportPause(ctx, round, state, reason)
	}
}

func sleepCtx(ctx context.Context, d time.Duration) bool {
	timer := time.NewTimer(d)
	defer timer.Stop()
	select {
	case <-ctx.Done():
		return false
	case <-timer.C:
		return true
	}
}

// Run polls for directives (pushes shorten the wait) and keeps retrying a
// pending one until it is done, dropped or replaced. It returns when ctx ends.
func (s *Supervisor[G]) Run(ctx context.Context) {
	a := s.Adapter
	logger := s.logger()
	pollEvery := orDefault(s.PollEvery, DefaultSwitchPollEvery)
	poll := time.NewTicker(pollEvery)
	defer poll.Stop()
	wake := s.Pool.SwitchWake()
	var lastBeat time.Time
	// A committed switch still being written keeps sync paused; at exit the
	// launch stops the watcher for good and the post-run sync takes over.
	var committed *CommittedSwitch[G]
	var lastRepairReport time.Time
	// flushedRound is the pause round whose early flush has run.
	var flushedRound string
	// repair looks for a binding the credentials file does not follow yet: a
	// predecessor died between its commit and its write, a sibling's switch
	// was adopted, or a background sync saw another account's login.
	repair := func() *CommittedSwitch[G] {
		if !a.RepairPending() {
			return nil
		}
		if !a.Idle() {
			// The scope is busy, so nothing can be checked. A flag that has
			// been there for minutes means the file has not followed its
			// binding for that long: the server hears it at every poll and
			// can pause the scope for the write. A young flag says nothing.
			if s.RepairOverdue() && time.Since(lastRepairReport) >= pollEvery {
				lastRepairReport = time.Now()
				if err := a.ReportRepair(ctx); err != nil {
					logger.Debug("unfinished account repair not reported", "err", err)
				}
			}
			return nil
		}
		// Inside a ready pause round every session is held until somebody
		// says how it ended. This check is that somebody when there is no
		// directive: whatever it finds, the round must not run to its
		// deadline for nothing.
		round, ready := a.PauseRound()
		if !ready {
			round = ""
		}
		flushed, err := a.Flush(ctx, false)
		if err != nil {
			logger.Debug("account repair check failed", "err", err)
			s.reportPause(ctx, round, PauseStateFailed, "flush: "+err.Error())
			return nil
		}
		if flushed.Bound == nil {
			// The file already belongs to the bound account. A native side
			// that has not taken it yet (SuccessorGate) keeps the flag.
			if ready, err := s.successorReady(ctx, 0); !ready {
				logger.Debug("account repair: credentials follow the binding, the native side does not yet", "err", err)
				s.reportPause(ctx, round, PauseStateFailed, "successor not ready")
				return nil
			}
			a.ClearRepair()
			s.reportPause(ctx, round, PauseStateDone, "")
			return nil
		}
		a.PauseSync()
		return &CommittedSwitch[G]{Res: flushed.Bound, Expected: flushed.Generation, Repair: true,
			Directive: SwitchDirective{Reason: "an earlier switch whose credentials had not been written"}}
	}
	beat := func() {
		if time.Since(lastBeat) < SwitchMinBeat {
			return
		}
		lastBeat = time.Now()
		if err := a.Heartbeat(ctx); err != nil {
			logger.Debug("account heartbeat failed", "err", err)
		}
	}
	holding := func() bool {
		o, ok := a.(AttemptObserver)
		return ok && o.Holding()
	}
	for {
		var gate <-chan time.Time
		var timer *time.Timer
		if holding() {
			timer = time.NewTimer(s.gateEvery())
			gate = timer.C
		}
		select {
		case <-ctx.Done():
			if timer != nil {
				timer.Stop()
			}
			return
		case <-poll.C:
			beat()
		case <-wake:
			beat()
		case <-gate:
		}
		if timer != nil {
			timer.Stop()
		}
		// Asked to pause: check the flush now, while the other sessions are
		// still coming to rest. A flush that cannot succeed ends the round at
		// once instead of holding every session for the whole budget.
		if round, ready := a.PauseRound(); round != "" && !ready && round != flushedRound && committed == nil {
			flushedRound = round
			if pending := s.Pool.Pending(); pending != nil || a.RepairPending() {
				relaxed := pending != nil && pending.LeavesUnusableAccount()
				if _, err := a.Flush(ctx, relaxed); err != nil {
					logger.Warn("account pause: credentials cannot be flushed", "err", err)
					s.reportPause(ctx, round, PauseStateFailed, "flush: "+err.Error())
				}
			}
		}
		waiting := false
		if s.Pool.Pending() == nil {
			committed = repair()
			// A repair waiting for its forced boundary keeps the hold.
			waiting = committed == nil && a.RepairPending() && holding()
		}
		settled := func() {
			if o, ok := a.(AttemptObserver); ok {
				o.AttemptSettled()
			}
		}
		for ctx.Err() == nil && (committed != nil || s.Pool.Pending() != nil) {
			var outcome SwitchOutcome
			var err error
			// The round this attempt runs in, if the scope is paused for one.
			round, ready := a.PauseRound()
			if !ready {
				round = ""
			}
			if committed != nil {
				outcome, committed, err = s.Finish(ctx, committed)
			} else {
				outcome, committed, err = s.Perform(ctx, *s.Pool.Pending())
			}
			if err != nil {
				logger.Warn("live account switch", "outcome", outcome, "err", err)
			}
			switch {
			case round == "":
			case outcome == SwitchDone:
				// Written: the server releases every session of the scope.
				s.reportPause(ctx, round, PauseStateDone, "")
			case outcome == SwitchRetry && err != nil:
				// Flush or commit failed. Nobody else will finish this round,
				// so it ends now. A commit another session won (dropped) and a
				// write still being retried are not failures of the round.
				s.reportPause(ctx, round, PauseStateFailed, err.Error())
			}
			if outcome != SwitchRetry && committed == nil {
				break
			}
			wait := s.gateEvery()
			if err != nil {
				wait = orDefault(s.RetryEvery, DefaultSwitchRetryEvery)
				if committed == nil {
					// Nobody is held through a retry wait for nothing.
					settled()
				}
			}
			select {
			case <-ctx.Done():
				return
			case <-time.After(wait):
			case <-poll.C:
				beat()
			case <-wake:
				beat()
			}
		}
		if committed == nil && !waiting {
			settled()
		}
	}
}

// StartSupervisor runs a supervisor for one launch in the background and
// returns an idempotent stop that waits for it. A launch whose adapter
// advertises no switch mode gets no supervisor (a no-op stop). Phase-2
// engines call this after the lease is acquired, with the same pool the
// launch heartbeats.
func StartSupervisor[G any](ctx context.Context, pool SwitchPool, adapter SwitchAdapter[G], logger *slog.Logger) func() {
	if pool == nil || adapter == nil || len(adapter.SwitchModes()) == 0 {
		return func() {}
	}
	s := &Supervisor[G]{Pool: pool, Adapter: adapter, Logger: logger}
	sctx, cancel := context.WithCancel(ctx)
	done := make(chan struct{})
	go func() {
		defer close(done)
		s.Run(sctx)
	}()
	stopped := false
	return func() {
		if stopped {
			return
		}
		stopped = true
		cancel()
		<-done
	}
}

// StartArmedSupervisor is StartSupervisor followed, only when a supervisor
// runs, by lease.ArmSwitch with the adapter's modes: the lease states
// `switch_modes` once something executes them, and never for a launch whose
// supervisor did not start (cxx 0.9.222). A failed statement is repeated by
// the heartbeats. The returned stop ends the supervisor and withdraws the
// local claim, so a heartbeat after it states none.
func StartArmedSupervisor[G any](ctx context.Context, lease *Context, client Client, pool SwitchPool, adapter SwitchAdapter[G], logger *slog.Logger) func() {
	if lease == nil || pool == nil || adapter == nil || len(adapter.SwitchModes()) == 0 {
		// Nothing will execute a switch: a lease acquired as pending says
		// so now (cxx 0.9.223).
		if err := lease.SettleArming(ctx, client); err != nil && logger != nil {
			logger.Debug("account switch arming not settled; the heartbeat repeats it", "err", err)
		}
		return func() {}
	}
	stop := StartSupervisor(ctx, pool, adapter, logger)
	if err := lease.ArmSwitch(ctx, client, adapter.SwitchModes()); err != nil && logger != nil {
		logger.Debug("account switch modes not stated yet; the heartbeat repeats it", "err", err)
	}
	return func() {
		stop()
		lease.mu.Lock()
		lease.armedModes = nil
		lease.mu.Unlock()
	}
}

// ArmPollEvery is how often ArmWhenReady looks at its readiness check.
var ArmPollEvery = 250 * time.Millisecond

// ArmWhenReady states modes with lease once ready reports true, looking every
// ArmPollEvery for at most within; when it never does, the lease claims
// nothing. For a launch whose supervisor runs but whose switch also needs a
// backend that may not come up (Codex: the wrapper-owned app-server the
// restart mode restarts). The returned stop waits for the watcher and
// withdraws the local claim.
func ArmWhenReady(ctx context.Context, lease *Context, client Client, modes []string, ready func() bool, within time.Duration) func() {
	if lease == nil || len(modes) == 0 || ready == nil {
		return func() {}
	}
	actx, cancel := context.WithCancel(ctx)
	done := make(chan struct{})
	go func() {
		defer close(done)
		deadline := time.Now().Add(within)
		for !ready() {
			if time.Now().After(deadline) {
				// What the switch needs never came up: a pending lease
				// says it cannot switch (cxx 0.9.223).
				_ = lease.SettleArming(actx, client)
				return
			}
			if !sleepCtx(actx, ArmPollEvery) {
				return
			}
		}
		_ = lease.ArmSwitch(actx, client, modes)
	}()
	var once sync.Once
	return func() {
		once.Do(func() {
			cancel()
			<-done
			lease.mu.Lock()
			lease.armedModes = nil
			lease.mu.Unlock()
		})
	}
}

// LiveSwitchWhen is when a live switch of engine takes effect in its running
// sessions (cxx 0.9.223 wording, also for CLI and status lines). Claude
// switches at once, also inside a running turn: the next model request of
// every session sharing the credentials uses the new login, and a request
// already in flight finishes on the old one. Codex and Kimi restart their
// backend at an idle point; Grok switches live once its leader is idle.
func LiveSwitchWhen(engine string) string {
	switch engine {
	case "claude":
		return "within seconds, at the next request, also inside a running turn"
	case "grok":
		return "live, once its Grok sessions are idle"
	case "codex", "kimi":
		return "at the next idle point, by restarting the backend"
	}
	return "live"
}

// AccountName renders an account for model-facing notices.
func AccountName(id int64, label string) string {
	label = strings.TrimSpace(label)
	if label == "" {
		return fmt.Sprintf("#%d", id)
	}
	return fmt.Sprintf("%s (#%d)", label, id)
}

// SwitchNotice is the model-facing text after a live switch. engine is the
// display name ("Claude", "Codex", "Grok", "Kimi Code").
func SwitchNotice(engine string, previousID int64, previousLabel string, nextID int64, nextLabel, reason string) string {
	if reason == "" {
		reason = "policy"
	}
	return fmt.Sprintf("The %s account for this session was switched from %s to %s (reason: %s). Keep working; the next request runs on the new account and rebuilds the prompt cache once.",
		engine, AccountName(previousID, previousLabel), AccountName(nextID, nextLabel), reason)
}

// RepairNotice is the text when the credentials caught up with a binding
// this session already had.
func RepairNotice(engine string, id int64, label string) string {
	return fmt.Sprintf("The %s credentials of this session were replaced by those of %s, the account it is bound to; an earlier account switch had not reached the credentials file. Keep working; the next request runs on that account and rebuilds the prompt cache once.",
		engine, AccountName(id, label))
}
