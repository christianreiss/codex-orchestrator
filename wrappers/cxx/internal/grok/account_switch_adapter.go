package grok

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"os"
	"path/filepath"
	"slices"
	"sync"
	"time"

	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/accountpool"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/ipc"
)

// Live account switching for one cgx launch (multi-account phase 2).
//
// The scope is the launch's private home: only launches whose native runs
// under the wrapper's private leader advertise SwitchModeLive (headless and
// --no-leader runs switch at the next launch). The leader watches
// $GROK_HOME/auth.json and hot-swaps the whole credential, profile included,
// so a switch writes the target account's access-only projection (never a
// refresh token; the server stays the single refresher) at an all-idle
// boundary. Grok uploads nothing: the flush only says which account's
// projection is on disk. The generation is the access-token digest on disk.

// Switch gate timings. Variables so tests run fast.
var (
	// switchIdleSettle is how long the leader roster must stay all-idle.
	switchIdleSettle = 4 * time.Second
	// switchIdleFresh: an idle observation older than this proves nothing.
	switchIdleFresh = 10 * time.Second
	// switchNativeLockWait bounds the wait for native's auth.json.lock.
	switchNativeLockWait = 2 * time.Second
	// switchConfirmWait bounds how long SuccessorReady waits for the leader
	// to serve the written bearer (its file watcher debounces 1 s);
	// switchConfirmPoll spaces the questions.
	switchConfirmWait = 5 * time.Second
	switchConfirmPoll = 250 * time.Millisecond
)

// ErrLeaderBearerUnsupported: the private leader cannot be asked which
// bearer it serves (it refused the method, or answered in an unknown shape).
// Nothing is known either way.
var ErrLeaderBearerUnsupported = errors.New("Grok leader does not report its bearer")

// SwitchAdapter is Grok's half of a live account switch.
type SwitchAdapter struct {
	rt     *Runtime
	client accountpool.Client
	// leaderIdle reads the private leader's roster: every resident session
	// and subagent idle.
	leaderIdle func(context.Context) (bool, error)
	pauseSync  func()
	resumeSync func()
	now        func() time.Time
	sleep      func(time.Duration)
	// OnDone runs after a switch or repair is on disk and the leader took
	// it (status, logs).
	OnDone func(previousID int64, previousLabel string, res *accountpool.LeaseResponse, reason string)
	// LeaderBearer returns the sha256 of the bearer the private leader
	// serves now (agentbus.GrokLeaderBearerDigest), or
	// ErrLeaderBearerUnsupported. Nil: the leader is not asked.
	LeaderBearer func(context.Context) (string, error)
	// Adoption sends the native adoption report once the leader confirmed.
	Adoption *accountpool.AdoptionWatch
	Logger   *slog.Logger

	mu        sync.Mutex
	idleSince time.Time
	idleSeen  time.Time
	// repairSince is this launch's own repair flag. The pool's flag file
	// sits next to the home binding and is shared by every launch of the
	// home; a private home dies with its process, so nothing but this
	// process can repair it.
	repairSince time.Time
	// bearerUnsupported: the leader answered that it cannot report its
	// bearer; it is not asked again by this launch.
	bearerUnsupported bool
}

var _ accountpool.SwitchAdapter[string] = (*SwitchAdapter)(nil)

// NewSwitchAdapter enables live switching for rt. Call it before the lease
// is acquired and the broker starts; the pool can then switch live, and its
// lease states SwitchModeLive once the supervisor runs
// (accountpool.StartArmedSupervisor). pauseSync/resumeSync stop and restart the launch's auth
// readiness (it is bound to one account).
func NewSwitchAdapter(rt *Runtime, client accountpool.Client, leaderIdle func(context.Context) (bool, error), pauseSync, resumeSync func()) *SwitchAdapter {
	rt.liveSwitch = true
	if rt.Pool != nil {
		rt.Pool.SwitchModes = []string{accountpool.SwitchModeLive}
	}
	return &SwitchAdapter{rt: rt, client: client, leaderIdle: leaderIdle, pauseSync: pauseSync, resumeSync: resumeSync, now: time.Now, sleep: time.Sleep}
}

