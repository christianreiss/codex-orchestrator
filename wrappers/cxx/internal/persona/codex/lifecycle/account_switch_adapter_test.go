package lifecycle

import (
	"context"
	"encoding/json"
	"errors"
	"log/slog"
	"net/http"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/accountpool"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/codex"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/persona/codex/orchestrator"
)

// fakeCodexSwitch models one receiver launch: an app-server that is up or
// down, its threads' state, siblings, the binding and the credentials file.
type fakeCodexSwitch struct {
	events                []string
	running               bool
	ownIdle               bool
	ownErr                error
	siblingBusy           bool
	siblingUnknown        bool
	bound                 int64
	repair                bool
	file                  codex.AuthGeneration
	fileAuth              json.RawMessage
	notices               []string
	pokes                 int
	restartErr            error
	flushResult           codexFlushResult
	commitRes             *accountpool.LeaseResponse
	writeMisses           bool
	runningDuringBetween  bool
	betweenSawStoppedOnce bool
}

func (f *fakeCodexSwitch) deps() *codexSwitchDeps {
	return &codexSwitchDeps{
		modes:     []string{accountpool.SwitchModeRestart},
		heartbeat: func(context.Context) error { f.events = append(f.events, "heartbeat"); return nil },
		ownIdle:   func(context.Context) (bool, error) { return f.ownIdle, f.ownErr },
		siblings:  func() (bool, bool) { return f.siblingBusy, f.siblingUnknown },
		running:   func() bool { return f.running },
		restart: func(between func()) error {
			if !f.running && f.restartErr == codex.ErrNoReceiverBackend {
				return f.restartErr
			}
			f.events = append(f.events, "stop")
			f.running = false
			if between != nil {
				between()
			}
			f.events = append(f.events, "start")
			f.running = f.restartErr == nil
			return f.restartErr
		},
		ensureRunning: func() error { return nil },
		flush: func(context.Context, bool) (codexFlushResult, error) {
			f.events = append(f.events, "flush")
			return f.flushResult, nil
		},
		commit: func(_ context.Context, d accountpool.SwitchDirective) (*accountpool.LeaseResponse, error) {
			f.events = append(f.events, "commit")
			return f.commitRes, nil
		},
		report:        func(context.Context, accountpool.SwitchDirective) error { return nil },
		reportRepair:  func(context.Context) error { return nil },
		markRepair:    func() { f.repair = true },
		clearRepair:   func() { f.repair = false },
		repairPending: func() bool { return f.repair },
		repairSince:   func() time.Time { return time.Time{} },
		apply: func(res *accountpool.LeaseResponse) (int64, string, error) {
			previous := f.bound
			f.bound = res.AccountID
			return previous, "old", nil
		},
		bound:    func() int64 { return f.bound },
		poke:     func() { f.pokes++ },
		fence:    func(context.Context) (func(), error) { return func() {}, nil },
		current:  func() (codex.AuthGeneration, error) { return f.file, nil },
		readAuth: func() (json.RawMessage, error) { return f.fileAuth, nil },
		write: func(_ context.Context, payload json.RawMessage, expected codex.AuthGeneration) (codex.AuthGeneration, bool, error) {
			f.runningDuringBetween = f.running
			f.events = append(f.events, "write")
			if f.writeMisses || f.file != expected {
				return codex.AuthGeneration{}, false, nil
			}
			f.file = codex.AuthGeneration{Exists: true, Digest: "B"}
			f.fileAuth = payload
			return f.file, true, nil
		},
		pauseSync:  func() { f.events = append(f.events, "pause-sync") },
		resumeSync: func() { f.events = append(f.events, "resume-sync") },
		notify:     func(_, detail string) { f.notices = append(f.notices, detail) },
	}
}

func idleLaunch() *fakeCodexSwitch {
	return &fakeCodexSwitch{running: true, ownIdle: true, bound: 3,
		file: codex.AuthGeneration{Exists: true, Digest: "A"}, fileAuth: json.RawMessage(`{"tokens":{"account_id":"a"}}`)}
}

