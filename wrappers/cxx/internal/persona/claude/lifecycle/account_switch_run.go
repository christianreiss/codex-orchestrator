package lifecycle

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"path/filepath"
	"time"

	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/accountpool"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/agentportal"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/authnotice"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/claude"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/communicator"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/persona/claude/orchestrator"
)

// startAccountSwitcher wires live account switching for one Claude launch
// that holds a provider lease, and serves the cxx-agent account tools. It
// returns an idempotent stop that waits for the supervisor.
func startAccountSwitcher(ctx context.Context, client *orchestrator.Client, connection *agentportal.ConnectionRuntime, watch *restartableAuthWatch, logger *slog.Logger) func() {
	pool := client.Pool
	authPath, err := claude.AuthPath()
	if pool == nil || err != nil {
		return func() {}
	}
	projects := filepath.Join(filepath.Dir(authPath), "projects")
	// pausedRound is the pause round in which the whole scope is at rest:
	// the server marked it ready, and the hooks of every live session of the
	// scope still say so (looked at again here, because a hold can run out
	// between a session's report and this moment).
	pausedRound := func() (string, bool) {
		now := time.Now()
		command, _, ok := pool.Pause(now)
		if !ok || !command.Ready {
			return "", false
		}
		if safe, _ := pool.ScopeSafe(command.Round, now); !safe {
			return "", false
		}
		return command.Round, true
	}
	// earlyFlush is the flush a supervisor runs when its session is asked to
	// pause. It still stands when the round becomes ready, unless the
	// credentials file changed since.
	var earlyFlush struct {
		round  string
		result flushResult
	}
	// A switch that may no longer wait for a natural gap is forced: this
	// wrapper holds the scope's sessions at their hooks (account_force.go).
	force := newForcedBoundary(pool, logger)
	naturalIdle := func() bool {
		// Hook evidence decides for this session and for every sibling
		// that publishes its own (session markers). The transcript check
		// stays on top: it is all there is for a sibling that publishes
		// nothing, and it never makes a busy scope look idle.
		if idle, known := connection.ClaudeTurnIdle(); known && !idle {
			return false
		}
		if busy, _ := pool.SiblingTurns(); busy {
			return false
		}
		return scopeTranscriptsQuiet(projects, time.Now())
	}
	// A committed switch is written at once, mid-turn (account_step.go);
	// the turn boundary above is the fallback.
	step := newStepSwitch()
	// The native adoption report follows the switch, never holds it
	// (account_adopted.go).
	adoption := &accountpool.AdoptionWatch{Pool: pool, Client: client, Logger: logger}
	sctx, cancel := context.WithCancel(ctx)
	serverRound := func() (forming, ready bool) {
		if _, ready = pausedRound(); ready {
			return true, true
		}
		_, _, forming = pool.Pause(time.Now())
		return forming, false
	}
	serverReady := func() bool { _, ready := pausedRound(); return ready }
	deps := &accountSwitchDeps{
		pool:      pool,
		force:     force,
		heartbeat: func(c context.Context) error { return pool.Heartbeat(c, client) },
		idle:      switchBoundary(step, serverRound, force, naturalIdle),
		flush: func(c context.Context, relaxed bool) (flushResult, error) {
			fctx, cancel := context.WithTimeout(c, 30*time.Second)
			defer cancel()
			command, _, pausing := pool.Pause(time.Now())
			if pausing && command.Ready && earlyFlush.round == command.Round {
				if snap, err := claude.ReadAuthSnapshotContext(fctx, false); err == nil && snap.Generation == earlyFlush.result.Generation {
					return earlyFlush.result, nil
				}
			}
			flushed, err := flushAccountAuth(fctx, client, logger, relaxed)
			if bound, _ := pool.Binding(); err == nil && flushed.Bound != nil && flushed.Bound.AccountID == bound {
				flushed.Bound.AccountLabel = pool.Label()
			}
			earlyFlush.round = ""
			if err == nil && pausing && flushed.Bound == nil {
				earlyFlush.round, earlyFlush.result = command.Round, flushed
			}
			return flushed, err
		},
		report: func(c context.Context, d accountpool.SwitchDirective) error {
			rctx, cancel := context.WithTimeout(c, 20*time.Second)
			defer cancel()
			return pool.ReportUnfinishedSwitch(rctx, client, d)
		},
		markRepair:    pool.MarkRepair,
		clearRepair:   pool.ClearRepair,
		repairPending: pool.RepairPending,
		commit: func(c context.Context, d accountpool.SwitchDirective) (*accountpool.LeaseResponse, error) {
			cctx, cancel := context.WithTimeout(c, 20*time.Second)
			defer cancel()
			return pool.CommitSwitch(cctx, client, d)
		},
		apply: pool.ApplySwitch,
		write: func(c context.Context, res *accountpool.LeaseResponse, expected claude.AuthGeneration) (claude.AuthGeneration, bool, error) {
			release, err := communicator.Fence(c, client.BaseURL, "claude", authPath)
			if err != nil {
				return claude.AuthGeneration{}, false, err
			}
			defer release()
			var generation claude.AuthGeneration
			var applied bool
			if ungated, midTurn := writeBoundary(step, serverReady, force); ungated {
				// Every session of the scope is held at a hook, this one too,
				// so there is no turn gate to take: its prompt hook is among
				// the held ones. Or the write is a mid-turn one: every
				// session takes the new file at its next request.
				wctx, cancel := context.WithTimeout(c, 2*time.Second)
				defer cancel()
				generation, applied, err = claude.WriteSwitchedAccountIfCurrent(wctx, res.Auth, res.CanonicalDigest, res.VerificationState, expected)
				if midTurn {
					step.RecordWrite(err == nil && applied, func() bool {
						snap, serr := claude.ReadAuthSnapshotContext(c, false)
						return serr == nil && snap.Usable && claude.SameCredentialPair(snap.Raw, res.Auth)
					})
				}
				return generation, applied, err
			}
			err = turnGatedWrite(func(fn func() error) (bool, error) {
				ran, _, err := connection.WhileClaudeTurnIdle(fn)
				return ran, err
			}, pool.SiblingTurns, func() error {
				// Short bound: a native prompt hook may be queued behind us.
				wctx, cancel := context.WithTimeout(c, 2*time.Second)
				defer cancel()
				var werr error
				generation, applied, werr = claude.WriteSwitchedAccountIfCurrent(wctx, res.Auth, res.CanonicalDigest, res.VerificationState, expected)
				return werr
			})
			if errors.Is(err, errTurnBusy) {
				return claude.AuthGeneration{}, false, err
			}
			return generation, applied, err
		},
		matches: func(c context.Context, res *accountpool.LeaseResponse) (claude.AuthGeneration, bool) {
			snap, err := claude.ReadAuthSnapshotContext(c, false)
			if err != nil || !snap.Usable || !claude.SameCredentialPair(snap.Raw, res.Auth) {
				return claude.AuthGeneration{}, false
			}
			return snap.Generation, true
		},
		pauseSync:  watch.Pause,
		resumeSync: watch.Resume,
		done: func(previousID int64, previousLabel string, res *accountpool.LeaseResponse, generation claude.AuthGeneration, reason string) {
			// Claude Code refetches the account profile itself after the
			// credentials change, so ~/.claude.json (oauthAccount) is left to
			// it: the switch response carries no profile to write there.
			detail := accountSwitchNotice(previousID, previousLabel, res.AccountID, res.AccountLabel, reason)
			if previousID == res.AccountID {
				detail = accountRepairNotice(res.AccountID, res.AccountLabel)
				// The file held a login the server filed under another
				// account: say so, since a /login with another account
				// (session_login.go) ends here too.
				if filed, err := claude.FiledAccount(ctx); err == nil && filed > 0 && filed != res.AccountID {
					detail += fmt.Sprintf(" The replaced file held a login of account #%d (a sign-in with another account, or an earlier switch that had not been written); use `clx accounts use %d` to move this host to that account instead.", filed, filed)
				}
			}
			if previousID > 0 && previousID != res.AccountID {
				// A late rotation of the account left is no sign-in (session_login.go).
				if err := claude.RecordLeftAccount(ctx, previousID, time.Now()); err != nil {
					logger.Debug("Claude account left not recorded", "err", err)
				}
			}
			if err := authnotice.PublishDetail("claude", generation.Digest, detail); err != nil {
				logger.Warn("Claude account switch notice unavailable", "err", err)
			}
			logger.Info("Claude account switched live", "from", previousID, "to", res.AccountID, "reason", reason)
			signal := newClaudeAdoption(sctx, pool, authPath, res.Auth)
			adoption.Arm(sctx, res.AccountID, accountpool.CommittedGeneration(res), accountpool.AdoptedReload, signal.seen)
		},
		pauseRound: func() (string, bool) {
			command, _, ok := pool.Pause(time.Now())
			if !ok {
				return "", false
			}
			if !command.Ready {
				return command.Round, false
			}
			_, paused := pausedRound()
			return command.Round, paused
		},
		pauseReport: func(c context.Context, round, state, reason string) {
			rctx, cancel := context.WithTimeout(c, 10*time.Second)
			defer cancel()
			if err := pool.ReportPause(rctx, client, round, state, reason); err != nil {
				logger.Warn("account pause: outcome not reported", "state", state, "err", err)
			}
		},
		repairSince: pool.RepairSince,
		reportRepair: func(c context.Context) error {
			rctx, cancel := context.WithTimeout(c, 20*time.Second)
			defer cancel()
			return pool.ReportUnfinishedRepair(rctx, client)
		},
		logger:     logger,
		pollEvery:  accountSwitchPollEvery,
		gateEvery:  accountSwitchGateEvery,
		retryEvery: accountSwitchRetryEvery,
	}
	// A sibling in the same scope committed the switch and normally wrote the
	// credentials and published the notice to the shared mailbox; the auth
	// registration follows here. Normally: the sibling may have died between
	// its commit and its write, so the adoption is checked like any other
	// binding the file may not follow yet.
	pool.OnAdopt(func(a accountpool.Adoption) {
		// The file still holds the previous account's login until checked.
		pool.MarkRepairFrom(a.PreviousAccountID, false)
		// The sibling writes right after its commit (no network in between,
		// scope already quiet); a short settle keeps the re-registered
		// watcher from starting on the old account's file. Losing that race
		// is benign: the old login uploads by identity to its own account.
		go func() {
			if sleepContext(ctx, accountAdoptSettle) {
				watch.Restart()
				pool.Poke()
			}
		}()
		// This launch's own Claude Code takes the sibling's file at its next
		// request like after an own write.
		signal := newClaudeAdoption(sctx, pool, authPath, nil)
		adoption.Arm(sctx, a.AccountID, 0, accountpool.AdoptedReload, signal.seen)
		logger.Info("Claude account switch adopted from sibling session", "from", a.PreviousAccountID, "to", a.AccountID)
	})
	connection.SetAccountHandler(accountToolHandler(client, pool))
	// Siblings read this launch's turn from its session marker.
	connection.SetClaudeTurnObserver(pool.SetSessionTurn)
	done := make(chan struct{})
	go func() {
		defer close(done)
		defer force.Release()
		runAccountSwitcher(sctx, deps)
	}()
	// A switch or repair this launch found waiting starts at once, not at
	// the first poll: the native child's first request should already run on
	// the account the server chose.
	if pool.Pending() != nil || pool.RepairPending() {
		pool.Poke()
	}
	paused := make(chan struct{})
	go func() {
		defer close(paused)
		runPauseAgent(sctx, &pauseAgentDeps{
			pool: pool,
			report: func(c context.Context, round, state, reason string) error {
				rctx, cancel := context.WithTimeout(c, 10*time.Second)
				defer cancel()
				return pool.ReportPause(rctx, client, round, state, reason)
			},
			logger: logger,
		})
	}()
	stopped := false
	return func() {
		if stopped {
			return
		}
		stopped = true
		cancel()
		<-done
		<-paused
		adoption.Stop()
		connection.SetClaudeTurnObserver(nil)
	}
}