// LaunchScopeID is the per-launch account scope of a private home.
func LaunchScopeID(dir string) string {
	return tokenDigest("grok-rt:" + filepath.Clean(dir))
}

func (a *SwitchAdapter) SwitchModes() []string {
	if a == nil || a.rt == nil || !a.rt.liveSwitch || a.leaderIdle == nil {
		return nil
	}
	return []string{accountpool.SwitchModeLive}
}

func (a *SwitchAdapter) Heartbeat(ctx context.Context) error {
	hctx, cancel := context.WithTimeout(ctx, 20*time.Second)
	defer cancel()
	return a.rt.Pool.Heartbeat(hctx, a.client)
}

// Idle: the whole roster of the private leader has been idle for the settle
// time, observed at least every switchIdleFresh. The supervisor asks at its
// own cadence (gate, retry, poll), which may be sparser than the fresh
// window, so a call without a settled observation waits the settle time
// once and looks again instead of reporting busy for ever.
func (a *SwitchAdapter) Idle() bool {
	settled, idle := a.observe()
	if settled || !idle {
		return settled
	}
	a.sleep(switchIdleSettle)
	settled, _ = a.observe()
	return settled
}

// idleNow is one roster read without settling: the re-check under the native
// flock and the broker lock, where nothing may wait.
func (a *SwitchAdapter) idleNow() bool {
	_, idle := a.observe()
	return idle
}

// observe reads the roster once and records it; settled: idle for the settle time.
func (a *SwitchAdapter) observe() (settled, idle bool) {
	ctx, cancel := context.WithTimeout(context.Background(), 8*time.Second)
	defer cancel()
	idle, err := a.leaderIdle(ctx)
	now := a.now()
	a.mu.Lock()
	defer a.mu.Unlock()
	if err != nil || !idle {
		a.idleSince, a.idleSeen = time.Time{}, time.Time{}
		return false, false
	}
	if a.idleSince.IsZero() || now.Sub(a.idleSeen) > switchIdleFresh {
		a.idleSince = now
	}
	a.idleSeen = now
	return now.Sub(a.idleSince) >= switchIdleSettle, true
}

// Flush has nothing to upload (hosts never rotate Grok credentials). It
// returns the access-token digest on disk, and the bound account's fresh
// projection when the disk holds another account's.
func (a *SwitchAdapter) Flush(ctx context.Context, _ bool) (accountpool.FlushResult[string], error) {
	digest, native, err := a.rt.onDisk()
	if err != nil {
		return accountpool.FlushResult[string]{}, err
	}
	result := accountpool.FlushResult[string]{Generation: digest}
	if bound, _ := a.rt.Pool.Binding(); bound > 0 && bound != native {
		res, err := a.rt.boundProjection(ctx)
		if err != nil {
			return accountpool.FlushResult[string]{}, err
		}
		result.Bound = res
	}
	return result, nil
}

func (a *SwitchAdapter) Commit(ctx context.Context, d accountpool.SwitchDirective) (*accountpool.LeaseResponse, error) {
	cctx, cancel := context.WithTimeout(ctx, 20*time.Second)
	defer cancel()
	return a.rt.Pool.CommitSwitch(cctx, a.client, d)
}

func (a *SwitchAdapter) Report(ctx context.Context, d accountpool.SwitchDirective) error {
	rctx, cancel := context.WithTimeout(ctx, 20*time.Second)
	defer cancel()
	return a.rt.Pool.ReportUnfinishedSwitch(rctx, a.client, d)
}

func (a *SwitchAdapter) MarkRepair() {
	a.mu.Lock()
	defer a.mu.Unlock()
	if a.repairSince.IsZero() {
		a.repairSince = a.now()
	}
}

