// Live Claude account switching inside a running session.
//
// The server keeps one desired account per scope (all sessions sharing
// ~/.claude). The engine-agnostic supervisor (accountpool.Supervisor) learns
// about a pending directive (heartbeat poll, communicator push, /auth
// responses), flushes the old account's pending native rotation, commits the
// switch server-side and only then writes the new credentials. Claude Code
// reloads the credentials file when its mtime changes, before its next model
// request, also inside a running turn; so the write happens at once, mid-turn
// (account_step.go), and a turn boundary is only the fallback.
//
// This file is Claude's adapter: accountSwitchDeps holds the Claude steps as
// functions (replaceable in tests), and the names below are thin wrappers
// over the shared core so the Claude behaviour stays exactly what it was.
package lifecycle

import (
	"context"
	"log/slog"
	"sync"
	"time"

	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/accountpool"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/claude"
)

const (
	accountSwitchPollEvery  = accountpool.DefaultSwitchPollEvery
	accountSwitchGateEvery  = accountpool.DefaultSwitchGateEvery
	accountSwitchRetryEvery = accountpool.DefaultSwitchRetryEvery
	accountSwitchMinBeat    = accountpool.SwitchMinBeat
	accountSwitchWrites     = accountpool.SwitchWriteAttempts
	// accountSwitchFinishTries bounds retries of a committed but unwritten
	// switch (about five minutes at the retry interval).
	accountSwitchFinishTries = accountpool.SwitchFinishTries
	accountAdoptSettle       = 10 * time.Second
	// accountRepairReportAfter: see accountpool.DefaultRepairReportAfter.
	accountRepairReportAfter = accountpool.DefaultRepairReportAfter
	// accountSwitchBusyWait: see accountpool.DefaultSwitchBusyWait.
	accountSwitchBusyWait = accountpool.DefaultSwitchBusyWait
)

// errTurnBusy matches accountpool.ErrTurnBusy under errors.Is.
var errTurnBusy = accountpool.TurnBusyError("a Claude turn started; credentials not written")

type switchOutcome = accountpool.SwitchOutcome

const (
	switchRetry      = accountpool.SwitchRetry
	switchDone       = accountpool.SwitchDone
	switchDropped    = accountpool.SwitchDropped
	switchIncomplete = accountpool.SwitchIncomplete
)

// flushResult is what the server confirmed about the local credentials.
type flushResult = accountpool.FlushResult[claude.AuthGeneration]

// switchPool is the slice of accountpool.Context the supervisor uses.
type switchPool = accountpool.SwitchPool

// accountSwitchDeps isolates every step of a live switch, both for tests and
// so a transcript-resume fallback can replace performAccountSwitch without
// touching discovery or fencing.
type accountSwitchDeps struct {
	pool switchPool
	// force is the forced boundary of the scope (account_force.go); nil in
	// tests that drive idle themselves.
	force     *forcedBoundary
	heartbeat func(context.Context) error
	// idle reports that no Claude turn is running in this scope.
	idle func() bool
	// flush uploads any pending native rotation and returns the exact local
	// generation the server has confirmed. relaxed: the account being left
	// cannot confirm anything (paused, being removed, unverified); it is
	// enough that the server knows, accepted or refused the local file for good.
	flush  func(ctx context.Context, relaxed bool) (flushResult, error)
	commit func(context.Context, accountpool.SwitchDirective) (*accountpool.LeaseResponse, error)
	// report tells the server that a committed switch could not be written.
	report func(context.Context, accountpool.SwitchDirective) error
	// The repair flag of the scope (accountpool.Context.MarkRepair).
	markRepair    func()
	clearRepair   func()
	repairPending func() bool
	// apply records the committed switch locally (binding file, Context).
	apply func(*accountpool.LeaseResponse) (int64, string, error)
	// write stores the new credentials with a strict generation CAS while
	// no turn runs. It returns errTurnBusy when a turn started.
	write func(context.Context, *accountpool.LeaseResponse, claude.AuthGeneration) (claude.AuthGeneration, bool, error)
	// matches reports whether the local credentials already are res.Auth
	// (a concurrent sync materialized the committed head first).
	matches func(context.Context, *accountpool.LeaseResponse) (claude.AuthGeneration, bool)
	// pauseSync/resumeSync stop the background auth watcher across the
	// commit so it never runs with a half-switched binding.
	pauseSync  func()
	resumeSync func()
	done       func(previousID int64, previousLabel string, res *accountpool.LeaseResponse, generation claude.AuthGeneration, reason string)
	// Pause rounds (account_pause.go). All optional.
	// pauseRound returns the round the server asked this session to pause
	// for, and whether every session of the scope has reported paused.
	pauseRound func() (round string, ready bool)
	// pauseReport tells the server how the switch of a round ended.
	pauseReport func(ctx context.Context, round, state, reason string)
	// reportRepair repeats the unfinished report for a binding the file does
	// not follow, so the server can pause the scope for it. repairSince is
	// when the repair flag was set (zero: unknown, never reported).
	reportRepair func(context.Context) error
	repairSince  func() time.Time
	// repairReportAfter overrides accountRepairReportAfter (tests).
	repairReportAfter time.Duration
	logger            *slog.Logger
	pollEvery         time.Duration
	gateEvery         time.Duration
	retryEvery        time.Duration
	// busyWait overrides accountSwitchBusyWait (tests).
	busyWait time.Duration
}

