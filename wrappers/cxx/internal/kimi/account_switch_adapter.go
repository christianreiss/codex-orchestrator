package kimi

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"time"

	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/accountpool"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/authnotice"
)

// SwitchIdleSettle is how long the hooks must have reported no running turn
// before a restart may stop kimi-code. The Stop poll hook reports the end of
// a turn before a queued continuation's TurnStarted arrives.
const SwitchIdleSettle = 3 * time.Second

// SwitchRuntime is the slice of Runtime the switch adapter uses.
type SwitchRuntime interface {
	Account() int64
	CredentialDigest() string
	LiveCompatible(raw json.RawMessage) (bool, error)
	SwitchApply(ctx context.Context, res *accountpool.LeaseResponse, expected string) (string, error)
	BoundProjection(ctx context.Context) (*accountpool.LeaseResponse, error)
	// RestoreProjection puts the last complete projection back when a
	// failed write left the private home half changed (nil: it is whole).
	RestoreProjection() error
}

// NativeRestarter stops the running kimi-code process for a switch and
// starts it again on the same native session (`-S session_<UUID>`).
type NativeRestarter interface {
	// Stop ends the running native process and waits until it exited.
	Stop(ctx context.Context) error
	// Resume starts it again, resuming the same native session.
	Resume()
	// Stopped reports whether a Stop is in effect (no Resume and no restart
	// timeout started kimi-code again since).
	Stopped() bool
	// WhileStopped runs write only while kimi-code is held down for the
	// switch, fenced against the restart's preparation and start.
	WhileStopped(write func() error) error
	// Running reports a started kimi-code that no Stop is ending.
	Running() bool
}

// SwitchAdapter is Kimi Code's half of an account switch inside a running
// launch; its generation is the access-token digest of the projection in the
// launch's private KIMI_CODE_HOME.
//
// It advertises SwitchModeRestart only (interactive launches with hook
// evidence; see SwitchModes). kimi-code re-reads the credentials file on every
// request, but X-Msh-Device-Id, region and base_url are fixed at process
// start and every Kimi login has its own device id. So after the commit the
// adapter rewrites the projection in place only when the new account shares
// the running process's device id, OAuth host and base URL; otherwise it stops
// kimi-code at the idle turn before the new projection reaches the file and
// starts it again with `-S <session>`. A restart is visible, so only urgent
// directives are acted on (UrgentOnly); balancing moves wait for the next
// launch. Kimi cannot inject a prompt while idle: Done leaves a notice that
// the next prompt hook shows.
type SwitchAdapter struct {
	accountpool.NoSwitchAdapter[string]
	// Modes is what this launch advertises; empty: no supervisor runs.
	Modes   []string
	Pool    *accountpool.Context
	Client  accountpool.Client
	Runtime SwitchRuntime
	// TurnIdle is the hook evidence of the root turn (known=false: none).
	TurnIdle  func() (idle, known bool, since time.Time)
	Restarter NativeRestarter
	// PauseSyncFn/ResumeSyncFn stop and restart the readiness loop and the
	// communicator auth watch across the commit.
	PauseSyncFn  func()
	ResumeSyncFn func()
	Logger       *slog.Logger
	// Now is the clock (tests).
	Now func() time.Time
	// SuccessorAck reports that a kimi-code started after since confirmed
	// the launch's native session (its SessionStart hook reported that exact
	// session). Without it the restarter's own start is the only evidence.
	SuccessorAck func(since time.Time) bool
	// SuccessorWait bounds one wait for that confirmation
	// (DefaultSuccessorWait when zero).
	SuccessorWait time.Duration
	// Adoption sends the native adoption report (nil: one is made from Pool
	// and Client on first use).
	Adoption *accountpool.AdoptionWatch

	// restarted: the last write needed the restart (for Done's log line).
	restarted bool
	// awaitSince is when a restart write stopped kimi-code for the new
	// account; until a successor confirms, the switch is not done (zero:
	// nothing awaited).
	awaitSince time.Time
}

