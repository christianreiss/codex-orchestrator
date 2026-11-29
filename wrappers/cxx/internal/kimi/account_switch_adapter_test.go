package kimi

import (
	"context"
	"encoding/json"
	"errors"
	"strings"
	"testing"
	"time"

	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/accountpool"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/testhome"
)

func TestAccountSwitchAdapterWithoutModesStartsNoSupervisor(t *testing.T) {
	a := &SwitchAdapter{}
	if modes := a.SwitchModes(); len(modes) != 0 {
		t.Fatalf("a headless launch advertises %v", modes)
	}
	stop := accountpool.StartSupervisor[string](context.Background(), &accountpool.Context{}, a, nil)
	stop()
	stop()
}

type fakeSwitchRuntime struct {
	account int64
	digest  string
	live    bool
	applied []int64
	failErr error
}

func (f *fakeSwitchRuntime) Account() int64           { return f.account }
func (f *fakeSwitchRuntime) CredentialDigest() string { return f.digest }
func (f *fakeSwitchRuntime) LiveCompatible(json.RawMessage) (bool, error) {
	return f.live, nil
}
func (f *fakeSwitchRuntime) SwitchApply(_ context.Context, res *accountpool.LeaseResponse, expected string) (string, error) {
	if f.failErr != nil {
		return "", f.failErr
	}
	if expected != f.digest {
		return "", ErrSwitchCredentialChanged
	}
	f.account, f.digest = res.AccountID, res.AccessTokenDigest
	f.applied = append(f.applied, res.AccountID)
	return f.digest, nil
}
func (f *fakeSwitchRuntime) BoundProjection(context.Context) (*accountpool.LeaseResponse, error) {
	return &accountpool.LeaseResponse{AccountID: 9, AccessTokenDigest: "digest-9"}, nil
}

type fakeRestarter struct {
	stops, resumes int
	stopErr        error
	down           bool
}

func (f *fakeRestarter) Stop(context.Context) error {
	f.stops++
	if f.stopErr == nil {
		f.down = true
	}
	return f.stopErr
}
func (f *fakeRestarter) Resume()       { f.resumes++; f.down = false }
func (f *fakeRestarter) Stopped() bool { return f.down }

func idleSince(ago time.Duration, now time.Time) func() (bool, bool, time.Time) {
	return func() (bool, bool, time.Time) { return true, true, now.Add(-ago) }
}

func TestSwitchAdapterIdleNeedsSettledHookEvidence(t *testing.T) {
	now := time.Now()
	a := &SwitchAdapter{Now: func() time.Time { return now }}
	if a.Idle() {
		t.Fatal("no hook evidence is busy")
	}
	a.TurnIdle = idleSince(time.Second, now)
	if a.Idle() {
		t.Fatal("an idle turn under the settle time is busy")
	}
	a.TurnIdle = idleSince(SwitchIdleSettle, now)
	if !a.Idle() {
		t.Fatal("a settled idle turn is idle")
	}
	a.TurnIdle = func() (bool, bool, time.Time) { return false, true, now.Add(-time.Hour) }
	if a.Idle() {
		t.Fatal("a running turn is busy")
	}
	a.TurnIdle = func() (bool, bool, time.Time) { return true, false, now.Add(-time.Hour) }
	if a.Idle() {
		t.Fatal("unknown evidence is busy")
	}
}