// turnGatedWrite is the write of the turn-boundary fallback: with this
// session's own turn gate held (its prompt hook waits), a sibling's turn is
// looked at once more and the write is skipped when one runs.
//
// A sibling may still start a turn after that look, while the file is being
// written: its prompt hook does not take this gate. That overlap is benign
// (cxx 0.9.222, measured against Claude Code 2.1.332): a request already in
// flight finishes on the token it started with, and every request issued
// after the rewrite, also inside a turn that began before it, reads the new
// file. It is the same situation as the mid-turn switch, which writes under
// running turns on purpose.
func turnGatedWrite(whileIdle func(func() error) (bool, error), siblings func() (busy, unknown bool), write func() error) error {
	siblingBusy := false
	ran, err := whileIdle(func() error {
		// A sibling's prompt hook publishes its turn before it returns.
		if siblingBusy, _ = siblings(); siblingBusy {
			return nil
		}
		return write()
	})
	if !ran || siblingBusy {
		return errTurnBusy
	}
	return err
}

// sessionAuthSync is SyncSessionAuth, replaceable in tests.
var sessionAuthSync = SyncSessionAuth

// confirmedAuthGeneration returns the local generation once the server has
// confirmed exactly that file.
var confirmedAuthGeneration = func(ctx context.Context) (claude.AuthGeneration, error) {
	snap, err := claude.ReadAuthForRetrieveSnapshotContext(ctx)
	if err != nil {
		return claude.AuthGeneration{}, err
	}
	if !snap.Usable || snap.ServerDigest == "" {
		return claude.AuthGeneration{}, errors.New("local Claude credentials are not yet confirmed by the server")
	}
	return snap.Generation, nil
}