func TestCodexAdapterAdvertisesRestartAndStubsStayInert(t *testing.T) {
	f := idleLaunch()
	a := newAccountSwitchAdapter(f.deps())
	if modes := a.SwitchModes(); len(modes) != 1 || modes[0] != accountpool.SwitchModeRestart {
		t.Fatalf("modes = %v", modes)
	}
	if a.startedOn != 3 {
		t.Fatalf("backend account = %d, want the launch's 3", a.startedOn)
	}
	// A launch that cannot restart gets no supervisor at all.
	none := newAccountSwitchAdapter(&codexSwitchDeps{})
	if len(none.SwitchModes()) != 0 {
		t.Fatal("a launch without modes advertised some")
	}
	stop := accountpool.StartSupervisor[codex.AuthGeneration](context.Background(), &accountpool.Context{}, none, nil)
	stop()
	stop()
}

func TestCodexAdapterIdleNeedsOwnBackendAndEverySibling(t *testing.T) {
	for _, tc := range []struct {
		name string
		edit func(*fakeCodexSwitch)
		want bool
	}{
		{"all idle", func(*fakeCodexSwitch) {}, true},
		{"backend down", func(f *fakeCodexSwitch) { f.running = false }, false},
		{"own turn", func(f *fakeCodexSwitch) { f.ownIdle = false }, false},
		{"own state unreadable", func(f *fakeCodexSwitch) { f.ownErr = errors.New("eof") }, false},
		{"sibling busy", func(f *fakeCodexSwitch) { f.siblingBusy = true }, false},
		// Claude falls back to transcripts here; a Codex sibling that publishes
		// nothing could be a raw codex holding the old account in memory.
		{"sibling unknown", func(f *fakeCodexSwitch) { f.siblingUnknown = true }, false},
	} {
		f := idleLaunch()
		tc.edit(f)
		if got := newAccountSwitchAdapter(f.deps()).Idle(); got != tc.want {
			t.Errorf("%s: idle = %v, want %v", tc.name, got, tc.want)
		}
	}
}

func TestUrgentOnlyPoolDropsBalancingMoves(t *testing.T) {
	for _, tc := range []struct {
		raw  string
		keep bool
	}{
		{`{"account_id":7,"binding_generation":2,"reason":"policy","urgent":true}`, true},
		{`{"account_id":7,"binding_generation":2,"reason":"policy","urgent":false}`, false},
		// An older server never says urgent: nothing restarts for it.
		{`{"account_id":7,"binding_generation":2,"reason":"admin"}`, false},
	} {
		pool := &fakeSwitchPool{}
		var d accountpool.SwitchDirective
		if err := json.Unmarshal([]byte(tc.raw), &d); err != nil {
			t.Fatal(err)
		}
		pool.pending = &d
		got := urgentOnlyPool{pool}.Pending()
		if (got != nil) != tc.keep || (!tc.keep && pool.pending != nil) {
			t.Fatalf("%s: kept=%v pending=%v", tc.raw, got != nil, pool.pending)
		}
	}
	if (urgentOnlyPool{&fakeSwitchPool{}}).Pending() != nil {
		t.Fatal("no directive became one")
	}
}

type fakeSwitchPool struct{ pending *accountpool.SwitchDirective }

func (p *fakeSwitchPool) Pending() *accountpool.SwitchDirective { return p.pending }
func (p *fakeSwitchPool) DropPending(d accountpool.SwitchDirective) {
	if p.pending != nil && p.pending.AccountID == d.AccountID {
		p.pending = nil
	}
}
func (p *fakeSwitchPool) SwitchWake() <-chan struct{} { return make(chan struct{}) }

func TestCodexSwitchRestartsTheBackendAroundTheWrite(t *testing.T) {
	f := idleLaunch()
	f.flushResult = codexFlushResult{Generation: f.file}
	f.commitRes = &accountpool.LeaseResponse{AccountID: 7, AccountLabel: "b@example.com", VerificationState: "verified",
		Auth: json.RawMessage(`{"tokens":{"account_id":"b"}}`)}
	pool := &fakeSwitchPool{pending: &accountpool.SwitchDirective{AccountID: 7, BindingGeneration: 2, Reason: "quota", Urgent: true}}
	a := newAccountSwitchAdapter(f.deps())
	s := &accountpool.Supervisor[codex.AuthGeneration]{Pool: urgentOnlyPool{pool}, Adapter: a, GateEvery: time.Millisecond}
	outcome, next, err := s.Perform(context.Background(), *pool.Pending())
	if err != nil || outcome != accountpool.SwitchDone || next != nil {
		t.Fatalf("perform: %v %v %v", outcome, next, err)
	}
	if got := strings.Join(f.events, ","); got != "flush,pause-sync,commit,stop,write,start,resume-sync" {
		t.Fatalf("order: %s", got)
	}
	if f.runningDuringBetween {
		t.Fatal("credentials written while the old backend was up")
	}
	if !f.running || a.startedOn != 7 || f.bound != 7 || f.repair {
		t.Fatalf("after: running=%v startedOn=%d bound=%d repair=%v", f.running, a.startedOn, f.bound, f.repair)
	}
	if len(f.notices) != 1 || !strings.Contains(f.notices[0], "Codex backend was restarted") || !strings.Contains(f.notices[0], "b@example.com (#7)") {
		t.Fatalf("notice: %v", f.notices)
	}
	if f.pokes != 0 {
		t.Fatal("a backend already on the new account was scheduled for another restart")
	}
}

