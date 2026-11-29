package lifecycle

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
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
	events         []string
	running        bool
	ownIdle        bool
	ownErr         error
	siblingBusy    bool
	siblingUnknown bool
	bound          int64
	generation     int64
	repair         bool
	file           codex.AuthGeneration
	fileAuth       json.RawMessage
	notices        []string
	pokes          int
	// startFailures: the next starts (restart or ensureRunning) that fail.
	startFailures int
	// loaded threads in the running app-server; a start clears them and the
	// TUI loads loadedBefore again when tuiReattaches.
	loaded        int
	loadedBefore  int
	tuiReattaches bool
	flushBound    *accountpool.LeaseResponse
	commitRes     *accountpool.LeaseResponse
	writeMisses   bool
	adoptions     []string
	adoptErr      error
	quietSockets  []string
	// duringFence runs while the fence is being acquired.
	duringFence          func()
	runningDuringBetween bool
}

func (f *fakeCodexSwitch) start() error {
	f.events = append(f.events, "start")
	if f.startFailures > 0 {
		f.startFailures--
		f.running = false
		return errors.New("no socket")
	}
	f.running = true
	f.loaded = 0
	if f.tuiReattaches {
		f.loaded = f.loadedBefore
	}
	return nil
}

func (f *fakeCodexSwitch) deps() *codexSwitchDeps {
	return &codexSwitchDeps{
		modes:     []string{accountpool.SwitchModeRestart},
		heartbeat: func(context.Context) error { f.events = append(f.events, "heartbeat"); return nil },
		ownIdle:   func(context.Context) (bool, error) { return f.ownIdle, f.ownErr },
		threadsAt: func(_ context.Context, socket string) (bool, int, error) {
			f.quietSockets = append(f.quietSockets, socket)
			return f.ownIdle, f.loaded, f.ownErr
		},
		threads: func(context.Context) (int, error) {
			if !f.running {
				return 0, codex.ErrNoReceiverBackend
			}
			return f.loaded, nil
		},
		siblings: func() (bool, bool) { return f.siblingBusy, f.siblingUnknown },
		running:  func() bool { return f.running },
		restart: func(quiet func(string) error, between func()) error {
			if quiet != nil {
				if err := quiet("codex.sock"); err != nil {
					return err
				}
			}
			f.loadedBefore = f.loaded
			f.events = append(f.events, "stop")
			f.running = false
			if between != nil {
				between()
			}
			return f.start()
		},
		ensureRunning: func() error {
			if f.running {
				return nil
			}
			return f.start()
		},
		flush: func(context.Context, bool) (codexFlushResult, error) {
			f.events = append(f.events, "flush")
			return codexFlushResult{Generation: f.file, Bound: f.flushBound}, nil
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
			if res.BindingGeneration != nil {
				f.generation = *res.BindingGeneration
			}
			return previous, "old", nil
		},
		bound:             func() int64 { return f.bound },
		bindingGeneration: func() (int64, int64) { return f.bound, f.generation },
		reportAdopted: func(_ context.Context, accountID, generation int64, evidence string) error {
			f.adoptions = append(f.adoptions, fmt.Sprintf("%d@%d:%s", accountID, generation, evidence))
			return f.adoptErr
		},
		poke: func() { f.pokes++ },
		fence: func(context.Context) (func(), error) {
			if f.duringFence != nil {
				f.duringFence()
			}
			return func() {}, nil
		},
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

const (
	codexAuthA = `{"last_refresh":"2026-11-28T09:00:00Z","tokens":{"access_token":"a-access","refresh_token":"a-refresh"}}`
	codexAuthB = `{"last_refresh":"2026-11-28T10:00:00Z","tokens":{"access_token":"b-access","refresh_token":"b-refresh"}}`
)

// idleLaunch: a running, idle app-server with the TUI's thread loaded, on
// account 3, whose TUI reattaches after a restart.
func idleLaunch() *fakeCodexSwitch {
	return &fakeCodexSwitch{running: true, ownIdle: true, bound: 3, generation: 1, loaded: 1, tuiReattaches: true,
		file: codex.AuthGeneration{Exists: true, Digest: "A"}, fileAuth: json.RawMessage(codexAuthA)}
}

func switchTo7() *accountpool.LeaseResponse {
	generation := int64(2)
	return &accountpool.LeaseResponse{AccountID: 7, AccountLabel: "b@example.com", VerificationState: "verified",
		BindingGeneration: &generation, Auth: json.RawMessage(codexAuthB)}
}

func performSwitch(t *testing.T, f *fakeCodexSwitch) (*AccountSwitchAdapter, *accountpool.Supervisor[codex.AuthGeneration], accountpool.SwitchOutcome, *accountpool.CommittedSwitch[codex.AuthGeneration], error) {
	t.Helper()
	f.commitRes = switchTo7()
	pool := &fakeSwitchPool{pending: &accountpool.SwitchDirective{AccountID: 7, BindingGeneration: 2, Reason: "quota", Urgent: true}}
	a := newAccountSwitchAdapter(f.deps())
	s := &accountpool.Supervisor[codex.AuthGeneration]{Pool: urgentOnlyPool{pool}, Adapter: a, GateEvery: time.Millisecond, BusyWait: 5 * time.Millisecond}
	outcome, next, err := s.Perform(context.Background(), *pool.Pending())
	return a, s, outcome, next, err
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
func (p *fakeSwitchPool) DropUnsupported(d accountpool.SwitchDirective) { p.DropPending(d) }
func (p *fakeSwitchPool) SwitchWake() <-chan struct{}                   { return make(chan struct{}) }

func TestCodexSwitchRestartsTheBackendAroundTheWrite(t *testing.T) {
	f := idleLaunch()
	a, _, outcome, next, err := performSwitch(t, f)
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
	if strings.Join(f.adoptions, ",") != "7@2:"+accountpool.AdoptedReattach {
		t.Fatalf("adoption reports: %v", f.adoptions)
	}
	if len(f.quietSockets) != 1 || f.quietSockets[0] != "codex.sock" {
		t.Fatalf("final idle check: %v", f.quietSockets)
	}
	if f.pokes != 0 {
		t.Fatal("a backend already on the new account was scheduled for another restart")
	}
}

func TestCodexSwitchWriteGates(t *testing.T) {
	res := switchTo7()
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
	// A start that fails after a good write: the credentials are installed
	// (written), and that is all Write claims; a beat is asked for.
	f = idleLaunch()
	f.startFailures = 1
	a = newAccountSwitchAdapter(f.deps())
	if _, ok, err := a.Write(context.Background(), res, f.file); !ok || err != nil || a.startedOn != 7 || f.running || f.pokes != 1 {
		t.Fatalf("written but not started: ok=%v err=%v startedOn=%d running=%v pokes=%d", ok, err, a.startedOn, f.running, f.pokes)
	}
	if len(f.notices) != 0 || len(f.adoptions) != 0 {
		t.Fatalf("Write announced something: %v %v", f.notices, f.adoptions)
	}
	// The file already holds the committed head (an earlier attempt): no
	// second stop.
	f = idleLaunch()
	f.fileAuth = res.Auth
	if _, ok, err := newAccountSwitchAdapter(f.deps()).Write(context.Background(), res, codex.AuthGeneration{Exists: true, Digest: "whatever"}); !ok || err != nil || len(f.events) != 0 {
		t.Fatalf("installed write: ok=%v err=%v events=%v", ok, err, f.events)
	}
}

// A turn admitted while the fence is being acquired (the TUI talks to the
// app-server socket directly, not through the fence) is not killed: the last
// idle check runs inside the restart, right before the stop. Same for a
// sibling that turns busy meanwhile.
func TestCodexSwitchRechecksIdleAfterTheFence(t *testing.T) {
	for _, tc := range []struct {
		name string
		turn func(*fakeCodexSwitch)
	}{
		{"own turn", func(f *fakeCodexSwitch) { f.ownIdle = false }},
		{"sibling turn", func(f *fakeCodexSwitch) { f.siblingBusy = true }},
		{"sibling unknown", func(f *fakeCodexSwitch) { f.siblingUnknown = true }},
		{"own state unreadable", func(f *fakeCodexSwitch) { f.ownErr = errors.New("eof") }},
	} {
		f := idleLaunch()
		entered, release := make(chan struct{}), make(chan struct{})
		f.duringFence = func() {
			close(entered)
			<-release
		}
		a := newAccountSwitchAdapter(f.deps())
		type result struct {
			ok  bool
			err error
		}
		done := make(chan result, 1)
		go func() {
			_, ok, err := a.Write(context.Background(), switchTo7(), f.file)
			done <- result{ok, err}
		}()
		<-entered
		tc.turn(f)
		close(release)
		r := <-done
		if r.ok || !errors.Is(r.err, accountpool.ErrTurnBusy) {
			t.Fatalf("%s: ok=%v err=%v, want a turn-busy error", tc.name, r.ok, r.err)
		}
		if len(f.events) != 0 || !f.running || f.file.Digest != "A" || a.startedOn != 3 {
			t.Fatalf("%s: events=%v running=%v file=%s startedOn=%d", tc.name, f.events, f.running, f.file.Digest, a.startedOn)
		}
	}
}

// The start fails after a good write: nothing is announced, the repair flag
// stays and no adoption is reported until a beat brings the backend back;
// then the switch completes once, without a second stop.
func TestCodexSwitchIsNotDoneWhileTheBackendIsDown(t *testing.T) {
	f := idleLaunch()
	// The restart's start and the successor check's start both fail.
	f.startFailures = 2
	a, s, outcome, committed, _ := performSwitch(t, f)
	if outcome != accountpool.SwitchIncomplete || committed == nil {
		t.Fatalf("perform: %v %v", outcome, committed)
	}
	if len(f.notices) != 0 || !f.repair || len(f.adoptions) != 0 || f.running {
		t.Fatalf("down backend reported done: notices=%v repair=%v adoptions=%v running=%v", f.notices, f.repair, f.adoptions, f.running)
	}
	if f.file.Digest != "B" || a.startedOn != 7 {
		t.Fatalf("credentials not installed: %s startedOn=%d", f.file.Digest, a.startedOn)
	}
	// The next beat starts the app-server again.
	if err := a.Heartbeat(context.Background()); err != nil {
		t.Fatal(err)
	}
	if !f.running || len(f.notices) != 0 {
		t.Fatalf("beat: running=%v notices=%v", f.running, f.notices)
	}
	outcome, committed, err := s.Finish(context.Background(), committed)
	if err != nil || outcome != accountpool.SwitchDone || committed != nil {
		t.Fatalf("finish: %v %v %v", outcome, committed, err)
	}
	if strings.Count(strings.Join(f.events, ","), "stop") != 1 {
		t.Fatalf("stopped more than once: %v", f.events)
	}
	if len(f.notices) != 1 || f.repair || strings.Join(f.adoptions, ",") != "7@2:reattach" {
		t.Fatalf("after: notices=%v repair=%v adoptions=%v", f.notices, f.repair, f.adoptions)
	}
	_ = a.Heartbeat(context.Background())
	if len(f.notices) != 1 || len(f.adoptions) != 1 {
		t.Fatalf("announced twice: %v %v", f.notices, f.adoptions)
	}
}

// The app-server came back but the TUI has not loaded its thread in it yet:
// not done. Once it has, the retry completes without stopping again.
func TestCodexSwitchWaitsForTheThreadToReattach(t *testing.T) {
	f := idleLaunch()
	f.tuiReattaches = false
	_, s, outcome, committed, _ := performSwitch(t, f)
	if outcome != accountpool.SwitchIncomplete || committed == nil || len(f.notices) != 0 || !f.repair || len(f.adoptions) != 0 {
		t.Fatalf("perform: %v notices=%v repair=%v adoptions=%v", outcome, f.notices, f.repair, f.adoptions)
	}
	f.loaded = 1 // the TUI reconnected and resumed its thread
	outcome, _, err := s.Finish(context.Background(), committed)
	if err != nil || outcome != accountpool.SwitchDone || len(f.notices) != 1 || f.repair || len(f.adoptions) != 1 {
		t.Fatalf("finish: %v %v notices=%v repair=%v adoptions=%v", outcome, err, f.notices, f.repair, f.adoptions)
	}
	if strings.Count(strings.Join(f.events, ","), "stop") != 1 {
		t.Fatalf("stopped more than once: %v", f.events)
	}
	// A CAS miss in the down window, then the retry's restart before the
	// TUI is back: the thread from before the first stop is still owed.
	f = idleLaunch()
	f.tuiReattaches = false
	f.writeMisses = true
	a := newAccountSwitchAdapter(f.deps())
	if _, ok, _ := a.Write(context.Background(), switchTo7(), f.file); ok {
		t.Fatal("missed write reported written")
	}
	f.writeMisses = false
	if _, ok, err := a.Write(context.Background(), switchTo7(), f.file); !ok || err != nil {
		t.Fatalf("retry write: %v %v", ok, err)
	}
	if ready, _ := a.SuccessorReady(context.Background(), 7); ready {
		t.Fatal("confirmed after two restarts although the TUI never reattached")
	}
	f.loaded = 1
	if ready, err := a.SuccessorReady(context.Background(), 7); !ready || err != nil {
		t.Fatalf("reattached: %v %v", ready, err)
	}
	// A backend that had no thread loaded needs only to answer.
	f = idleLaunch()
	f.loaded, f.tuiReattaches = 0, false
	if _, _, outcome, _, err := performSwitch(t, f); err != nil || outcome != accountpool.SwitchDone {
		t.Fatalf("no thread: %v %v", outcome, err)
	}
}

func TestCodexBackendFollowsAnAdoptedBinding(t *testing.T) {
	f := idleLaunch()
	a := newAccountSwitchAdapter(f.deps())
	// A sibling committed and wrote account 7; the heartbeat adopted it.
	f.bound, f.generation = 7, 2
	f.repair = true
	f.fileAuth = json.RawMessage(codexAuthB)
	if err := a.Heartbeat(context.Background()); err != nil {
		t.Fatal(err)
	}
	if strings.Contains(strings.Join(f.events, ","), "stop") {
		t.Fatal("restarted before the repair check confirmed the file")
	}
	// The repair check found the file on account 7 and asks the gate; a
	// sibling runs a turn.
	f.siblingBusy = true
	if ready, err := a.SuccessorReady(context.Background(), 0); ready || !errors.Is(err, accountpool.ErrTurnBusy) || strings.Contains(strings.Join(f.events, ","), "stop") {
		t.Fatalf("restarted while a sibling ran a turn: ready=%v err=%v events=%v", ready, err, f.events)
	}
	f.siblingBusy = false
	if ready, err := a.SuccessorReady(context.Background(), 0); !ready || err != nil || a.startedOn != 7 {
		t.Fatalf("successor: ready=%v err=%v startedOn=%d", ready, err, a.startedOn)
	}
	if len(f.notices) != 0 {
		t.Fatalf("announced before the repair cleared: %v", f.notices)
	}
	// A beat while the repair is still pending announces nothing.
	_ = a.Heartbeat(context.Background())
	if len(f.notices) != 0 {
		t.Fatalf("announced while the repair was pending: %v", f.notices)
	}
	a.ClearRepair()
	if f.pokes == 0 {
		t.Fatal("cleared repair did not ask for a beat")
	}
	_ = a.Heartbeat(context.Background())
	if len(f.notices) != 1 || !strings.Contains(f.notices[0], "#7") {
		t.Fatalf("adoption notice: %v", f.notices)
	}
	if strings.Join(f.adoptions, ",") != "7@2:reattach" {
		t.Fatalf("adoption reports: %v", f.adoptions)
	}
	// Nothing more to follow.
	_ = a.Heartbeat(context.Background())
	if strings.Count(strings.Join(f.events, ","), "stop") != 1 || len(f.notices) != 1 {
		t.Fatalf("restarted or announced twice for one adoption: %v %v", f.events, f.notices)
	}
}

// Without a repair flag the beat itself follows the binding; a turn that
// starts before the stop vetoes it, and a failed start owes the notice
// until the backend runs.
func TestCodexBeatFollowsTheBindingOnlyAtARealIdle(t *testing.T) {
	f := idleLaunch()
	a := newAccountSwitchAdapter(f.deps())
	f.bound, f.generation = 7, 2
	// Busy only for the check inside the restart (after the first look).
	looks := 0
	d := a.d
	d.threadsAt = func(context.Context, string) (bool, int, error) { looks++; return false, 1, nil }
	_ = a.Heartbeat(context.Background())
	if looks != 1 || strings.Contains(strings.Join(f.events, ","), "stop") || a.startedOn != 3 || len(f.notices) != 0 {
		t.Fatalf("veto: looks=%d events=%v startedOn=%d notices=%v", looks, f.events, a.startedOn, f.notices)
	}
	d.threadsAt = func(context.Context, string) (bool, int, error) { return true, f.loaded, nil }
	f.startFailures = 2 // the restart's start and the confirmation's
	_ = a.Heartbeat(context.Background())
	if f.running || a.startedOn != 7 || len(f.notices) != 0 || len(f.adoptions) != 0 {
		t.Fatalf("down: running=%v startedOn=%d notices=%v", f.running, a.startedOn, f.notices)
	}
	_ = a.Heartbeat(context.Background())
	if !f.running || len(f.notices) != 1 || len(f.adoptions) != 1 || strings.Count(strings.Join(f.events, ","), "stop") != 1 {
		t.Fatalf("back: running=%v notices=%v adoptions=%v events=%v", f.running, f.notices, f.adoptions, f.events)
	}
}

// The adoption report: a server without the route is not asked again and
// is no error; a failed report is repeated at the next beat, once.
func TestCodexAdoptionReport(t *testing.T) {
	f := idleLaunch()
	f.adoptErr = accountpool.ErrAdoptedUnsupported
	_, _, outcome, _, err := performSwitch(t, f)
	if err != nil || outcome != accountpool.SwitchDone || len(f.adoptions) != 1 {
		t.Fatalf("unsupported: %v %v %v", outcome, err, f.adoptions)
	}
	f = idleLaunch()
	f.adoptErr = errors.New("connection reset")
	a, _, outcome, _, err := performSwitch(t, f)
	if err != nil || outcome != accountpool.SwitchDone || len(f.adoptions) != 1 || len(f.notices) != 1 {
		t.Fatalf("failed report: %v %v %v", outcome, err, f.adoptions)
	}
	f.adoptErr = nil
	_ = a.Heartbeat(context.Background())
	_ = a.Heartbeat(context.Background())
	if strings.Join(f.adoptions, ",") != "7@2:reattach,7@2:reattach" {
		t.Fatalf("report not repeated exactly once: %v", f.adoptions)
	}
}

type codexAdoptStatus int

func (e codexAdoptStatus) Error() string   { return fmt.Sprintf("HTTP %d", int(e)) }
func (e codexAdoptStatus) HTTPStatus() int { return int(e) }

// A report that keeps failing stops after accountpool.AdoptedReportTries
// attempts; a refusal (4xx) is not repeated at all.
func TestCodexAdoptionReportIsBounded(t *testing.T) {
	f := idleLaunch()
	f.adoptErr = errors.New("connection reset")
	a, _, outcome, _, err := performSwitch(t, f)
	if err != nil || outcome != accountpool.SwitchDone {
		t.Fatalf("switch: %v %v", outcome, err)
	}
	for i := 0; i < 2*accountpool.AdoptedReportTries; i++ {
		_ = a.Heartbeat(context.Background())
	}
	if len(f.adoptions) != accountpool.AdoptedReportTries {
		t.Fatalf("attempts: %d (%v), want %d", len(f.adoptions), f.adoptions, accountpool.AdoptedReportTries)
	}

	f = idleLaunch()
	f.adoptErr = codexAdoptStatus(409)
	a, _, _, _, _ = performSwitch(t, f)
	_ = a.Heartbeat(context.Background())
	_ = a.Heartbeat(context.Background())
	if len(f.adoptions) != 1 {
		t.Fatalf("refusal repeated: %v", f.adoptions)
	}

	f = idleLaunch()
	f.adoptErr = codexAdoptStatus(503)
	a, _, _, _, _ = performSwitch(t, f)
	f.adoptErr = nil
	_ = a.Heartbeat(context.Background())
	_ = a.Heartbeat(context.Background())
	if len(f.adoptions) != 2 {
		t.Fatalf("5xx not retried once: %v", f.adoptions)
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
	// The backend still runs account 3: the gate restarts it at this idle
	// point before the switch is announced.
	if ready, err := a.SuccessorReady(context.Background(), 7); !ready || err != nil || a.startedOn != 7 {
		t.Fatalf("successor: %v %v %d", ready, err, a.startedOn)
	}
	if got := strings.Join(f.events, ","); got != "stop,start" {
		t.Fatalf("events: %s", got)
	}
	a.Done(3, "a", res, f.file, "quota")
	_ = a.Heartbeat(context.Background())
	if len(f.notices) != 1 {
		t.Fatalf("notices: %v", f.notices)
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
