package kimi

import (
	"bytes"
	"context"
	"errors"
	"log/slog"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/accountpool"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/config"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/testhome"
)

func (f *fakeSwitchRuntime) RestoreProjection() error { return nil }

func (f *fakeRestarter) WhileStopped(write func() error) error {
	if !f.down {
		return errors.New("not held")
	}
	return write()
}
func (f *fakeRestarter) Running() bool { return !f.down }

// restoringRuntime is a fake runtime whose rollback can fail.
type restoringRuntime struct {
	*fakeSwitchRuntime
	restoreErr error
}

func (r *restoringRuntime) RestoreProjection() error { return r.restoreErr }

// failWrites makes the n-th projection write (1-based) and, with sticky,
// every later one fail.
func failWrites(t *testing.T, n int, sticky bool) {
	t.Helper()
	calls := 0
	original := writeProjectionFile
	writeProjectionFile = func(path string, raw []byte, mode os.FileMode) error {
		calls++
		if calls == n || (sticky && calls > n) {
			return errors.New("disk full")
		}
		return original(path, raw, mode)
	}
	t.Cleanup(func() { writeProjectionFile = original })
}

type homeState struct {
	device, primary string
	regional        bool
}

func readHome(t *testing.T, r *Runtime) homeState {
	t.Helper()
	device, _ := os.ReadFile(filepath.Join(r.Home, "device_id"))
	primary, _ := os.ReadFile(r.AuthPath)
	_, _, key, _ := runtimeAuth("https://auth.kimi.ai", "https://api.kimi.ai/coding/v1")
	_, err := os.Stat(r.regionalPath(key))
	return homeState{device: string(device), primary: string(primary), regional: err == nil}
}

func aiLease(account int64, token, device string) *accountpool.LeaseResponse {
	l := switchLease(account, token, device, 3)
	l.Auth = deviceEnvelope(token, device, "https://auth.kimi.ai", "https://api.kimi.ai/coding/v1")
	return l
}

func configureFor(t *testing.T, r *Runtime) {
	t.Helper()
	if err := r.Configure("/bin/cxx", &config.Config{}, false); err != nil {
		t.Fatal(err)
	}
}

// A rollback write that reports success but lost its data is caught by the
// read-back: the runtime refuses starts instead of trusting it.
func TestKimiRollbackIsVerifiedByReadingBack(t *testing.T) {
	deviceA, deviceB := strings.Repeat("a", 32), strings.Repeat("b", 32)
	r := switchRuntime(t, 7, "token-a", deviceA)
	configureFor(t, r)
	calls := 0
	original := writeProjectionFile
	writeProjectionFile = func(path string, raw []byte, mode os.FileMode) error {
		calls++
		switch {
		case calls == 3:
			return errors.New("disk full")
		case calls > 3:
			return nil // the restore "succeeds" without writing
		}
		return original(path, raw, mode)
	}
	defer func() { writeProjectionFile = original }()
	_, err := r.SwitchApply(context.Background(), aiLease(8, "token-b", deviceB), tokenDigest("token-a"))
	if !errors.Is(err, ErrProjectionIncoherent) || r.CoherentForStart() == nil {
		t.Fatalf("an unverified rollback was trusted: %v", err)
	}
}

