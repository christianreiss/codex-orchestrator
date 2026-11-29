// Live Codex account switching inside a running session (restart mode).
//
// A running Codex caches auth.json in memory and refuses a file of another
// account_id on every reload, so it never adopts a switched file by itself.
// A receiver launch runs its TUI on a wrapper-owned `codex app-server`
// (--remote); at an idle point the supervisor stops that app-server, writes
// the new account's head under the generation CAS and starts it again on the
// same socket. The TUI reconnects and resumes its thread; MCP servers and
// background terminals of the old backend do not survive.
//
// Because a restart has a visible cost, this adapter acts on urgent
// directives only (the account is exhausted, paused, removed or unverified,
// or somebody asked for the move); balancing moves are dropped and wait for
// the next launch. The engine-agnostic loop is accountpool.Supervisor.
package lifecycle

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"sync"
	"time"

	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/accountpool"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/authnotice"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/codex"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/communicator"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/persona/codex/orchestrator"
)

// errCodexTurnBusy matches accountpool.ErrTurnBusy under errors.Is.
var errCodexTurnBusy = accountpool.TurnBusyError("a Codex turn started; credentials not written")

// codexTurnPublishEvery is how often a switch-capable launch publishes its
// own turn state in its session marker for siblings of the scope.
const codexTurnPublishEvery = 5 * time.Second

type codexFlushResult = accountpool.FlushResult[codex.AuthGeneration]

// codexSwitchDeps holds every step of a Codex switch as a function, so the
// adapter is testable without a server, an app-server or a credentials file.
type codexSwitchDeps struct {
	// modes is what this launch advertised with its lease.
	modes     []string
	heartbeat func(context.Context) error
	// ownIdle reads the launch's app-server: no loaded thread runs a turn.
	ownIdle func(context.Context) (bool, error)
	// siblings is what the other live launches of the scope publish.
	siblings func() (busy, unknown bool)
	// running reports the launch's app-server process alive.
	running func() bool
	// restart stops the app-server, runs between, starts it again.
	restart       func(between func()) error
	ensureRunning func() error
	flush         func(ctx context.Context, relaxed bool) (codexFlushResult, error)
	commit        func(context.Context, accountpool.SwitchDirective) (*accountpool.LeaseResponse, error)
	report        func(context.Context, accountpool.SwitchDirective) error
	reportRepair  func(context.Context) error
	markRepair    func()
	clearRepair   func()
	repairPending func() bool
	repairSince   func() time.Time
	apply         func(*accountpool.LeaseResponse) (int64, string, error)
	bound         func() int64
	poke          func()
	fence         func(context.Context) (func(), error)
	current       func() (codex.AuthGeneration, error)
	readAuth      func() (json.RawMessage, error)
	write         func(context.Context, json.RawMessage, codex.AuthGeneration) (codex.AuthGeneration, bool, error)
	pauseSync     func()
	resumeSync    func()
	notify        func(digest, detail string)
	logger        *slog.Logger
}

// AccountSwitchAdapter is Codex's half of a live account switch
// (accountpool.SwitchAdapter, restart mode). Its methods run on the
// supervisor goroutine only.
type AccountSwitchAdapter struct {
	accountpool.NoSwitchAdapter[codex.AuthGeneration]
	d *codexSwitchDeps
	// startedOn is the account the running app-server loaded; a binding that
	// moved past it (a sibling's switch, a repair) restarts it at an idle.
	startedOn int64
}

var _ accountpool.SwitchAdapter[codex.AuthGeneration] = (*AccountSwitchAdapter)(nil)

func newAccountSwitchAdapter(d *codexSwitchDeps) *AccountSwitchAdapter {
	a := &AccountSwitchAdapter{d: d}
	if d != nil && d.bound != nil {
		a.startedOn = d.bound()
	}
	return a
}

func (a *AccountSwitchAdapter) logger() *slog.Logger {
	if a.d != nil && a.d.logger != nil {
		return a.d.logger
	}
	return slog.New(slog.NewTextHandler(io.Discard, nil))
}