// flushAccountAuth runs the regular session sync and succeeds only when
// nothing of the local credentials is left to upload: they are exactly a head
// the server confirmed. Its generation fences the switched write.
//
// The server answers for the account it has the scope bound to. When the
// local file is another account's login it says so (BoundAccountMismatch);
// that file is flushed all the same, and the result carries the bound
// account's head. An upload is filed by the login's own identity and its
// answer cannot tell, so one more exchange follows it.
//
// A dead-token clear is always flushed: there is nothing in it to upload.
//
// relaxed (the account being left is paused, being removed or unverified)
// also accepts a file the server knows, accepted or refused for good although
// it confirms no head for that account. An account being removed takes no
// login from a host that no longer holds a lease on it, which is the case
// once the commit moved the scope: that refusal is final too. Any other
// conflict, an unavailable server or a network error still fail: the upload
// may yet succeed.
func flushAccountAuth(ctx context.Context, client *orchestrator.Client, logger *slog.Logger, relaxed bool) (flushResult, error) {
	result, err := sessionAuthSync(ctx, client, logger)
	if err == nil && result.Uploaded {
		result, err = sessionAuthSync(ctx, client, logger)
	}
	var mismatch *BoundAccountMismatch
	if errors.As(err, &mismatch) {
		return flushResult{Generation: mismatch.Generation, Bound: &accountpool.LeaseResponse{
			AccountID: mismatch.BoundAccountID, Auth: mismatch.Auth,
			CanonicalDigest: mismatch.CanonicalDigest, VerificationState: mismatch.VerificationState,
		}}, nil
	}
	// Claude Code's dead-token clear holds nothing to upload, whatever the
	// heal answered: the account it names is dead, and waiting for a flush
	// would keep the scope on it for good (2026-11-29). The switched write
	// is fenced on the clear's own generation, so a native login that lands
	// meanwhile still wins.
	if err != nil && result.DeadClear && !result.Deferred && result.Generation.Exists {
		return flushResult{Generation: result.Generation}, nil
	}
	if err != nil {
		var refused *orchestrator.HTTPError
		retired := errors.As(err, &refused) && refused.StatusCode == http.StatusConflict && refused.Code == "account_removed"
		nothingLeft := retired || orchestrator.IsDefinitiveAuthCandidateRejection(err) ||
			(errors.Is(err, ErrSessionAuthUnverified) && (result.ServerKnown || result.Uploaded || result.Rejected))
		if relaxed && nothingLeft && !result.Deferred && result.Generation.Exists {
			return flushResult{Generation: result.Generation}, nil
		}
		return flushResult{}, err
	}
	if result.Deferred {
		return flushResult{}, errors.New("local Claude credentials are not settled (native change or logout)")
	}
	generation, err := confirmedAuthGeneration(ctx)
	return flushResult{Generation: generation}, err
}

// accountToolHandler serves account_status and account_switch for the agent
// (the shared handler; Claude always switches live).
func accountToolHandler(client *orchestrator.Client, pool *accountpool.Context) agentportal.AccountHandler {
	return agentportal.NewAccountHandler(agentportal.AccountTools{Engine: "claude", Client: client, Pool: pool})
}

func parseSwitchTarget(raw json.RawMessage) (any, error) {
	return agentportal.ParseAccountSwitchTarget(raw)
}