func TestCodexSwitchWriteGates(t *testing.T) {
	res := &accountpool.LeaseResponse{AccountID: 7, Auth: json.RawMessage(`{"tokens":{"account_id":"b"}}`)}
	// A turn started: nothing stops, the supervisor waits.
	f := idleLaunch()
	f.ownIdle = false
	if _, ok, err := newAccountSwitchAdapter(f.deps()).Write(context.Background(), res, f.file); ok || !errors.Is(err, accountpool.ErrTurnBusy) || len(f.events) != 0 {
		t.Fatalf("busy write: ok=%v err=%v events=%v", ok, err, f.events)
	}
	// The file moved on after the flush: CAS miss without a restart.
	f = idleLaunch()
	if _, ok, err := newAccountSwitchAdapter(f.deps()).Write(context.Background(), res, codex.AuthGeneration{Exists: true, Digest: "older"}); ok || err != nil || len(f.events) != 0 {
		t.Fatalf("stale write: ok=%v err=%v events=%v", ok, err, f.events)
	}
	// A miss inside the down window still starts the backend again.
	f = idleLaunch()
	f.writeMisses = true
	a := newAccountSwitchAdapter(f.deps())
	if _, ok, err := a.Write(context.Background(), res, f.file); ok || err != nil || !f.running || a.startedOn != 3 {
		t.Fatalf("missed write: ok=%v err=%v running=%v startedOn=%d", ok, err, f.running, a.startedOn)
	}
	if got := strings.Join(f.events, ","); got != "stop,write,start" {
		t.Fatalf("missed write order: %s", got)
	}
	// A start that fails after a good write: the file is written, the
	// heartbeat keeps starting the backend.
	f = idleLaunch()
	f.restartErr = errors.New("no socket")
	a = newAccountSwitchAdapter(f.deps())
	if _, ok, err := a.Write(context.Background(), res, f.file); !ok || err != nil || a.startedOn != 7 {
		t.Fatalf("written but not started: ok=%v err=%v startedOn=%d", ok, err, a.startedOn)
	}
}

func TestCodexBackendFollowsAnAdoptedBinding(t *testing.T) {
	f := idleLaunch()
	a := newAccountSwitchAdapter(f.deps())
	// A sibling committed and wrote account 7; the heartbeat adopted it.
	f.bound = 7
	f.repair = true
	if err := a.Heartbeat(context.Background()); err != nil {
		t.Fatal(err)
	}
	if strings.Contains(strings.Join(f.events, ","), "stop") {
		t.Fatal("restarted before the repair check confirmed the file")
	}
	// The repair check found the file on account 7.
	a.ClearRepair()
	if f.pokes != 1 {
		t.Fatalf("cleared repair did not ask for a beat: %d", f.pokes)
	}
	f.siblingBusy = true
	_ = a.Heartbeat(context.Background())
	if strings.Contains(strings.Join(f.events, ","), "stop") {
		t.Fatal("restarted while a sibling ran a turn")
	}
	f.siblingBusy = false
	_ = a.Heartbeat(context.Background())
	if got := strings.Join(f.events, ","); got != "heartbeat,heartbeat,heartbeat,stop,start" || a.startedOn != 7 {
		t.Fatalf("adoption restart: %s startedOn=%d", got, a.startedOn)
	}
	if len(f.notices) != 1 || !strings.Contains(f.notices[0], "#7") {
		t.Fatalf("adoption notice: %v", f.notices)
	}
	// Nothing more to follow.
	_ = a.Heartbeat(context.Background())
	if strings.Count(strings.Join(f.events, ","), "stop") != 1 {
		t.Fatal("restarted twice for one adoption")
	}
}