func TestSwitchAdapterWriteRestartsUnlessLiveCompatible(t *testing.T) {
	testhome.Isolate(t)
	now := time.Now()
	res := &accountpool.LeaseResponse{AccountID: 8, AccountLabel: "b", AccessTokenDigest: "digest-8"}

	// Same device id and region: written in place, no restart.
	rt := &fakeSwitchRuntime{account: 7, digest: "digest-7", live: true}
	rs := &fakeRestarter{}
	a := &SwitchAdapter{Runtime: rt, Restarter: rs, Now: func() time.Time { return now }}
	if gen, ok, err := a.Write(context.Background(), res, "digest-7"); err != nil || !ok || gen != "digest-8" || rs.stops != 0 {
		t.Fatal(gen, ok, err, rs.stops)
	}

	// Another device id while a turn runs: nothing stopped, nothing written.
	rt = &fakeSwitchRuntime{account: 7, digest: "digest-7"}
	rs = &fakeRestarter{}
	a = &SwitchAdapter{Runtime: rt, Restarter: rs, Now: func() time.Time { return now }, TurnIdle: func() (bool, bool, time.Time) { return false, true, now }}
	if _, _, err := a.Write(context.Background(), res, "digest-7"); !errors.Is(err, accountpool.ErrTurnBusy) || rs.stops != 0 || len(rt.applied) != 0 {
		t.Fatalf("busy turn: %v stops=%d applied=%v", err, rs.stops, rt.applied)
	}

	// Idle: stop first, write, and Done resumes the session.
	a.TurnIdle = idleSince(time.Minute, now)
	if gen, ok, err := a.Write(context.Background(), res, "digest-7"); err != nil || !ok || gen != "digest-8" || rs.stops != 1 || rs.resumes != 0 {
		t.Fatal(gen, ok, err, rs.stops, rs.resumes)
	}
	a.Done(7, "a", res, "digest-8", "quota_exhausted")
	if rs.resumes != 1 || a.stopped() {
		t.Fatalf("Done did not resume: %d", rs.resumes)
	}

	// A write that fails after the stop resumes kimi-code at once.
	rt = &fakeSwitchRuntime{account: 7, digest: "digest-7", failErr: errors.New("disk full")}
	rs = &fakeRestarter{}
	a = &SwitchAdapter{Runtime: rt, Restarter: rs, Now: func() time.Time { return now }, TurnIdle: idleSince(time.Minute, now)}
	if _, _, err := a.Write(context.Background(), res, "digest-7"); err == nil || rs.stops != 1 || rs.resumes != 1 || a.stopped() {
		t.Fatal(err, rs.stops, rs.resumes)
	}

	// No restarter (a launch that cannot restart) refuses a mismatched pair.
	a = &SwitchAdapter{Runtime: &fakeSwitchRuntime{account: 7, digest: "digest-7"}}
	if _, _, err := a.Write(context.Background(), res, "digest-7"); err == nil || !strings.Contains(err.Error(), "restart") {
		t.Fatal(err)
	}
}

func TestSwitchAdapterMatchesNeedsAccountAndDigest(t *testing.T) {
	rt := &fakeSwitchRuntime{account: 8, digest: "digest-8"}
	a := &SwitchAdapter{Runtime: rt}
	if gen, ok := a.Matches(context.Background(), &accountpool.LeaseResponse{AccountID: 8, AccessTokenDigest: "digest-8"}); !ok || gen != "digest-8" {
		t.Fatal(gen, ok)
	}
	for _, res := range []*accountpool.LeaseResponse{nil, {AccountID: 7, AccessTokenDigest: "digest-8"}, {AccountID: 8, AccessTokenDigest: "other"}, {AccountID: 8}} {
		if _, ok := a.Matches(context.Background(), res); ok {
			t.Fatalf("matched %+v", res)
		}
	}
}

type fakeSwitchPool struct{ d *accountpool.SwitchDirective }

func (f fakeSwitchPool) Pending() *accountpool.SwitchDirective     { return f.d }
func (fakeSwitchPool) DropPending(accountpool.SwitchDirective)     {}
func (fakeSwitchPool) DropUnsupported(accountpool.SwitchDirective) {}
func (fakeSwitchPool) SwitchWake() <-chan struct{}                 { return nil }

func TestUrgentOnlyHidesBalancingMoves(t *testing.T) {
	if (UrgentOnly{fakeSwitchPool{&accountpool.SwitchDirective{AccountID: 8}}}).Pending() != nil {
		t.Fatal("a balancing move restarts kimi-code")
	}
	if d := (UrgentOnly{fakeSwitchPool{&accountpool.SwitchDirective{AccountID: 8, Urgent: true}}}).Pending(); d == nil || d.AccountID != 8 {
		t.Fatal("an urgent move is hidden")
	}
	if (UrgentOnly{fakeSwitchPool{}}).Pending() != nil {
		t.Fatal("nothing pending")
	}
}

// A restart timeout that started kimi-code again on its own: the next write
// must stop it again instead of rewriting a running process.
func TestSwitchAdapterStopsAgainAfterTheRestarterRelaunched(t *testing.T) {
	now := time.Now()
	res := &accountpool.LeaseResponse{AccountID: 8, AccessTokenDigest: "digest-8"}
	rt := &fakeSwitchRuntime{account: 7, digest: "digest-7", live: true}
	rs := &fakeRestarter{down: true}
	a := &SwitchAdapter{Runtime: rt, Restarter: rs, Now: func() time.Time { return now }, TurnIdle: idleSince(time.Minute, now)}
	rs.down = false // relaunched by the timeout
	if _, _, err := a.Write(context.Background(), res, "digest-7"); err != nil || rs.stops != 0 {
		t.Fatal("a running live-compatible process is written in place", err, rs.stops)
	}
	rt2 := &fakeSwitchRuntime{account: 7, digest: "digest-7"}
	a.Runtime = rt2
	if _, _, err := a.Write(context.Background(), res, "digest-7"); err != nil || rs.stops != 1 {
		t.Fatal("a mismatched pair under a relaunched process was not stopped first", err, rs.stops)
	}
}
