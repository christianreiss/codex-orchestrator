package accountpool

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/accountgate"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/communicator"
)

// Regression (2026-11-29, host01): a live switch moved the scope to #9, and a
// process without a lease that had read the binding file while it still said
// #1 wrote #1 back from an /auth answer for its own stale account.
func TestStaleLeaselessWriterNeverPutsBackAnOldBinding(t *testing.T) {
	path := filepath.Join(t.TempDir(), ".credentials.json")
	stale := Load("claude", path, "https://fleet")
	stale.Observe("/auth", []byte(`{"account_id":1,"verification_state":"verified"}`))
	if Load("claude", path, "https://fleet").AccountID != 1 {
		t.Fatal("fixture: binding #1 not written")
	}
	// A live session commits the switch to #9.
	mover := Load("claude", path, "https://fleet")
	mover.mu.Lock()
	mover.SessionID, mover.AccountID = "0123456789abcdef", 9
	if err := mover.saveLocked(); err != nil {
		t.Fatal(err)
	}
	mover.mu.Unlock()
	stop := mover.writeSessionMarker("0123456789abcdef")
	defer stop()
	// The stale process names the binding it finds on disk, not its own.
	tagged := stale.Inject("/auth", map[string]any{"command": "retrieve"}).(map[string]any)
	if tagged["account_id"] != int64(9) {
		t.Fatalf("stale process sent account %v", tagged["account_id"])
	}
	stale.Observe("/auth", []byte(`{"account_id":1,"verification_state":"verified"}`))
	if got := Load("claude", path, "https://fleet").AccountID; got != 9 {
		t.Fatalf("binding file put back to #%d", got)
	}
	// Even a direct save of the old value loses against the newer file.
	stale.mu.Lock()
	stale.diskAccount, stale.AccountID = 1, 1
	_ = stale.saveLocked()
	stale.mu.Unlock()
	if got := Load("claude", path, "https://fleet").AccountID; got != 9 || stale.AccountID != 9 {
		t.Fatalf("save over a newer binding: file #%d, memory #%d", got, stale.AccountID)
	}
}

func TestForceDue(t *testing.T) {
	now := time.Now()
	no := false
	for _, tc := range []struct {
		name      string
		directive *SwitchDirective
		since     time.Duration // before now
		atLaunch  bool
		want      bool
	}{
		{"urgent, fresh", &SwitchDirective{AccountID: 9, Urgent: true}, 10 * time.Second, false, false},
		{"urgent, past the bound", &SwitchDirective{AccountID: 9, Urgent: true}, SwitchForceAfter + time.Second, false, true},
		{"unusable bound account counts as urgent", &SwitchDirective{AccountID: 9, BoundAccountUsable: &no}, SwitchForceAfter + time.Second, false, true},
		{"urgent at launch", &SwitchDirective{AccountID: 9, Urgent: true}, time.Second, true, true},
		{"balancing at launch waits", &SwitchDirective{AccountID: 9}, time.Second, true, false},
		{"balancing, long overdue", &SwitchDirective{AccountID: 9}, SwitchForceAfterBalancing + time.Second, false, true},
		{"urgent, requested long before this process saw it", &SwitchDirective{AccountID: 9, Urgent: true, RequestedAt: now.Add(-time.Hour).UTC().Format(time.RFC3339)}, time.Second, false, true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			c := Load("claude", filepath.Join(t.TempDir(), ".credentials.json"), "https://fleet")
			c.PendingSwitch, c.pendingSince, c.pendingAtLaunch = tc.directive, now.Add(-tc.since), tc.atLaunch
			if got, why := c.ForceDue(now); got != tc.want {
				t.Fatalf("ForceDue = %v (%s), want %v", got, why, tc.want)
			}
		})
	}
	c := Load("claude", filepath.Join(t.TempDir(), ".credentials.json"), "https://fleet")
	c.AccountID = 9
	if due, _ := c.ForceDue(now); due {
		t.Fatal("nothing pending is never due")
	}
	c.MarkRepairFrom(1, false)
	if due, _ := c.ForceDue(now); due {
		t.Fatal("a young repair waits for a natural gap")
	}
	if due, _ := c.ForceDue(now.Add(RepairForceAfter + time.Second)); !due {
		t.Fatal("an old repair is forced")
	}
	c.MarkRepairFrom(1, true)
	info, _ := c.Repair()
	if due, _ := c.ForceDue(now); !due || !info.Urgent || info.FromAccountID != 1 || info.BoundAccountID != 9 {
		t.Fatalf("urgent repair: due=%v info=%+v", due, info)
	}
}