// A .com account replaced by a .ai one writes three files. A failure at any
// of them leaves disk and memory entirely the old account; a failure whose
// rollback also fails leaves the runtime refusing every start until the old
// set is back (2026-11-29: memory said A, device and primary were B).
func TestKimiSwitchWriteIsAllOrNothing(t *testing.T) {
	deviceA, deviceB := strings.Repeat("a", 32), strings.Repeat("b", 32)
	for write := 1; write <= 3; write++ {
		for _, sticky := range []bool{false, true} {
			name := map[bool]string{false: "rolled-back", true: "rollback-fails"}[sticky]
			t.Run(strings.Join([]string{"write", string(rune('0' + write)), name}, "-"), func(t *testing.T) {
				r := switchRuntime(t, 7, "token-a", deviceA)
				configureFor(t, r)
				before := readHome(t, r)
				failWrites(t, write, sticky)
				_, err := r.SwitchApply(context.Background(), aiLease(8, "token-b", deviceB), tokenDigest("token-a"))
				if err == nil {
					t.Fatal("failed write reported success")
				}
				if r.Account() != 7 || r.deviceID != deviceA || r.oauthHost != "https://auth.kimi.com" {
					t.Fatalf("memory moved: account %d device %s host %s", r.Account(), r.deviceID, r.oauthHost)
				}
				// A first write that fails changes nothing on disk: that is
				// no incoherence, even while every later write fails too.
				if !sticky || write == 1 {
					if got := readHome(t, r); got != before {
						t.Fatalf("disk not the old account: %+v, want %+v", got, before)
					}
					if err := r.CoherentForStart(); err != nil {
						t.Fatalf("rolled-back home refused: %v", err)
					}
					return
				}
				if !errors.Is(err, ErrProjectionIncoherent) {
					t.Fatalf("unverified rollback not reported: %v", err)
				}
				if r.CoherentForStart() == nil {
					t.Fatal("a half-written home may start")
				}
				if r.RestoreProjection() == nil {
					t.Fatal("restore reported success while writes fail")
				}
				writeProjectionFile = AtomicWrite
				if err := r.RestoreProjection(); err != nil {
					t.Fatal(err)
				}
				if got := readHome(t, r); got.device != before.device || got.primary != before.primary {
					t.Fatalf("restore did not bring the old account back: %+v", got)
				}
				if err := r.CoherentForStart(); err != nil {
					t.Fatal(err)
				}
			})
		}
	}
}

// The complete new set: every file the new account's, memory follows, and a
// start is allowed only once config.toml names the new endpoint.
func TestKimiSwitchWriteCompleteSetAndConfigGate(t *testing.T) {
	deviceA, deviceB := strings.Repeat("a", 32), strings.Repeat("b", 32)
	r := switchRuntime(t, 7, "token-a", deviceA)
	configureFor(t, r)
	if _, err := r.SwitchApply(context.Background(), aiLease(8, "token-b", deviceB), tokenDigest("token-a")); err != nil {
		t.Fatal(err)
	}
	got := readHome(t, r)
	if got.device != deviceB || !strings.Contains(got.primary, "token-b") || !got.regional || r.Account() != 8 || r.oauthHost != "https://auth.kimi.ai" {
		t.Fatalf("new set incomplete: %+v account %d", got, r.Account())
	}
	if err := r.CoherentForStart(); !errors.Is(err, ErrProjectionIncoherent) {
		t.Fatalf("a .com config.toml under .ai credentials may start: %v", err)
	}
	configureFor(t, r)
	if err := r.CoherentForStart(); err != nil {
		t.Fatal(err)
	}
}

// Write: a failed restart write resumes kimi-code only on a complete
// projection; when the old one cannot be put back it stays stopped, and the
// next attempt restores before writing.
func TestKimiRestartWriteResumesOnlyOnACoherentHome(t *testing.T) {
	now := time.Now()
	res := &accountpool.LeaseResponse{AccountID: 8, AccessTokenDigest: "digest-8"}
	rt := &restoringRuntime{fakeSwitchRuntime: &fakeSwitchRuntime{account: 7, digest: "digest-7", failErr: errors.New("disk full")}, restoreErr: ErrProjectionIncoherent}
	rs := &fakeRestarter{}
	a := &SwitchAdapter{Runtime: rt, Restarter: rs, Now: func() time.Time { return now }, TurnIdle: idleSince(time.Minute, now)}
	if _, _, err := a.Write(context.Background(), res, "digest-7"); err == nil || rs.resumes != 0 || !a.stopped() {
		t.Fatalf("resumed on a half-written home: err=%v resumes=%d", err, rs.resumes)
	}
	// Still incoherent: the next attempt does not even try the write.
	rt.failErr = nil
	if _, _, err := a.Write(context.Background(), res, "digest-7"); err == nil || len(rt.applied) != 0 || rs.resumes != 0 {
		t.Fatalf("wrote over a half-written home: %v %v", err, rt.applied)
	}
	rt.restoreErr = nil
	if _, ok, err := a.Write(context.Background(), res, "digest-7"); err != nil || !ok || rs.stops != 1 {
		t.Fatalf("restored write: %v %v stops=%d", ok, err, rs.stops)
	}
}