// DefaultSuccessorWait bounds one SuccessorReady wait for the resumed
// kimi-code's SessionStart; the supervisor asks again at its next attempt.
const DefaultSuccessorWait = 45 * time.Second

// successorPoll is how often SuccessorReady looks again.
var successorPoll = 100 * time.Millisecond

var _ accountpool.SwitchAdapter[string] = (*SwitchAdapter)(nil)

func (a *SwitchAdapter) now() time.Time {
	if a.Now != nil {
		return a.Now()
	}
	return time.Now()
}

func (a *SwitchAdapter) logger() *slog.Logger {
	if a.Logger != nil {
		return a.Logger
	}
	return slog.New(slog.NewTextHandler(io.Discard, nil))
}

// stopped: a Write stopped kimi-code and it has not been started again.
func (a *SwitchAdapter) stopped() bool { return a.Restarter != nil && a.Restarter.Stopped() }

func (a *SwitchAdapter) SwitchModes() []string { return append([]string(nil), a.Modes...) }

func (a *SwitchAdapter) Heartbeat(ctx context.Context) error {
	return a.Pool.Heartbeat(ctx, a.Client)
}

// Idle: the hooks reported the end of the root turn at least SwitchIdleSettle
// ago. No evidence is busy: a restart must never cut a turn off.
func (a *SwitchAdapter) Idle() bool {
	if a.TurnIdle == nil {
		return false
	}
	idle, known, since := a.TurnIdle()
	return known && idle && !since.IsZero() && a.now().Sub(since) >= SwitchIdleSettle
}

// Flush has nothing to upload: the server is the single Kimi refresher and
// the host only holds access-only projections. It returns the file's
// generation and, when the runtime still holds another account than the one
// the scope is bound to (an adopted commit whose answer was lost), that
// account's projection so the supervisor writes it.
func (a *SwitchAdapter) Flush(ctx context.Context, _ bool) (accountpool.FlushResult[string], error) {
	generation := a.Runtime.CredentialDigest()
	if generation == "" {
		return accountpool.FlushResult[string]{}, errors.New("Kimi credentials file is missing")
	}
	bound, _ := a.Pool.Binding()
	if bound <= 0 || bound == a.Runtime.Account() {
		return accountpool.FlushResult[string]{Generation: generation}, nil
	}
	fctx, cancel := context.WithTimeout(ctx, 20*time.Second)
	defer cancel()
	res, err := a.Runtime.BoundProjection(fctx)
	if err != nil {
		return accountpool.FlushResult[string]{}, err
	}
	return accountpool.FlushResult[string]{Generation: generation, Bound: res}, nil
}

func (a *SwitchAdapter) Commit(ctx context.Context, d accountpool.SwitchDirective) (*accountpool.LeaseResponse, error) {
	cctx, cancel := context.WithTimeout(ctx, 20*time.Second)
	defer cancel()
	return a.Pool.CommitSwitch(cctx, a.Client, d)
}

func (a *SwitchAdapter) Report(ctx context.Context, d accountpool.SwitchDirective) error {
	rctx, cancel := context.WithTimeout(ctx, 20*time.Second)
	defer cancel()
	return a.Pool.ReportUnfinishedSwitch(rctx, a.Client, d)
}

func (a *SwitchAdapter) MarkRepair()            { a.Pool.MarkRepair() }
func (a *SwitchAdapter) ClearRepair()           { a.Pool.ClearRepair() }
func (a *SwitchAdapter) RepairPending() bool    { return a.Pool.RepairPending() }
func (a *SwitchAdapter) RepairSince() time.Time { return a.Pool.RepairSince() }
func (a *SwitchAdapter) ReportRepair(ctx context.Context) error {
	rctx, cancel := context.WithTimeout(ctx, 20*time.Second)
	defer cancel()
	return a.Pool.ReportUnfinishedRepair(rctx, a.Client)
}

func (a *SwitchAdapter) Apply(res *accountpool.LeaseResponse) (int64, string, error) {
	return a.Pool.ApplySwitch(res)
}