// A repair flag written by cxx 0.9.221 or older holds only its time.
func TestRepairFlagReadsTheOldFormat(t *testing.T) {
	c := Load("claude", filepath.Join(t.TempDir(), ".credentials.json"), "https://fleet")
	at := time.Now().Add(-time.Hour).UTC().Truncate(time.Second)
	if err := os.WriteFile(c.repairPath(), []byte(at.Format(time.RFC3339)+"\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	_ = os.Chtimes(c.repairPath(), at, at)
	info, ok := c.Repair()
	if !ok || !info.Since.Equal(at) || info.Urgent {
		t.Fatalf("old flag = %+v %v", info, ok)
	}
	if !c.RepairSince().Equal(at) {
		t.Fatal("RepairSince disagrees")
	}
}

// Regression (2026-11-29): `clx resume` failed with "account assignment would
// switch active local sessions: local binding #1, lease #9" and the operator
// could not start a session at all.
func TestLaunchUnderActiveSessionsAdoptsTheServerBinding(t *testing.T) {
	c := Load("claude", filepath.Join(t.TempDir(), ".credentials.json"), "https://fleet")
	c.AccountID, c.Capable = 1, true
	f := &fakeClient{account: 9}
	applied := false
	stop, lease, err := c.StartWithCredentialCheck(context.Background(), f, true,
		func(json.RawMessage, string, bool) (bool, error) { applied = true; return true, nil },
		func(json.RawMessage, string) (bool, error) { return false, nil })
	if err != nil {
		t.Fatalf("launch refused: %v", err)
	}
	defer stop()
	if applied {
		t.Fatal("the running sessions' credentials file was written at launch")
	}
	if lease.AccountID != 9 || c.AccountID != 9 || Load("claude", c.path, "https://fleet").AccountID != 9 {
		t.Fatalf("binding not adopted: lease #%d, memory #%d", lease.AccountID, c.AccountID)
	}
	info, ok := c.Repair()
	if !ok || !info.Urgent || info.FromAccountID != 1 || info.BoundAccountID != 9 {
		t.Fatalf("repair = %+v %v", info, ok)
	}
	if due, _ := c.ForceDue(time.Now()); !due {
		t.Fatal("the adopted binding is not followed at once")
	}
	if f.bodies[0]["account_id"] != int64(1) {
		t.Fatal("active local sessions' account not sent")
	}
}

// `clx accounts use 9` with no session running, then a launch: it lands on #9.
// Next to sessions without a lease the choice is sent instead of their
// account, and a scope another lease pins is asked to switch.
func TestNextLaunchChoiceReachesTheLaunch(t *testing.T) {
	useDesiredDir(t)
	t.Run("no session", func(t *testing.T) {
		c := Load("claude", filepath.Join(t.TempDir(), ".credentials.json"), "https://fleet")
		c.AccountID, c.Capable = 1, true
		if err := c.SaveDesired(9, "ICS", "host"); err != nil {
			t.Fatal(err)
		}
		f := &fakeClient{account: 9}
		stop, lease, err := c.StartWithCredentialCheck(context.Background(), f, false,
			func(json.RawMessage, string, bool) (bool, error) { return true, nil },
			func(json.RawMessage, string) (bool, error) { return false, nil })
		if err != nil {
			t.Fatal(err)
		}
		defer stop()
		if f.bodies[0]["prefer_account_id"] != int64(9) || lease.AccountID != 9 || c.AccountID != 9 {
			t.Fatalf("body %v, lease #%d", f.bodies[0], lease.AccountID)
		}
		if c.Desired() != nil {
			t.Fatal("choice not consumed")
		}
		if c.RepairPending() {
			t.Fatal("an idle launch wrote the file; nothing to repair")
		}
	})
	t.Run("next to running sessions, scope pinned elsewhere", func(t *testing.T) {
		c := Load("claude", filepath.Join(t.TempDir(), ".credentials.json"), "https://fleet")
		c.AccountID, c.Capable = 1, true
		if err := c.SaveDesired(9, "ICS", "host"); err != nil {
			t.Fatal(err)
		}
		f := &fakeClient{account: 1}
		stop, _, err := c.StartWithCredentialCheck(context.Background(), f, true,
			func(json.RawMessage, string, bool) (bool, error) { return true, nil },
			func(json.RawMessage, string) (bool, error) { return false, nil })
		if err != nil {
			t.Fatal(err)
		}
		defer stop()
		if f.bodies[0]["account_id"] != nil || f.bodies[0]["prefer_account_id"] != int64(9) {
			t.Fatalf("acquire body %v", f.bodies[0])
		}
		asked := false
		for i, path := range f.requests {
			if path == "/auth/sessions/switch-request" && f.bodies[i]["account_id"] == int64(9) && f.bodies[i]["reason"] == "host" {
				asked = true
			}
		}
		if !asked {
			t.Fatalf("pinned scope not asked to switch: %v", f.requests)
		}
	})
}

// A launch that started without a lease is held by forced boundaries (its
// marker and gate) and can join the pool later under its own ID.
func TestLeaselessLaunchJoinsWithItsOwnID(t *testing.T) {
	c := Load("claude", filepath.Join(t.TempDir(), ".credentials.json"), "https://fleet")
	c.AccountID = 1
	cleanup := c.StartLeaseless()
	if c.GateDir() == "" || len(c.ScopeGates()) != 1 {
		t.Fatal("lease-less launch has no gate")
	}
	if len(c.LiveSessions()) != 0 {
		t.Fatal("a lease-less marker was offered as a server session")
	}
	if leased, leaseless := c.LocalSessions(); leased != 0 || leaseless != 1 {
		t.Fatalf("local sessions = %d/%d", leased, leaseless)
	}
	gate := c.GateDir()
	f := &fakeClient{account: 9}
	stop, lease, err := c.Join(context.Background(), f)
	if err != nil {
		t.Fatal(err)
	}
	if lease.SessionID != c.localID || f.bodies[0]["account_id"] != int64(1) {
		t.Fatalf("join session %s, body %v", lease.SessionID, f.bodies[0])
	}
	if got := c.LiveSessions(); len(got) != 1 || got[0] != lease.SessionID {
		t.Fatalf("joined lease not visible: %v", got)
	}
	if c.GateDir() != gate {
		t.Fatal("join replaced the gate the child's hooks use")
	}
	if info, ok := c.Repair(); !ok || !info.Urgent || info.FromAccountID != 1 {
		t.Fatalf("moved binding without urgent repair: %+v", info)
	}
	stop()
	cleanup()
	if len(c.liveMarkers()) != 0 {
		t.Fatal("marker left behind")
	}
	if _, err := os.Stat(gate); !os.IsNotExist(err) {
		t.Fatal("gate left behind")
	}
	if !strings.HasSuffix(f.requests[len(f.requests)-1], "/auth/sessions/release") {
		t.Fatalf("joined lease not released: %v", f.requests)
	}
}

// Hooks of older lease-less launches use the scope's shared gate; a forced
// boundary holds it once a hook has run there.
func TestScopeGateIsHeldOnceUsed(t *testing.T) {
	path := filepath.Join(t.TempDir(), ".credentials.json")
	c := Load("claude", path, "https://fleet")
	shared := ScopeGateDir(path, "https://fleet")
	if len(c.ScopeGates()) != 0 {
		t.Fatal("unused shared gate listed")
	}
	if err := os.MkdirAll(shared, 0o700); err != nil {
		t.Fatal(err)
	}
	accountgate.Hook(shared, accountgate.HookInput{Event: "PreToolUse", SessionID: "old-session"})
	if gates := c.ScopeGates(); len(gates) != 1 || gates[0] != shared {
		t.Fatalf("scope gates = %v", gates)
	}
}

// A launch that dials its first provider attachment while the communicator
// owner is being handed over (a few seconds without an owner) retries instead
// of failing the launch; a refusal that lasts gives up at the bound, and a
// cancelled launch stops at once.
func TestInitialProviderAttachRetriesThroughAnOwnerHandover(t *testing.T) {
	tries := 0
	gone := errors.New("owner draining")
	state, err := dialWithin(context.Background(), 5*time.Second, func(context.Context) (*communicator.StateClient, error) {
		if tries++; tries < 3 {
			return nil, gone
		}
		return &communicator.StateClient{}, nil
	})
	if err != nil || state == nil || tries != 3 {
		t.Fatalf("handover gap not bridged: tries=%d err=%v", tries, err)
	}

	tries = 0
	started := time.Now()
	if _, err := dialWithin(context.Background(), 300*time.Millisecond, func(context.Context) (*communicator.StateClient, error) {
		tries++
		return nil, gone
	}); !errors.Is(err, gone) || tries < 2 {
		t.Fatalf("lasting refusal: tries=%d err=%v", tries, err)
	}
	if elapsed := time.Since(started); elapsed > 2*time.Second {
		t.Fatalf("bound not kept: %v", elapsed)
	}

	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	tries = 0
	if _, err := dialWithin(ctx, 5*time.Second, func(context.Context) (*communicator.StateClient, error) {
		tries++
		return nil, gone
	}); err == nil || tries != 1 {
		t.Fatalf("cancelled launch kept retrying: tries=%d err=%v", tries, err)
	}

	tries = 0
	if _, err := dialWithin(context.Background(), 5*time.Second, func(context.Context) (*communicator.StateClient, error) {
		tries++
		return nil, communicator.ErrStateUnsupported
	}); !errors.Is(err, communicator.ErrStateUnsupported) || tries != 1 {
		t.Fatalf("server without the state protocol: tries=%d err=%v", tries, err)
	}
}