// claudeSwitchAdapter is accountpool.SwitchAdapter over accountSwitchDeps.
// It reads the deps on every call, so tests may replace a step at any time.
type claudeSwitchAdapter struct{ d *accountSwitchDeps }

var _ accountpool.SwitchAdapter[claude.AuthGeneration] = claudeSwitchAdapter{}

// SwitchModes: Claude advertises nothing; the server always lets Claude
// scopes switch live (its wire behaviour predates switch modes).
func (a claudeSwitchAdapter) SwitchModes() []string               { return nil }
func (a claudeSwitchAdapter) Heartbeat(ctx context.Context) error { return a.d.heartbeat(ctx) }
func (a claudeSwitchAdapter) Idle() bool                          { return a.d.idle() }
func (a claudeSwitchAdapter) Flush(ctx context.Context, relaxed bool) (flushResult, error) {
	return a.d.flush(ctx, relaxed)
}
func (a claudeSwitchAdapter) Commit(ctx context.Context, d accountpool.SwitchDirective) (*accountpool.LeaseResponse, error) {
	return a.d.commit(ctx, d)
}
func (a claudeSwitchAdapter) Report(ctx context.Context, d accountpool.SwitchDirective) error {
	return a.d.report(ctx, d)
}
func (a claudeSwitchAdapter) MarkRepair()         { a.d.markRepair() }
func (a claudeSwitchAdapter) ClearRepair()        { a.d.clearRepair() }
func (a claudeSwitchAdapter) RepairPending() bool { return a.d.repairPending() }
func (a claudeSwitchAdapter) Apply(res *accountpool.LeaseResponse) (int64, string, error) {
	return a.d.apply(res)
}
func (a claudeSwitchAdapter) Write(ctx context.Context, res *accountpool.LeaseResponse, expected claude.AuthGeneration) (claude.AuthGeneration, bool, error) {
	return a.d.write(ctx, res, expected)
}
func (a claudeSwitchAdapter) Matches(ctx context.Context, res *accountpool.LeaseResponse) (claude.AuthGeneration, bool) {
	return a.d.matches(ctx, res)
}
func (a claudeSwitchAdapter) PauseSync()  { a.d.pauseSync() }
func (a claudeSwitchAdapter) ResumeSync() { a.d.resumeSync() }
func (a claudeSwitchAdapter) Done(previousID int64, previousLabel string, res *accountpool.LeaseResponse, generation claude.AuthGeneration, reason string) {
	a.d.done(previousID, previousLabel, res, generation, reason)
}
func (a claudeSwitchAdapter) PauseRound() (string, bool) {
	if a.d.pauseRound == nil {
		return "", false
	}
	return a.d.pauseRound()
}
func (a claudeSwitchAdapter) ReportPause(ctx context.Context, round, state, reason string) {
	if a.d.pauseReport != nil {
		a.d.pauseReport(ctx, round, state, reason)
	}
}

// AttemptSettled releases a forced boundary (accountpool.AttemptObserver).
func (a claudeSwitchAdapter) AttemptSettled() { a.d.force.Release() }

// Holding reports a forced boundary in progress.
func (a claudeSwitchAdapter) Holding() bool { return a.d.force.Holding() }

func (a claudeSwitchAdapter) ReportRepair(ctx context.Context) error {
	if a.d.reportRepair == nil {
		return nil
	}
	return a.d.reportRepair(ctx)
}
func (a claudeSwitchAdapter) RepairSince() time.Time {
	if a.d.repairSince == nil {
		return time.Time{}
	}
	return a.d.repairSince()
}

func (d *accountSwitchDeps) supervisor() *accountpool.Supervisor[claude.AuthGeneration] {
	return &accountpool.Supervisor[claude.AuthGeneration]{
		Pool:              d.pool,
		Adapter:           claudeSwitchAdapter{d},
		Logger:            d.logger,
		PollEvery:         d.pollEvery,
		GateEvery:         d.gateEvery,
		RetryEvery:        d.retryEvery,
		BusyWait:          d.busyWait,
		RepairReportAfter: d.repairReportAfter,
	}
}

// committedSwitch is accountpool.CommittedSwitch with the field names the
// Claude tests use.
type committedSwitch struct {
	res           *accountpool.LeaseResponse
	directive     accountpool.SwitchDirective
	expected      claude.AuthGeneration
	applied       bool
	previousID    int64
	previousLabel string
	attempts      int
	// repair: found by a sync, not committed by this supervisor. There is no
	// directive, and a later flush that finds no mismatch means it is done.
	repair bool
}