func (a *SwitchAdapter) ClearRepair() {
	a.mu.Lock()
	a.repairSince = time.Time{}
	a.mu.Unlock()
}

// RepairPending: the flag is set, or the disk holds another account than the
// binding (a sibling commit adopted by heartbeat, a write given up on).
func (a *SwitchAdapter) RepairPending() bool {
	if !a.RepairSince().IsZero() {
		return true
	}
	bound, _ := a.rt.Pool.Binding()
	a.rt.mu.Lock()
	native := a.rt.nativeAccountID
	a.rt.mu.Unlock()
	if bound > 0 && native > 0 && bound != native {
		a.MarkRepair()
		return true
	}
	return false
}

func (a *SwitchAdapter) RepairSince() time.Time {
	a.mu.Lock()
	defer a.mu.Unlock()
	return a.repairSince
}

func (a *SwitchAdapter) ReportRepair(ctx context.Context) error {
	rctx, cancel := context.WithTimeout(ctx, 20*time.Second)
	defer cancel()
	return a.rt.Pool.ReportUnfinishedRepair(rctx, a.client)
}

func (a *SwitchAdapter) Apply(res *accountpool.LeaseResponse) (int64, string, error) {
	return a.rt.Pool.ApplySwitch(res)
}

func (a *SwitchAdapter) Write(ctx context.Context, res *accountpool.LeaseResponse, expected string) (string, bool, error) {
	return a.rt.WriteSwitch(ctx, res, expected, a.idleNow)
}

// Matches: the file already holds res (written, by this adapter or before).
// It says nothing about the leader; SuccessorReady does.
func (a *SwitchAdapter) Matches(_ context.Context, res *accountpool.LeaseResponse) (string, bool) {
	digest, native, err := a.rt.onDisk()
	if err != nil || res == nil || native != res.AccountID || digest != res.AccessTokenDigest {
		return "", false
	}
	return digest, true
}

func (a *SwitchAdapter) PauseSync() {
	if a.pauseSync != nil {
		a.pauseSync()
	}
}

func (a *SwitchAdapter) ResumeSync() {
	if a.resumeSync != nil {
		a.resumeSync()
	}
}

// SuccessorReady is the native adoption of a written switch or repair
// (accountpool.SuccessorGate, cxx 0.9.222). The leader watches auth.json and
// hot-swaps the whole credential within its 1 s debounce, but a file write
// is not that swap: the leader is asked over its ACP socket which bearer its
// AuthManager serves, and the switch completes when that is the written
// account's (its digest is in the lineage on disk). That confirmation is
// reported as accountpool.AdoptedPrincipal. A leader that keeps serving
// another bearer for switchConfirmWait is not ready yet: the supervisor
// keeps the repair flag and asks again.
//
// A leader that cannot be asked (the method is refused or answers in an
// unknown shape; it is unverified against a released Grok build) leaves the
// switch to complete on the write, as before 0.9.222, and sends no adoption
// report: nobody can say the leader took it.
func (a *SwitchAdapter) SuccessorReady(ctx context.Context, accountID int64) (bool, error) {
	if accountID <= 0 {
		accountID, _ = a.rt.Pool.Binding()
	}
	if len(a.rt.lineageDigests(accountID)) == 0 {
		return false, errors.New("the Grok credentials on disk are not the bound account's")
	}
	a.mu.Lock()
	unsupported := a.bearerUnsupported
	a.mu.Unlock()
	if a.LeaderBearer == nil || unsupported {
		return true, nil
	}
	// Bounded by the clock, not by tries: a leader busy reloading after the
	// swap may answer slowly, and this runs on the supervisor goroutine.
	cctx, cancel := context.WithTimeout(ctx, switchConfirmWait)
	defer cancel()
	var err error
	for try := 0; ; try++ {
		if try > 0 {
			select {
			case <-cctx.Done():
				if err == nil {
					err = errors.New("the Grok leader still serves another bearer")
				}
				return false, err
			case <-time.After(switchConfirmPoll):
			}
		}
		var digest string
		digest, err = a.LeaderBearer(cctx)
		if errors.Is(err, ErrLeaderBearerUnsupported) {
			a.mu.Lock()
			a.bearerUnsupported = true
			a.mu.Unlock()
			a.logger().Warn("Grok leader cannot report its bearer; native adoption of the account switch unconfirmed", "account", accountID)
			return true, nil
		}
		if err == nil && slices.Contains(a.rt.lineageDigests(accountID), digest) {
			a.Adoption.Report(ctx, accountID, 0, accountpool.AdoptedPrincipal)
			return true, nil
		}
		if err == nil {
			err = errors.New("the Grok leader still serves another bearer")
		}
	}
}