// SwitchModes is restart for a receiver launch, nothing otherwise.
func (a *AccountSwitchAdapter) SwitchModes() []string {
	if a == nil || a.d == nil {
		return nil
	}
	return append([]string(nil), a.d.modes...)
}

// Heartbeat renews the lease, then makes the backend follow the binding: an
// app-server that is down after a failed start is started again, and one
// still running on an account the scope has left restarts at an idle point.
func (a *AccountSwitchAdapter) Heartbeat(ctx context.Context) error {
	err := a.d.heartbeat(ctx)
	a.followBinding()
	return err
}

func (a *AccountSwitchAdapter) followBinding() {
	if err := a.d.ensureRunning(); err != nil && !errors.Is(err, codex.ErrNoReceiverBackend) {
		a.logger().Warn("Codex app-server is down and did not start again", "err", err)
	}
	bound := a.d.bound()
	// A repair flag means the file may not follow the binding yet: the
	// supervisor's repair path writes it (and restarts) first.
	if bound <= 0 || a.startedOn <= 0 || bound == a.startedOn || a.d.repairPending() || !a.Idle() {
		return
	}
	previous := a.startedOn
	if err := a.d.restart(nil); err != nil {
		if errors.Is(err, codex.ErrNoReceiverBackend) {
			return
		}
		a.logger().Warn("Codex app-server did not start again after adopting the account switch", "err", err)
	}
	a.startedOn = bound
	digest := ""
	if current, err := a.d.current(); err == nil {
		digest = current.Digest
	}
	a.d.notify(digest, codexSwitchNotice(previous, "", bound, "", "a switch made by another session of this credentials directory"))
	a.logger().Info("Codex backend restarted on the adopted account", "from", previous, "to", bound)
}

// Idle: the launch's own app-server runs no turn, and every sibling of the
// scope publishes an idle turn. A sibling that publishes nothing (a raw
// codex, an exec run, an older wrapper) is never idle: restarting under it
// would leave it on the old account in memory.
func (a *AccountSwitchAdapter) Idle() bool {
	if !a.d.running() {
		return false
	}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	if idle, err := a.d.ownIdle(ctx); err != nil || !idle {
		return false
	}
	busy, unknown := a.d.siblings()
	return !busy && !unknown
}

func (a *AccountSwitchAdapter) Flush(ctx context.Context, relaxed bool) (codexFlushResult, error) {
	return a.d.flush(ctx, relaxed)
}

func (a *AccountSwitchAdapter) Commit(ctx context.Context, d accountpool.SwitchDirective) (*accountpool.LeaseResponse, error) {
	return a.d.commit(ctx, d)
}

func (a *AccountSwitchAdapter) Report(ctx context.Context, d accountpool.SwitchDirective) error {
	return a.d.report(ctx, d)
}

func (a *AccountSwitchAdapter) MarkRepair()            { a.d.markRepair() }
func (a *AccountSwitchAdapter) RepairPending() bool    { return a.d.repairPending() }
func (a *AccountSwitchAdapter) RepairSince() time.Time { return a.d.repairSince() }

// ClearRepair: the file now follows the binding. A backend still on another
// account restarts at the next beat.
func (a *AccountSwitchAdapter) ClearRepair() {
	a.d.clearRepair()
	if bound := a.d.bound(); bound > 0 && bound != a.startedOn {
		a.d.poke()
	}
}

func (a *AccountSwitchAdapter) ReportRepair(ctx context.Context) error { return a.d.reportRepair(ctx) }

func (a *AccountSwitchAdapter) Apply(res *accountpool.LeaseResponse) (int64, string, error) {
	return a.d.apply(res)
}