func (c *committedSwitch) core() *accountpool.CommittedSwitch[claude.AuthGeneration] {
	return &accountpool.CommittedSwitch[claude.AuthGeneration]{
		Res: c.res, Directive: c.directive, Expected: c.expected, Applied: c.applied,
		PreviousID: c.previousID, PreviousLabel: c.previousLabel, Attempts: c.attempts, Repair: c.repair,
	}
}

func (c *committedSwitch) set(s *accountpool.CommittedSwitch[claude.AuthGeneration]) {
	c.res, c.directive, c.expected, c.applied = s.Res, s.Directive, s.Expected, s.Applied
	c.previousID, c.previousLabel, c.attempts, c.repair = s.PreviousID, s.PreviousLabel, s.Attempts, s.Repair
}

func fromCore(s *accountpool.CommittedSwitch[claude.AuthGeneration]) *committedSwitch {
	if s == nil {
		return nil
	}
	c := &committedSwitch{}
	c.set(s)
	return c
}

// performAccountSwitch is the one place that performs a pending directive
// (accountpool.Supervisor.Perform).
func performAccountSwitch(ctx context.Context, d *accountSwitchDeps, directive accountpool.SwitchDirective) (switchOutcome, *committedSwitch, error) {
	outcome, next, err := d.supervisor().Perform(ctx, directive)
	return outcome, fromCore(next), err
}

// finishAccountSwitch writes committed credentials, then records the binding
// and notifies (accountpool.Supervisor.Finish).
func finishAccountSwitch(ctx context.Context, d *accountSwitchDeps, c *committedSwitch) (switchOutcome, *committedSwitch, error) {
	state := c.core()
	outcome, next, err := d.supervisor().Finish(ctx, state)
	c.set(state)
	if next == nil {
		return outcome, nil, err
	}
	return outcome, c, err
}

// reflushed takes over a later flush and reports whether the write is already
// done (accountpool.CommittedSwitch.Reflushed).
func (c *committedSwitch) reflushed(flushed flushResult) bool {
	state := c.core()
	done := state.Reflushed(flushed)
	c.set(state)
	return done
}

// repairOverdue reports that the repair flag is old enough to mean a write
// that is really outstanding.
func (d *accountSwitchDeps) repairOverdue() bool {
	return d.supervisor().RepairOverdue()
}

func sleepContext(ctx context.Context, d time.Duration) bool {
	timer := time.NewTimer(d)
	defer timer.Stop()
	select {
	case <-ctx.Done():
		return false
	case <-timer.C:
		return true
	}
}

// runAccountSwitcher polls for directives (pushes shorten the wait) and keeps
// retrying a pending one until it is done, dropped or replaced.
func runAccountSwitcher(ctx context.Context, d *accountSwitchDeps) {
	d.supervisor().Run(ctx)
}

// restartableAuthWatch lets the switch supervisor re-register the mid-session
// auth watcher with the new account binding (the communicator job carries the
// account captured at registration).
type restartableAuthWatch struct {
	mu      sync.Mutex
	start   func() func()
	stop    func()
	paused  bool
	stopped bool
}

func (w *restartableAuthWatch) Start() {
	w.mu.Lock()
	defer w.mu.Unlock()
	if w.stop == nil && !w.stopped {
		w.stop = w.start()
	}
}

func (w *restartableAuthWatch) Pause() {
	w.mu.Lock()
	defer w.mu.Unlock()
	if w.stop != nil {
		w.stop()
		w.stop = nil
		w.paused = true
	}
}

// Resume restarts a paused watcher; Restart forces a fresh registration.
func (w *restartableAuthWatch) Resume() {
	w.mu.Lock()
	defer w.mu.Unlock()
	if w.paused && !w.stopped {
		w.stop = w.start()
		w.paused = false
	}
}

func (w *restartableAuthWatch) Restart() {
	w.mu.Lock()
	defer w.mu.Unlock()
	if w.stop == nil || w.stopped {
		return
	}
	w.stop()
	w.stop = w.start()
}

// Stop ends the watcher for good (post-run upload follows).
func (w *restartableAuthWatch) Stop() {
	w.mu.Lock()
	defer w.mu.Unlock()
	w.stopped = true
	if w.stop != nil {
		w.stop()
		w.stop = nil
	}
}

// accountRepairNotice is the text when the credentials caught up with a
// binding this session already had.
func accountRepairNotice(id int64, label string) string {
	return accountpool.RepairNotice("Claude", id, label)
}

// accountSwitchNotice is the model-facing text, delivered at the next prompt
// hook or agent MCP tool result like every credential notice.
func accountSwitchNotice(previousID int64, previousLabel string, nextID int64, nextLabel, reason string) string {
	return accountpool.SwitchNotice("Claude", previousID, previousLabel, nextID, nextLabel, reason)
}