// Write stores the committed projection. A pair the running process can
// adopt is written in place; any other pair stops kimi-code first, so no
// request ever carries the new token with the old device id or region.
func (a *SwitchAdapter) Write(ctx context.Context, res *accountpool.LeaseResponse, expected string) (string, bool, error) {
	live, err := a.Runtime.LiveCompatible(res.Auth)
	if err != nil {
		return "", false, err
	}
	if live && !a.stopped() {
		digest, err := a.Runtime.SwitchApply(ctx, res, expected)
		if err != nil {
			return "", false, err
		}
		a.restarted = false
		return digest, true, nil
	}
	if a.Restarter == nil {
		return "", false, errors.New("Kimi account switch needs a restart, and this launch cannot restart kimi-code")
	}
	if !a.stopped() {
		if !a.Idle() {
			return "", false, accountpool.TurnBusyError("a Kimi turn started; kimi-code not restarted")
		}
		if err := a.Restarter.Stop(ctx); err != nil {
			return "", false, err
		}
	}
	// The write runs only while kimi-code is held down, never while the
	// restart prepares or starts it.
	var digest string
	coherent := true
	err = a.Restarter.WhileStopped(func() error {
		// An earlier attempt may have left the private home half changed.
		if err := a.Runtime.RestoreProjection(); err != nil {
			coherent = false
			return err
		}
		written, err := a.Runtime.SwitchApply(ctx, res, expected)
		if err != nil {
			// The failed write rolled the previous projection back; one
			// that could not be verified is retried here.
			if restoreErr := a.Runtime.RestoreProjection(); restoreErr != nil {
				coherent = false
				return fmt.Errorf("%w; kimi-code stays stopped until the private home holds one account: %v", err, restoreErr)
			}
			return err
		}
		digest = written
		return nil
	})
	if err != nil {
		// Resume only on one complete projection (the previous one); when
		// it is not, kimi-code stays stopped and the next attempt retries.
		if coherent {
			a.Restarter.Resume()
		}
		return "", false, err
	}
	a.restarted = true
	a.awaitSince = a.now()
	return digest, true, nil
}

// SuccessorReady is the supervisor's gate before a written switch or repair
// is done (accountpool.SuccessorGate): the private home holds accountID (0:
// the bound account) and, after a restart write, a kimi-code started since
// has confirmed the session. It starts the stopped kimi-code and waits for
// that at most SuccessorWait; a successor that did not start (the private
// home could not be prepared) keeps the switch unfinished and its repair
// flag set, so the next attempt asks again (2026-11-29: Configure failed
// after a good write and the switch was announced with only the original
// kimi-code ever started).
func (a *SwitchAdapter) SuccessorReady(ctx context.Context, accountID int64) (bool, error) {
	if accountID <= 0 && a.Pool != nil {
		accountID, _ = a.Pool.Binding()
	}
	if held := a.Runtime.Account(); accountID > 0 && held != accountID {
		return false, fmt.Errorf("the Kimi private home holds account #%d, not #%d", held, accountID)
	}
	if a.awaitSince.IsZero() || a.Restarter == nil {
		return true, nil
	}
	if a.stopped() {
		a.Restarter.Resume()
	}
	wait := a.SuccessorWait
	if wait <= 0 {
		wait = DefaultSuccessorWait
	}
	deadline := time.Now().Add(wait)
	for {
		if a.Restarter.Running() && (a.SuccessorAck == nil || a.SuccessorAck(a.awaitSince)) {
			a.awaitSince = time.Time{}
			return true, nil
		}
		if !time.Now().Before(deadline) {
			return false, errors.New("the resumed kimi-code has not confirmed its session yet")
		}
		select {
		case <-ctx.Done():
			return false, ctx.Err()
		case <-time.After(successorPoll):
		}
	}
}

var _ accountpool.SuccessorGate = (*SwitchAdapter)(nil)