// Write stops the app-server, CAS-writes the committed head and starts the
// app-server again, all at one idle point and with no network inside the
// down window. The start happens whatever the write did.
func (a *AccountSwitchAdapter) Write(ctx context.Context, res *accountpool.LeaseResponse, expected codex.AuthGeneration) (codex.AuthGeneration, bool, error) {
	if !a.Idle() {
		return codex.AuthGeneration{}, false, errCodexTurnBusy
	}
	release, err := a.d.fence(ctx)
	if err != nil {
		return codex.AuthGeneration{}, false, err
	}
	defer release()
	if current, err := a.d.current(); err != nil {
		return codex.AuthGeneration{}, false, err
	} else if current != expected {
		// A native rotation or a sibling's write landed after the flush; the
		// supervisor re-flushes (or finds the head already there) without a
		// restart.
		return codex.AuthGeneration{}, false, nil
	}
	var generation codex.AuthGeneration
	var written bool
	var writeErr error
	restartErr := a.d.restart(func() {
		generation, written, writeErr = a.d.write(ctx, res.Auth, expected)
	})
	if errors.Is(restartErr, codex.ErrNoReceiverBackend) {
		return codex.AuthGeneration{}, false, restartErr
	}
	if written {
		a.startedOn = res.AccountID
	}
	if restartErr != nil {
		a.logger().Warn("Codex app-server did not start again after the account switch; retrying at every beat", "err", restartErr)
	}
	return generation, written, writeErr
}

// Matches: the file already holds the committed head (a sibling wrote it).
// The backend may still run on the old account; ClearRepair and Done see to
// its restart.
func (a *AccountSwitchAdapter) Matches(ctx context.Context, res *accountpool.LeaseResponse) (codex.AuthGeneration, bool) {
	raw, err := a.d.readAuth()
	if err != nil || !codex.SameAuthCredentials(raw, res.Auth) {
		return codex.AuthGeneration{}, false
	}
	current, err := a.d.current()
	if err != nil || !current.Exists {
		return codex.AuthGeneration{}, false
	}
	return current, true
}

func (a *AccountSwitchAdapter) PauseSync()  { a.d.pauseSync() }
func (a *AccountSwitchAdapter) ResumeSync() { a.d.resumeSync() }

func (a *AccountSwitchAdapter) Done(previousID int64, previousLabel string, res *accountpool.LeaseResponse, generation codex.AuthGeneration, reason string) {
	detail := codexSwitchNotice(previousID, previousLabel, res.AccountID, res.AccountLabel, reason)
	if previousID == res.AccountID {
		detail = accountpool.RepairNotice("Codex", res.AccountID, res.AccountLabel) + " The Codex backend was restarted for it and this thread resumed."
	}
	if a.startedOn != res.AccountID {
		// Written by a sibling: this backend restarts at the next idle beat.
		a.d.poke()
	}
	a.d.notify(generation.Digest, detail)
	a.logger().Info("Codex account switched by backend restart", "from", previousID, "to", res.AccountID, "reason", reason)
}

// codexSwitchNotice is the model-facing text after a restart switch.
func codexSwitchNotice(previousID int64, previousLabel string, nextID int64, nextLabel, reason string) string {
	if reason == "" {
		reason = "policy"
	}
	return fmt.Sprintf("The Codex account for this session was switched from %s to %s (reason: %s). The Codex backend was restarted for it and this thread resumed on the new account; background terminals and MCP server state from before the switch are gone.",
		accountpool.AccountName(previousID, previousLabel), accountpool.AccountName(nextID, nextLabel), reason)
}

// urgentOnlyPool hands the supervisor urgent directives only. A balancing
// move (not urgent, also every directive of a server that does not say) is
// dropped locally; the server repeats it with every heartbeat and the next
// launch takes the better account.
type urgentOnlyPool struct{ accountpool.SwitchPool }

func (p urgentOnlyPool) Pending() *accountpool.SwitchDirective {
	d := p.SwitchPool.Pending()
	if d != nil && !d.Urgent {
		p.SwitchPool.DropPending(*d)
		return nil
	}
	return d
}