// stuckRestarter's Resume starts nothing while prepare keeps failing.
type stuckRestarter struct {
	fakeRestarter
	prepareFails int
}

func (s *stuckRestarter) Resume() {
	s.resumes++
	if s.prepareFails > 0 {
		s.prepareFails--
		return
	}
	s.down = false
}

// A restart write whose successor never starts (Configure fails) is not
// done: no notice, the repair flag stays; once the successor runs and
// confirms the session the switch completes, once (audit K4).
func TestKimiRestartSwitchIsDoneOnlyWhenTheSuccessorConfirms(t *testing.T) {
	testhome.Isolate(t)
	now := time.Now()
	pool := accountpool.Load("kimi", filepath.Join(t.TempDir(), "auth.json"), "https://fleet")
	pool.AccountID, pool.SessionID = 7, "session-0123456789"
	rt := &fakeSwitchRuntime{account: 7, digest: "digest-7"}
	rs := &stuckRestarter{prepareFails: 2}
	acked := false
	var logs bytes.Buffer
	a := &SwitchAdapter{Pool: pool, Runtime: rt, Restarter: rs, Now: time.Now, TurnIdle: idleSince(time.Minute, now),
		SuccessorAck: func(since time.Time) bool { return acked }, SuccessorWait: 10 * time.Millisecond,
		Logger: slog.New(slog.NewTextHandler(&logs, nil))}
	oldPoll := successorPoll
	successorPoll = time.Millisecond
	defer func() { successorPoll = oldPoll }()
	s := &accountpool.Supervisor[string]{Pool: UrgentOnly{SwitchPool: pool}, Adapter: a, GateEvery: time.Millisecond, RetryEvery: time.Millisecond}
	res := &accountpool.LeaseResponse{AccountID: 8, AccountLabel: "b", AccessTokenDigest: "digest-8", VerificationState: "verified"}
	c := &accountpool.CommittedSwitch[string]{Res: res, Directive: accountpool.SwitchDirective{AccountID: 8, Reason: "quota", Urgent: true}, Expected: "digest-7"}
	pool.MarkRepair()
	done := func() int { return strings.Count(logs.String(), "Kimi account switched") }
	// A session report alone is not enough while no successor runs.
	acked = true
	for i := 0; i < 2; i++ {
		outcome, next, err := s.Finish(context.Background(), c)
		if outcome != accountpool.SwitchIncomplete || next == nil || err == nil {
			t.Fatalf("attempt %d: %v %v %v", i, outcome, next, err)
		}
		if done() != 0 || !pool.RepairPending() {
			t.Fatalf("attempt %d announced or cleared repair without a successor", i)
		}
		c = next
		// The private home now holds the new account: its own projection is
		// live-compatible with it.
		rt.live = true
	}
	acked = false
	// Started, but the session not confirmed yet: still not done.
	if outcome, next, _ := s.Finish(context.Background(), c); outcome != accountpool.SwitchIncomplete || done() != 0 {
		t.Fatalf("unconfirmed successor: %v", outcome)
	} else {
		c = next
	}
	acked = true
	if outcome, _, err := s.Finish(context.Background(), c); outcome != accountpool.SwitchDone || err != nil {
		t.Fatalf("confirmed successor: %v %v", outcome, err)
	}
	if done() != 1 || pool.RepairPending() || rs.stops != 1 {
		t.Fatalf("done=%d repair=%v stops=%d", done(), pool.RepairPending(), rs.stops)
	}
}

// RestoreProjection acts only on a write it could not verify: a credential
// kimi-code changed itself (a native /login) is not overwritten.
func TestKimiRestoreLeavesANativeChangeAlone(t *testing.T) {
	r := switchRuntime(t, 7, "token-a", strings.Repeat("a", 32))
	native := []byte(`{"access_token":"native-login"}`)
	if err := os.WriteFile(r.AuthPath, native, 0o600); err != nil {
		t.Fatal(err)
	}
	if err := r.RestoreProjection(); err != nil {
		t.Fatal(err)
	}
	if raw, _ := os.ReadFile(r.AuthPath); !bytes.Equal(raw, native) {
		t.Fatalf("restore overwrote the native login: %s", raw)
	}
}