func (a *SwitchAdapter) logger() *slog.Logger {
	if a.Logger != nil {
		return a.Logger
	}
	return slog.New(slog.NewTextHandler(io.Discard, nil))
}

// Done: the leader serves the new account (SuccessorReady). The
// model-facing ACCOUNT/1 notice comes from the server to the agent sessions
// of this scope.
func (a *SwitchAdapter) Done(previousID int64, previousLabel string, res *accountpool.LeaseResponse, _ string, reason string) {
	if a.OnDone != nil {
		a.OnDone(previousID, previousLabel, res, reason)
	}
}

// Pause rounds are not offered for Grok: an all-idle leader roster is the
// gate, so no session is held at a hook.
func (a *SwitchAdapter) PauseRound() (string, bool)                          { return "", false }
func (a *SwitchAdapter) ReportPause(context.Context, string, string, string) {}

// lineageDigests returns the access-token digests of account's lineage the
// leader may serve: the one on disk and the ones the broker issued since the
// write. Nil when the disk holds another account's projection.
func (r *Runtime) lineageDigests(account int64) []string {
	r.mu.Lock()
	defer r.mu.Unlock()
	if account <= 0 || r.nativeAccountID != account {
		return nil
	}
	var out []string
	if digest, err := r.diskDigestLocked(); err == nil {
		out = append(out, digest)
	}
	for _, issued := range r.issued {
		out = append(out, issued.Digest)
	}
	return out
}

// onDisk returns the access-token digest in AuthPath and the account whose
// projection it is. nativeAccountID names the file, not the leader's memory:
// the broker's guard, Flush and the lineage check depend on that.
func (r *Runtime) onDisk() (string, int64, error) {
	r.mu.Lock()
	defer r.mu.Unlock()
	digest, err := r.diskDigestLocked()
	return digest, r.nativeAccountID, err
}

func (r *Runtime) diskDigestLocked() (string, error) {
	raw, err := os.ReadFile(r.AuthPath)
	if err != nil {
		return "", errors.New("Grok native access cache unavailable")
	}
	var store map[string]Credential
	if json.Unmarshal(raw, &store) != nil {
		return "", errors.New("Grok native cache invalid")
	}
	credential, ok := store[OfficialScope]
	if !ok || credential.Key == "" {
		return "", errors.New("Grok native credential missing")
	}
	return tokenDigest(credential.Key), nil
}

// boundProjection retrieves the bound account's current projection as a
// commit answer, for a disk that holds another account's.
func (r *Runtime) boundProjection(ctx context.Context) (*accountpool.LeaseResponse, error) {
	bound, _ := r.Pool.Binding()
	var projection Projection
	rctx, cancel := context.WithTimeout(ctx, 20*time.Second)
	defer cancel()
	if err := r.Client.JSON(rctx, http.MethodPost, "/auth", map[string]any{"engine": "grok", "command": "retrieve"}, &projection, 0); err != nil {
		return nil, err
	}
	r.mu.Lock()
	_, err := r.validateFor(&projection, bound)
	r.mu.Unlock()
	if err != nil {
		return nil, err
	}
	return &accountpool.LeaseResponse{AccountID: projection.AccountID, AccountLabel: r.Pool.Label(), Auth: projection.Auth,
		VerificationState: projection.VerificationState, CanonicalGeneration: projection.CanonicalGeneration,
		AccessTokenDigest: projection.AccessTokenDigest, AccessExpiresAt: projection.ExpiresAt}, nil
}