// flushCodexAccountAuth runs the regular session sync and succeeds only when
// nothing of the local credentials is left to upload: the file is exactly a
// head the server confirmed. A login of another account than the bound one
// is flushed all the same and the result carries the bound account's head.
// relaxed (the account being left cannot confirm anything) also accepts a
// file the server refused for good.
func flushCodexAccountAuth(ctx context.Context, client *orchestrator.Client, logger *slog.Logger, relaxed bool) (codexFlushResult, error) {
	result, err := codexSessionAuthSync(ctx, client, logger)
	if err == nil && result.Uploaded {
		// An upload is filed by the login's own identity; its answer cannot
		// tell whether the scope is bound elsewhere.
		result, err = codexSessionAuthSync(ctx, client, logger)
	}
	var mismatch *BoundAccountMismatch
	if errors.As(err, &mismatch) {
		bound := &accountpool.LeaseResponse{AccountID: mismatch.BoundAccountID, Auth: mismatch.Auth,
			CanonicalDigest: mismatch.CanonicalDigest, VerificationState: mismatch.VerificationState}
		if id, _ := client.Pool.Binding(); id == bound.AccountID {
			bound.AccountLabel = client.Pool.Label()
		}
		return codexFlushResult{Generation: mismatch.Generation, Bound: bound}, nil
	}
	if err != nil {
		var refused *orchestrator.HTTPError
		retired := errors.As(err, &refused) && refused.StatusCode == http.StatusConflict && refused.Code == "account_removed"
		if relaxed && (retired || orchestrator.IsDefinitiveAuthCandidateRejection(err)) && !result.Deferred && result.Generation.Exists {
			return codexFlushResult{Generation: result.Generation}, nil
		}
		return codexFlushResult{}, err
	}
	if result.Deferred {
		return codexFlushResult{}, errors.New("local Codex credentials are not settled (native change or logout)")
	}
	current, err := codex.CurrentAuthGeneration()
	if err != nil {
		return codexFlushResult{}, err
	}
	if current != result.Generation {
		return codexFlushResult{}, errors.New("local Codex credentials changed during the flush")
	}
	if known, err := codex.IsCanonicalAuthGeneration(current); err != nil {
		return codexFlushResult{}, err
	} else if !known {
		return codexFlushResult{}, errors.New("local Codex credentials are not yet confirmed by the server")
	}
	return codexFlushResult{Generation: current}, nil
}

// codexSessionAuthSync is SyncSessionAuth, replaceable in tests.
var codexSessionAuthSync = SyncSessionAuth