func (a *SwitchAdapter) Matches(_ context.Context, res *accountpool.LeaseResponse) (string, bool) {
	current := a.Runtime.CredentialDigest()
	if current == "" || res == nil || res.AccessTokenDigest == "" || current != res.AccessTokenDigest || a.Runtime.Account() != res.AccountID {
		return "", false
	}
	return current, true
}

func (a *SwitchAdapter) PauseSync() {
	if a.PauseSyncFn != nil {
		a.PauseSyncFn()
	}
}

func (a *SwitchAdapter) ResumeSync() {
	if a.ResumeSyncFn != nil {
		a.ResumeSyncFn()
	}
}

// Done starts kimi-code again when the write stopped it, and leaves the
// switch notice for the next prompt hook.
func (a *SwitchAdapter) Done(previousID int64, previousLabel string, res *accountpool.LeaseResponse, generation, reason string) {
	detail := accountpool.SwitchNotice("Kimi Code", previousID, previousLabel, res.AccountID, res.AccountLabel, reason)
	if previousID == res.AccountID {
		detail = accountpool.RepairNotice("Kimi Code", res.AccountID, res.AccountLabel)
	}
	if err := authnotice.PublishDetail("kimi", generation, detail); err != nil {
		a.logger().Warn("Kimi account switch notice unavailable", "err", err)
	}
	mode := accountpool.SwitchModeLive
	if a.restarted {
		mode = accountpool.SwitchModeRestart
	}
	if a.stopped() {
		a.Restarter.Resume()
	}
	evidence := accountpool.AdoptedReload
	if a.restarted {
		evidence = accountpool.AdoptedResume
	}
	a.ReportAdoptedAfter(res, evidence, a.now())
	a.logger().Info("Kimi account switched", "from", previousID, "to", res.AccountID, "reason", reason, "mode", mode)
}

// ReportAdoptedAfter arms the native adoption report of res (cxx 0.9.222).
// Writing the projection, or asking for the restart, is not adoption: the
// report follows the first root turn the hooks see starting after since.
// After a restart (accountpool.AdoptedResume) that turn runs in the kimi-code
// resumed with -S on the new account's projection, device id and endpoint, so
// a resume that failed never reports. After an in-place write
// (accountpool.AdoptedReload) it is the same process, which rereads the
// credentials file for every request. A resume that starts no turn reports
// nothing until one starts: Kimi's hooks give no ready signal of their own
// (a resume SessionStart on an idle session changes no turn state).
func (a *SwitchAdapter) ReportAdoptedAfter(res *accountpool.LeaseResponse, evidence string, since time.Time) {
	if res == nil || a.TurnIdle == nil {
		return
	}
	turnIdle := a.TurnIdle
	a.adoption().Arm(context.Background(), res.AccountID, accountpool.CommittedGeneration(res), evidence, func() bool {
		idle, known, started := turnIdle()
		return known && !idle && started.After(since)
	})
}

// ReportAdoptedNow reports res's adoption at once: the caller saw the
// resumed kimi-code run on it (a successor gate's confirmation). A turn
// watch armed for the same binding is replaced, never the other way round.
func (a *SwitchAdapter) ReportAdoptedNow(res *accountpool.LeaseResponse, evidence string) {
	if res != nil {
		a.adoption().Report(context.Background(), res.AccountID, accountpool.CommittedGeneration(res), evidence)
	}
}

func (a *SwitchAdapter) adoption() *accountpool.AdoptionWatch {
	if a.Adoption == nil {
		a.Adoption = &accountpool.AdoptionWatch{Pool: a.Pool, Client: a.Client, Logger: a.Logger}
	}
	return a.Adoption
}

// UrgentOnly hides balancing directives from the supervisor: a restart is
// visible, so a restart-only launch moves only when it cannot carry on (or
// on an explicit request). The directive stays pending for the server.
type UrgentOnly struct{ accountpool.SwitchPool }

func (p UrgentOnly) Pending() *accountpool.SwitchDirective {
	d := p.SwitchPool.Pending()
	if d == nil || !d.Urgent {
		return nil
	}
	return d
}