// WriteSwitch puts res (a commit answer: the target's access-only
// projection) into the private home. Lock order is native's: auth.json.lock
// (flock, which native holds across its external refresh into the broker),
// then r.mu. The write is a compare-and-swap on the access-token digest the
// supervisor flushed, and happens only while idle() still holds.
func (r *Runtime) WriteSwitch(ctx context.Context, res *accountpool.LeaseResponse, expected string, idle func() bool) (string, bool, error) {
	if res == nil {
		return "", false, errors.New("Grok account switch without credentials")
	}
	nativeLock, err := r.tryNativeLock(ctx)
	if err != nil {
		return "", false, err
	}
	defer nativeLock.Release()
	if err := r.lock(ctx); err != nil {
		return "", false, err
	}
	defer r.mu.Unlock()
	if idle != nil && !idle() {
		return "", false, accountpool.TurnBusyError("a Grok turn started; credentials not written")
	}
	current, err := r.diskDigestLocked()
	if err != nil {
		return "", false, err
	}
	if current != expected {
		// Native adopted or fetched another token after the flush.
		return current, false, nil
	}
	projection := &Projection{AccountID: res.AccountID, Auth: res.Auth, VerificationState: res.VerificationState,
		CanonicalGeneration: res.CanonicalGeneration, AccessTokenDigest: res.AccessTokenDigest, ExpiresAt: res.AccessExpiresAt}
	credential, err := r.validateFor(projection, res.AccountID)
	if err != nil {
		return "", false, err
	}
	store, selected, _, err := nativeProjection(res.Auth)
	if err != nil {
		return "", false, err
	}
	// create_time = now: native declines a disk credential minted more than
	// 60 s before the one in memory (LaggingMemoryMint); the switch must win.
	var fields map[string]json.RawMessage
	if err := json.Unmarshal(store[selected], &fields); err != nil {
		return "", false, errors.New("invalid Grok credential")
	}
	stamp, _ := json.Marshal(time.Now().UTC().Format(time.RFC3339Nano))
	fields["create_time"] = stamp
	if store[selected], err = json.Marshal(fields); err != nil {
		return "", false, err
	}
	data, err := json.Marshal(store)
	if err != nil {
		return "", false, err
	}
	if err := AtomicWrite(r.AuthPath, data, 0o600); err != nil {
		return "", false, err
	}
	// The issued lineage restarts with the new account's generation.
	r.nativeAccountID = res.AccountID
	r.issued = nil
	r.record(credential, res.CanonicalGeneration)
	return tokenDigest(credential.Key), true, nil
}

// tryNativeLock takes native's auth.json.lock without ever blocking native:
// non-blocking attempts for at most switchNativeLockWait. A held lock means a
// native refresh is running; the caller retries at the next gate.
func (r *Runtime) tryNativeLock(ctx context.Context) (*ipc.Lock, error) {
	path := r.AuthPath + ".lock"
	deadline := time.Now().Add(switchNativeLockWait)
	for {
		lock, err := ipc.TryAcquireExclusivePath(path)
		if err == nil {
			return lock, nil
		}
		if !errors.Is(err, ipc.ErrHeld) {
			return nil, err
		}
		if time.Now().After(deadline) {
			return nil, accountpool.TurnBusyError("Grok native auth refresh running; credentials not written")
		}
		select {
		case <-ctx.Done():
			return nil, ctx.Err()
		case <-time.After(50 * time.Millisecond):
		}
	}
}