// restartableAuthWatch lets the switch supervisor stop the mid-session auth
// watcher across a commit and register it again with the new binding (a
// communicator job carries the account captured at registration).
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
	if w.stop == nil && !w.stopped && w.start != nil {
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

func (w *restartableAuthWatch) Resume() {
	w.mu.Lock()
	defer w.mu.Unlock()
	if w.paused && !w.stopped && w.start != nil {
		w.stop = w.start()
		w.paused = false
	}
}

// Stop ends the watcher for good (the post-run upload follows).
func (w *restartableAuthWatch) Stop() {
	w.mu.Lock()
	defer w.mu.Unlock()
	w.stopped = true
	if w.stop != nil {
		w.stop()
		w.stop = nil
	}
}

// codexArmWithin bounds the wait for the receiver app-server to attach.
var codexArmWithin = 2 * time.Minute

// startAccountSwitcher wires live account switching for one Codex receiver
// launch that holds a provider lease and advertised the restart mode. It runs
// the supervisor and the turn publisher (siblings read this launch's turn from
// its session marker) and returns an idempotent stop that waits for both.
func startAccountSwitcher(ctx context.Context, client *orchestrator.Client, backend *codex.ReceiverBackend, watch *restartableAuthWatch, logger *slog.Logger) func() {
	pool := client.Pool
	authPath, err := codex.AuthPath()
	if pool == nil || backend == nil || err != nil || len(pool.SwitchModes) == 0 {
		return func() {}
	}
	if logger == nil {
		logger = slog.New(slog.NewTextHandler(io.Discard, nil))
	}
	ownIdle := func(c context.Context) (bool, error) {
		socket := backend.Socket()
		if socket == "" || !backend.Running() {
			return false, codex.ErrNoReceiverBackend
		}
		return codex.AppServerIdle(c, socket)
	}
	deps := &codexSwitchDeps{
		modes:         append([]string(nil), pool.SwitchModes...),
		heartbeat:     func(c context.Context) error { return pool.Heartbeat(c, client) },
		ownIdle:       ownIdle,
		siblings:      pool.SiblingTurns,
		running:       backend.Running,
		restart:       backend.Restart,
		ensureRunning: backend.EnsureRunning,
		flush: func(c context.Context, relaxed bool) (codexFlushResult, error) {
			fctx, cancel := context.WithTimeout(c, 30*time.Second)
			defer cancel()
			return flushCodexAccountAuth(fctx, client, logger, relaxed)
		},
		commit: func(c context.Context, d accountpool.SwitchDirective) (*accountpool.LeaseResponse, error) {
			cctx, cancel := context.WithTimeout(c, 20*time.Second)
			defer cancel()
			return pool.CommitSwitch(cctx, client, d)
		},
		report: func(c context.Context, d accountpool.SwitchDirective) error {
			rctx, cancel := context.WithTimeout(c, 20*time.Second)
			defer cancel()
			return pool.ReportUnfinishedSwitch(rctx, client, d)
		},
		reportRepair: func(c context.Context) error {
			rctx, cancel := context.WithTimeout(c, 20*time.Second)
			defer cancel()
			return pool.ReportUnfinishedRepair(rctx, client)
		},
		markRepair:    pool.MarkRepair,
		clearRepair:   pool.ClearRepair,
		repairPending: pool.RepairPending,
		repairSince:   pool.RepairSince,
		apply:         pool.ApplySwitch,
		bound:         func() int64 { id, _ := pool.Binding(); return id },
		poke:          pool.Poke,
		fence: func(c context.Context) (func(), error) {
			return communicator.Fence(c, client.BaseURL, "codex", authPath)
		},
		current:    codex.CurrentAuthGeneration,
		readAuth:   codex.ReadAuth,
		write:      codex.WriteSwitchedAccountIfCurrent,
		pauseSync:  watch.Pause,
		resumeSync: watch.Resume,
		notify: func(digest, detail string) {
			if err := authnotice.PublishDetail("codex", digest, detail); err != nil {
				logger.Warn("Codex account switch notice unavailable", "err", err)
			}
		},
		logger: logger,
	}
	adapter := newAccountSwitchAdapter(deps)
	// A sibling in the scope committed a switch and normally wrote the
	// credentials; the repair path checks that, and the backend follows the
	// binding at the next idle beat.
	pool.OnAdopt(func(a accountpool.Adoption) {
		pool.MarkRepair()
		pool.Poke()
		logger.Info("Codex account switch adopted from sibling session", "from", a.PreviousAccountID, "to", a.AccountID)
	})
	sctx, cancel := context.WithCancel(ctx)
	published := make(chan struct{})
	go func() {
		defer close(published)
		publishCodexTurns(sctx, pool, backend, ownIdle)
	}()
	stopSupervisor := accountpool.StartSupervisor[codex.AuthGeneration](sctx, urgentOnlyPool{pool}, adapter, logger)
	// The lease states restart only once the app-server the supervisor
	// restarts exists: without the portal broker, or when it failed to
	// start, the TUI runs direct and nothing could execute a switch.
	stopArm := accountpool.ArmWhenReady(sctx, pool, client, adapter.SwitchModes(), backend.Attached, codexArmWithin)
	stopped := false
	return func() {
		if stopped {
			return
		}
		stopped = true
		cancel()
		stopArm()
		stopSupervisor()
		<-published
	}
}

// publishCodexTurns keeps this launch's session marker current: idle or busy
// from its app-server, unknown (never idle for a sibling) while there is no
// running app-server or its state cannot be read.
func publishCodexTurns(ctx context.Context, pool *accountpool.Context, backend *codex.ReceiverBackend, ownIdle func(context.Context) (bool, error)) {
	ticker := time.NewTicker(codexTurnPublishEvery)
	defer ticker.Stop()
	for {
		rctx, cancel := context.WithTimeout(ctx, 5*time.Second)
		idle, err := ownIdle(rctx)
		cancel()
		pool.SetSessionTurn(idle, err == nil)
		select {
		case <-ctx.Done():
			pool.SetSessionTurn(false, false)
			return
		case <-ticker.C:
		}
	}
}