func TestCodexSwitchFoundWrittenBySibling(t *testing.T) {
	f := idleLaunch()
	a := newAccountSwitchAdapter(f.deps())
	res := &accountpool.LeaseResponse{AccountID: 7, Auth: json.RawMessage(`{"last_refresh":"2026-11-28T10:00:00Z","tokens":{"access_token":"b-access","refresh_token":"b-refresh"}}`)}
	f.fileAuth = json.RawMessage(`{"last_refresh":"2026-11-28T10:00:00Z","tokens":{"refresh_token":"b-refresh","access_token":"b-access"}}`)
	if _, ok := a.Matches(context.Background(), res); !ok {
		t.Fatal("same credentials not matched")
	}
	f.bound = 7
	a.Done(3, "a", res, f.file, "quota")
	if f.pokes != 1 {
		t.Fatal("a backend on the old account was not scheduled for a restart")
	}
}

func TestFlushCodexAccountAuthCarriesTheBoundHead(t *testing.T) {
	prior := codexSessionAuthSync
	t.Cleanup(func() { codexSessionAuthSync = prior })
	generation := codex.AuthGeneration{Exists: true, Digest: "A"}
	codexSessionAuthSync = func(context.Context, *orchestrator.Client, *slog.Logger) (SessionAuthSyncResult, error) {
		return SessionAuthSyncResult{Generation: generation}, &BoundAccountMismatch{BoundAccountID: 7, PresentedAccountID: 3,
			Auth: json.RawMessage(`{"tokens":{}}`), CanonicalDigest: "d", VerificationState: "verified", Generation: generation}
	}
	client, err := orchestrator.New(orchestrator.Options{BaseURL: "https://fleet.invalid", Logger: slog.New(slog.DiscardHandler)})
	if err != nil {
		t.Fatal(err)
	}
	client.Pool = accountpool.Load("codex", filepath.Join(t.TempDir(), "auth.json"), client.BaseURL)
	client.Pool.AccountID = 7
	flushed, err := flushCodexAccountAuth(context.Background(), client, nil, false)
	if err != nil || flushed.Bound == nil || flushed.Bound.AccountID != 7 || flushed.Generation != generation || flushed.Bound.CanonicalDigest != "d" {
		t.Fatalf("flush: %+v %v", flushed, err)
	}
}

// A sync next to a running Codex must not write another account's head: the
// backend would refuse it on its next reload and fail the turn for good. It
// sets the repair flag and leaves the write to the switch supervisor. With
// nothing running, the bound head replaces the file whatever its timestamp.
func TestSessionSyncLeavesAnotherAccountsHeadToTheSupervisor(t *testing.T) {
	for _, inUse := range []bool{true, false} {
		client, path := sessionAuthClient(t, true, func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Content-Type", "application/json")
			// sessionAuthOld is newer than nothing here: an older bound head
			// must still win, refresh times of two accounts are unrelated.
			_ = json.NewEncoder(w).Encode(map[string]any{"status": "outdated", "verification_state": "verified", "engine": "codex",
				"account_id": 7, "presented_account_id": 3, "canonical_digest": "bound",
				"auth": json.RawMessage(`{"last_refresh":"2026-08-08T09:00:00Z","tokens":{"access_token":"bound"}}`)})
		})
		client.Pool = accountpool.Load("codex", path, client.BaseURL)
		client.Pool.AccountID = 7
		prior := codexScopeInUse
		codexScopeInUse = func() bool { return inUse }
		result, err := SyncSessionAuth(context.Background(), client, slog.Default())
		codexScopeInUse = prior
		raw, _ := codex.ReadAuth()
		var mismatch *BoundAccountMismatch
		if inUse {
			if !errors.As(err, &mismatch) || mismatch.BoundAccountID != 7 || mismatch.PresentedAccountID != 3 || mismatch.Generation != result.Generation {
				t.Fatalf("in use: %+v %v", result, err)
			}
			if !strings.Contains(string(raw), `"old"`) || !client.Pool.RepairPending() {
				t.Fatalf("in use: file replaced or no repair flag: %s repair=%v", raw, client.Pool.RepairPending())
			}
			continue
		}
		if err != nil || !result.Adopted || !strings.Contains(string(raw), `"bound"`) || client.Pool.RepairPending() {
			t.Fatalf("idle: %+v %v %s", result, err, raw)
		}
	}
}
