package housekeeping

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"maps"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/config"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/ipc"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/sessionguard"
)

const idOther = "44444444-4444-4444-8444-444444444444"

// claudeSession writes a bundle: transcript, subagent and tool result.
func claudeSession(t *testing.T, root, id string, age int) {
	t.Helper()
	for _, p := range []string{id + ".jsonl", id + "/subagents/agent-a.jsonl", id + "/tool-results/b.txt"} {
		path := fileAt(t, root, "projects/p/"+p, age)
		st, _ := os.Stat(path)
		if err := os.WriteFile(path, []byte(`{"of":"`+id+" "+p+`"}`+"\n"), 0600); err != nil {
			t.Fatal(err)
		}
		_ = os.Chtimes(path, st.ModTime(), st.ModTime())
	}
}

// tree is every file below projects with its content and time.
func tree(t *testing.T, root string) map[string]string {
	t.Helper()
	out := map[string]string{}
	err := filepath.Walk(filepath.Join(root, "projects"), func(path string, st os.FileInfo, err error) error {
		if err != nil || st.IsDir() {
			return err
		}
		raw, err := os.ReadFile(path)
		rel, _ := filepath.Rel(root, path)
		out[rel] = st.ModTime().UTC().String() + string(raw)
		return err
	})
	if err != nil {
		t.Fatal(err)
	}
	return out
}

func has(files map[string]string, id string) bool {
	for path := range files {
		if strings.Contains(path, id) {
			return true
		}
	}
	return false
}

func claudeOpts(root string, f *fakeServer, live func() liveSessions) Options {
	o := opts(root, "claude", f)
	o.Live = func(string) (liveSessions, error) { return live(), nil }
	return o
}

func open(ids ...string) liveSessions {
	l := liveSessions{ids: map[string]bool{}}
	for _, id := range ids {
		l.ids[id] = true
	}
	return l
}

func noLeftovers(t *testing.T, root string) {
	t.Helper()
	exists(t, asidePath(root), false)
	if left, _ := os.ReadDir(filepath.Join(root, ".cxx-housekeeping", "quarantine")); len(left) != 0 {
		t.Fatalf("quarantine not empty: %v", left)
	}
}

// A workstation always has a session open. Only that one stays, even when
// nothing was written to it for longer than the retention.
func TestClaudeRemovesIdleSessionsBesideARunningOne(t *testing.T) {
	root := t.TempDir()
	claudeSession(t, root, idOld, 40)
	claudeSession(t, root, idKeep, 40) // open in a window nobody typed into
	claudeSession(t, root, idOther, 1)
	memory := fileAt(t, root, "projects/p/memory/MEMORY.md", 90)
	_ = os.WriteFile(filepath.Join(root, "history.jsonl"), []byte(`{"display":"a","sessionId":"`+idOld+`"}`+"\n"+`{"display":"b","sessionId":"`+idKeep+`"}`+"\n"), 0600)
	guard, err := sessionguard.LaunchAt(root) // the running clx
	if err != nil {
		t.Fatal(err)
	}
	defer guard.Release()
	f := testServer()
	o := claudeOpts(root, f, func() liveSessions { return open(idKeep) })
	o.setAside = func() {
		second, err := sessionguard.LaunchAt(root)
		if err != nil {
			t.Errorf("a launch is refused during the removal: %v", err)
			return
		}
		second.Release()
	}
	before := tree(t, root)
	r, err := Run(context.Background(), o)
	if err != nil || r.Outcome != "completed" || r.Deleted != 1 || r.FreedBytes == 0 || r.CandidateBytes != r.FreedBytes || r.BytesAfter != r.BytesBefore-r.FreedBytes {
		t.Fatalf("%+v %v", r, err)
	}
	after := tree(t, root)
	if has(after, idOld) {
		t.Fatal("the idle session is still there")
	}
	maps.DeleteFunc(before, func(path, _ string) bool { return strings.Contains(path, idOld) })
	if !maps.Equal(before, after) {
		t.Fatalf("other files changed:\n%v\n%v", before, after)
	}
	exists(t, memory, true)
	raw, _ := os.ReadFile(filepath.Join(root, "history.jsonl"))
	if string(raw) != `{"display":"b","sessionId":"`+idKeep+`"}`+"\n" {
		t.Fatalf("history: %s", raw)
	}
	if f.reservations != 0 {
		t.Fatal("the server was asked to refuse launches")
	}
	noLeftovers(t, root)
	exists(t, filepath.Join(root, "history.jsonl.lock"), false)
}

// While the sessions are set aside everything can still change. Each case must
// bring the session back completely, and only that session.
func TestClaudeSessionUsedDuringRemovalComesBack(t *testing.T) {
	for name, use := range map[string]func(t *testing.T, root string, f *fakeServer, live *liveSessions){
		"resumed": func(_ *testing.T, _ string, _ *fakeServer, live *liveSessions) { *live = open(idOld) },
		"fleet binding": func(_ *testing.T, _ string, f *fakeServer, _ *liveSessions) {
			f.p.IDs = []string{idOld}
		},
		"background job": func(t *testing.T, root string, _ *fakeServer, _ *liveSessions) {
			_ = writeJSON(filepath.Join(root, "jobs/a/state.json"), map[string]any{"sessionId": idKeep, "resumeSessionId": idOld})
		},
	} {
		t.Run(name, func(t *testing.T) {
			root := t.TempDir()
			claudeSession(t, root, idOld, 40)
			claudeSession(t, root, idOther, 40)
			before := tree(t, root)
			f, live := testServer(), open()
			o := claudeOpts(root, f, func() liveSessions { return live })
			o.setAside = func() {
				if len(tree(t, root)) != 0 {
					t.Error("not set aside yet")
				}
				use(t, root, f, &live)
			}
			r, err := Run(context.Background(), o)
			if err != nil || r.Outcome != "completed" || r.Deleted != 1 {
				t.Fatalf("%+v %v", r, err)
			}
			maps.DeleteFunc(before, func(path, _ string) bool { return strings.Contains(path, idOther) })
			if after := tree(t, root); !maps.Equal(before, after) {
				t.Fatalf("before %v\nafter %v", before, after)
			}
			noLeftovers(t, root)
		})
	}
}

// Whatever a process writes into a session during the removal survives: through
// a handle it already had, or as a new file in the old place.
func TestClaudeWritesDuringRemovalAreNeverLost(t *testing.T) {
	t.Run("open handle", func(t *testing.T) {
		root := t.TempDir()
		claudeSession(t, root, idOld, 40)
		path := filepath.Join(root, "projects/p/"+idOld+".jsonl")
		handle, err := os.OpenFile(path, os.O_APPEND|os.O_WRONLY, 0)
		if err != nil {
			t.Fatal(err)
		}
		defer handle.Close()
		before, _ := os.ReadFile(path)
		o := claudeOpts(root, testServer(), func() liveSessions { return open() })
		o.setAside = func() { _, _ = handle.WriteString("new turn\n") }
		r, err := Run(context.Background(), o)
		if err != nil || r.Deleted != 0 {
			t.Fatalf("%+v %v", r, err)
		}
		if after, _ := os.ReadFile(path); string(after) != string(before)+"new turn\n" {
			t.Fatalf("%s", after)
		}
		noLeftovers(t, root)
	})
	t.Run("new file", func(t *testing.T) {
		root := t.TempDir()
		claudeSession(t, root, idOld, 40)
		path := filepath.Join(root, "projects/p/"+idOld+".jsonl")
		before, _ := os.ReadFile(path)
		o := claudeOpts(root, testServer(), func() liveSessions { return open() })
		o.setAside = func() { _ = os.WriteFile(path, []byte("new turn\n"), 0600) }
		r, err := Run(context.Background(), o)
		if err != nil || r.Deleted != 0 {
			t.Fatalf("%+v %v", r, err)
		}
		if after, _ := os.ReadFile(path); string(after) != "new turn\n" {
			t.Fatalf("new file replaced: %s", after)
		}
		receipts, _ := filepath.Glob(filepath.Join(root, ".cxx-housekeeping/recovered/*.json"))
		if len(receipts) != 1 {
			t.Fatal(receipts)
		}
		raw, _ := os.ReadFile(receipts[0])
		var receipt struct {
			Copies []string `json:"retained_copies"`
		}
		_ = json.Unmarshal(raw, &receipt)
		if len(receipt.Copies) != 1 {
			t.Fatalf("%s", raw)
		}
		if kept, _ := os.ReadFile(receipt.Copies[0]); !bytes.Equal(kept, before) {
			t.Fatalf("original lost: %s", kept)
		}
		exists(t, filepath.Join(root, "projects/p/"+idOld+"/tool-results/b.txt"), true)
		exists(t, asidePath(root), false)
	})
}

// A run that cannot be judged at the end puts everything back.
func TestClaudeUndoesARunItCannotFinish(t *testing.T) {
	for name, tc := range map[string]struct {
		change func(f *fakeServer, live *liveSessions)
		reason string
		fails  bool
	}{
		"unknown process":    {func(_ *fakeServer, l *liveSessions) { l.unknown = []string{"pid 7 claude"} }, "native_session_unidentified", false},
		"server unreachable": {func(f *fakeServer, _ *liveSessions) { f.inspectErr = errors.New("offline") }, "protection_unavailable", true},
		"switched off":       {func(f *fakeServer, _ *liveSessions) { f.p.Policy.Enabled = false }, "policy_changed", false},
		"longer retention":   {func(f *fakeServer, _ *liveSessions) { f.p.Policy.RetentionDays = 365 }, "policy_changed", false},
	} {
		t.Run(name, func(t *testing.T) {
			root := t.TempDir()
			claudeSession(t, root, idOld, 40)
			before := tree(t, root)
			f, live := testServer(), open()
			o := claudeOpts(root, f, func() liveSessions { return live })
			o.setAside = func() { tc.change(f, &live) }
			r, err := Run(context.Background(), o)
			if (err != nil) != tc.fails || r.Outcome != "skipped" || r.Reason != tc.reason || r.Deleted != 0 {
				t.Fatalf("%+v %v", r, err)
			}
			if after := tree(t, root); !maps.Equal(before, after) {
				t.Fatalf("before %v\nafter %v", before, after)
			}
			noLeftovers(t, root)
		})
	}
	t.Run("cancelled", func(t *testing.T) {
		root := t.TempDir()
		claudeSession(t, root, idOld, 40)
		before := tree(t, root)
		ctx, cancel := context.WithCancel(context.Background())
		o := claudeOpts(root, testServer(), func() liveSessions { return open() })
		o.Settle, o.setAside = time.Minute, cancel
		if _, err := Run(ctx, o); !errors.Is(err, context.Canceled) {
			t.Fatal(err)
		}
		if after := tree(t, root); !maps.Equal(before, after) {
			t.Fatal("not restored")
		}
		noLeftovers(t, root)
	})
}

func TestClaudeWaitsForAStartingProcessThenSkips(t *testing.T) {
	root := t.TempDir()
	claudeSession(t, root, idOld, 40)
	before := tree(t, root)
	asked := 0
	o := claudeOpts(root, testServer(), func() liveSessions {
		asked++
		return liveSessions{unknown: []string{"pid 7 claude"}}
	})
	o.Identify = 20 * time.Millisecond
	r, err := Run(context.Background(), o)
	if err != nil || r.Outcome != "skipped" || r.Reason != "native_session_unidentified" || r.Detail != "pid 7 claude" || asked < 2 {
		t.Fatalf("%+v %v after %d", r, err, asked)
	}
	if !maps.Equal(before, tree(t, root)) {
		t.Fatal("touched sessions without knowing whose they are")
	}
	o.Live = func(string) (liveSessions, error) {
		if asked++; asked%2 == 0 {
			return open(), nil
		}
		return liveSessions{unknown: []string{"pid 7 claude"}}, nil
	}
	o.Identify = time.Second
	if r, err = Run(context.Background(), o); err != nil || r.Deleted != 1 {
		t.Fatalf("%+v %v", r, err)
	}
}

// A run that dies between any two steps: before the sessions are deleted the
// next run puts them back, afterwards it completes the deletion.
func TestClaudeCrashInTheMiddle(t *testing.T) {
	history := `{"sessionId":"` + idOld + `"}` + "\n" + `{"sessionId":"` + idKeep + `"}` + "\n"
	prepare := func(t *testing.T, deleting bool) (string, *aside, map[string]string) {
		root := t.TempDir()
		claudeSession(t, root, idOld, 40)
		claudeSession(t, root, idOther, 40)
		claudeSession(t, root, idKeep, 1)
		_ = os.WriteFile(filepath.Join(root, "history.jsonl"), []byte(history), 0600)
		before := tree(t, root)
		sessions, err := scan(root, "claude")
		if err != nil {
			t.Fatal(err)
		}
		a := &aside{Version: 1, Token: idChild, Deleting: deleting}
		for _, s := range sessions {
			if s.ID != idKeep {
				a.Sessions = append(a.Sessions, newAsideSession(root, s))
			}
		}
		if err = writeJSON(asidePath(root), a); err != nil {
			t.Fatal(err)
		}
		return root, a, before
	}
	recoverRun := func(t *testing.T, root string) Result {
		t.Helper()
		guard, err := sessionguard.LaunchAt(root)
		if err != nil {
			t.Fatalf("a crashed run refuses launches: %v", err)
		}
		defer guard.Release()
		f := testServer()
		o := claudeOpts(root, f, func() liveSessions { return open(idKeep) })
		o.Automatic = true
		_ = writeJSON(filepath.Join(root, ".cxx-housekeeping/state.json"), map[string]any{"last_run": time.Now()})
		dry := o
		dry.DryRun = true
		if r, err := Run(context.Background(), dry); err != nil || r.Outcome != "recovery_required" {
			t.Fatalf("dry run %+v %v", r, err)
		}
		r, err := Run(context.Background(), o)
		if err != nil || r.Outcome != "recovered" {
			t.Fatalf("%+v %v", r, err)
		}
		noLeftovers(t, root)
		return r
	}
	t.Run("while moving away", func(t *testing.T) {
		root, a, before := prepare(t, false)
		part := a.Sessions[0].parts()[0]
		to := filepath.Join(a.quarantine(root), part)
		_ = os.MkdirAll(filepath.Dir(to), 0700)
		if err := os.Rename(filepath.Join(root, part), to); err != nil {
			t.Fatal(err)
		}
		if r := recoverRun(t, root); r.Deleted != 0 || !maps.Equal(before, tree(t, root)) {
			t.Fatalf("not restored: %+v", r)
		}
	})
	t.Run("while waiting", func(t *testing.T) {
		root, a, before := prepare(t, false)
		if err := a.move(root); err != nil {
			t.Fatal(err)
		}
		if r := recoverRun(t, root); r.Deleted != 0 || !maps.Equal(before, tree(t, root)) {
			t.Fatalf("not restored: %+v", r)
		}
	})
	t.Run("while moving back", func(t *testing.T) {
		root, a, before := prepare(t, false)
		if err := a.move(root); err != nil {
			t.Fatal(err)
		}
		if err := a.restore(root, a.Sessions[0]); err != nil {
			t.Fatal(err)
		}
		// Died between linking a file back and removing the copy.
		part := a.Sessions[1].parts()[0]
		if err := os.Link(filepath.Join(a.quarantine(root), part), filepath.Join(root, part)); err != nil {
			t.Fatal(err)
		}
		if r := recoverRun(t, root); r.Deleted != 0 || !maps.Equal(before, tree(t, root)) {
			t.Fatalf("not restored: %+v", r)
		}
	})
	t.Run("while deleting", func(t *testing.T) {
		root, a, _ := prepare(t, true)
		if err := a.move(root); err != nil {
			t.Fatal(err)
		}
		_ = os.Remove(filepath.Join(a.quarantine(root), a.Sessions[0].parts()[0]))
		r := recoverRun(t, root)
		after := tree(t, root)
		if r.Deleted != 2 || has(after, idOld) || has(after, idOther) || !has(after, idKeep) {
			t.Fatalf("%+v %v", r, after)
		}
		if raw, _ := os.ReadFile(filepath.Join(root, "history.jsonl")); strings.Contains(string(raw), idOld) || !strings.Contains(string(raw), idKeep) {
			t.Fatalf("history %s", raw)
		}
	})
}

func TestClaudeRecordCannotPointElsewhere(t *testing.T) {
	root := t.TempDir()
	for _, s := range []asideSession{{ID: "../../x", Project: "p"}, {ID: idOld, Project: ".."}, {ID: idOld, Project: "a/b"}} {
		_ = writeJSON(asidePath(root), aside{Version: 1, Token: idKeep, Deleting: true, Sessions: []asideSession{s}})
		if _, err := Run(context.Background(), claudeOpts(root, testServer(), func() liveSessions { return open() })); err == nil {
			t.Fatalf("accepted %+v", s)
		}
	}
}

// Claude appends to its prompt history under a lock directory. The cleanup takes
// the same lock: it waits, and no prompt entered meanwhile is lost.
func TestClaudeHistoryIsRewrittenUnderClaudesLock(t *testing.T) {
	root := t.TempDir()
	path, lock := filepath.Join(root, "history.jsonl"), filepath.Join(root, "history.jsonl.lock")
	_ = os.WriteFile(path, []byte(`{"sessionId":"`+idOld+`"}`+"\n"), 0600)
	var wg sync.WaitGroup
	wg.Add(1)
	const prompts = 200
	go func() {
		defer wg.Done()
		for range prompts {
			for os.Mkdir(lock, 0700) != nil {
				time.Sleep(50 * time.Microsecond)
			}
			f, err := os.OpenFile(path, os.O_APPEND|os.O_WRONLY|os.O_CREATE, 0600)
			if err == nil {
				_, _ = f.WriteString(`{"sessionId":"` + idKeep + `"}` + "\n")
				f.Close()
			}
			_ = os.Remove(lock)
		}
	}()
	for range 20 {
		if err := cleanClaudeHistory(context.Background(), root, map[string]bool{idOld: true}); err != nil && !errors.Is(err, errHistoryBusy) {
			t.Fatal(err)
		}
	}
	wg.Wait()
	if err := cleanClaudeHistory(context.Background(), root, map[string]bool{idOld: true}); err != nil {
		t.Fatal(err)
	}
	raw, _ := os.ReadFile(path)
	if n := strings.Count(string(raw), idKeep); n != prompts || strings.Contains(string(raw), idOld) {
		t.Fatalf("%d of %d prompts left", n, prompts)
	}

	// Held for long: the sessions are gone, their prompts follow next time.
	defer func(n int) { historyLockTries = n }(historyLockTries)
	historyLockTries = 1
	claudeSession(t, root, idOther, 40)
	_ = os.Mkdir(lock, 0700)
	o := claudeOpts(root, testServer(), func() liveSessions { return open() })
	if r, err := Run(context.Background(), o); !errors.Is(err, errHistoryBusy) || r.Deleted != 1 {
		t.Fatalf("%+v %v", r, err)
	}
	exists(t, lock, true)
	_ = os.Remove(lock)
	if r, err := Run(context.Background(), o); err != nil || r.Outcome != "recovered" {
		t.Fatalf("%+v %v", r, err)
	}
	// A lock nobody refreshed for a minute belongs to a process that died.
	_ = os.Mkdir(lock, 0700)
	past := time.Now().Add(-2 * time.Minute)
	_ = os.Chtimes(lock, past, past)
	historyLockTries = 3
	if err := cleanClaudeHistory(context.Background(), root, map[string]bool{idOld: true}); err != nil {
		t.Fatal(err)
	}
}

func TestClaudeSecondRunAndOtherHomesAreSeparate(t *testing.T) {
	mine, theirs := t.TempDir(), t.TempDir() // two users with a copy of the same session
	claudeSession(t, mine, idOld, 40)
	claudeSession(t, theirs, idOld, 40)
	codex := fileAt(t, theirs, "sessions/x/rollout-date-"+idOld+".jsonl", 40)
	before := tree(t, theirs)
	o := claudeOpts(mine, testServer(), func() liveSessions { return open() })
	o.setAside = func() {
		second := o
		second.setAside = nil
		r, err := Run(context.Background(), second)
		if err != nil || r.Outcome != "skipped" || r.Reason != "active_launch_or_maintenance" {
			t.Errorf("second run beside the first: %+v %v", r, err)
		}
	}
	if r, err := Run(context.Background(), o); err != nil || r.Deleted != 1 {
		t.Fatalf("%+v %v", r, err)
	}
	if !maps.Equal(before, tree(t, theirs)) {
		t.Fatal("another home changed")
	}
	// The other engine keeps its own rule: a running process defers it.
	co := opts(theirs, "codex", testServer())
	co.Busy = func(string) (bool, error) { return true, nil }
	if r, err := Run(context.Background(), co); err != nil || r.Reason != "native_process_active" {
		t.Fatalf("%+v %v", r, err)
	}
	exists(t, codex, true)
}

// Without a following run nothing may stay set aside.
func TestClaudeSwitchedOffRestoresAnInterruptedRun(t *testing.T) {
	home := t.TempDir()
	t.Setenv("HOME", home)
	root := filepath.Join(home, ".claude")
	claudeSession(t, root, idOld, 40)
	before := tree(t, root)
	sessions, err := scan(root, "claude")
	if err != nil {
		t.Fatal(err)
	}
	a := &aside{Version: 1, Token: idKeep, Sessions: []asideSession{newAsideSession(root, sessions[0])}}
	if err = writeJSON(asidePath(root), a); err != nil {
		t.Fatal(err)
	}
	if err = a.move(root); err != nil {
		t.Fatal(err)
	}
	if err = Automatic(context.Background(), &config.Config{Engine: "claude"}, io.Discard); err != nil {
		t.Fatal(err)
	}
	if !maps.Equal(before, tree(t, root)) {
		t.Fatal("not restored")
	}
	noLeftovers(t, root)
	// Nothing to do creates nothing.
	empty := t.TempDir()
	if err = RestoreAside(context.Background(), empty); err != nil {
		t.Fatal(err)
	}
	if files, _ := os.ReadDir(empty); len(files) != 0 {
		t.Fatal(files)
	}
}

// An exclusive journal of an earlier version keeps its own procedure.
func TestClaudeFinishesAnExclusiveJournalExclusively(t *testing.T) {
	root := t.TempDir()
	claudeSession(t, root, idOld, 40)
	_ = writeJSON(filepath.Join(root, ".cxx-housekeeping/journal.json"), journal{Version: 2, Token: idKeep, Engine: "claude", Phase: "prepared"})
	guard, err := ipc.TryAcquireSharedPath(filepath.Join(root, ".cxx-housekeeping.lock"))
	if err != nil {
		t.Fatal(err)
	}
	o := claudeOpts(root, testServer(), func() liveSessions { return open() })
	if r, err := Run(context.Background(), o); err != nil || r.Outcome != "skipped" {
		t.Fatalf("%+v %v", r, err)
	}
	guard.Release()
	if r, err := Run(context.Background(), o); err != nil || r.Outcome != "recovered" {
		t.Fatalf("%+v %v", r, err)
	}
	if r, err := Run(context.Background(), o); err != nil || r.Deleted != 1 {
		t.Fatalf("%+v %v", r, err)
	}
}

// Without /proc a process cannot be matched to a session, so any running one
// defers the run.
func TestClaudeWithoutProcDefersToAnyRunningProcess(t *testing.T) {
	goos, output := processGOOS, psOutput
	defer func() { processGOOS, psOutput = goos, output }()
	processGOOS = "darwin"
	listing := fmt.Sprintf("%5d 4242 /usr/local/bin/claude\n", os.Getuid())
	psOutput = func() ([]byte, error) { return []byte(listing), nil }
	root := t.TempDir()
	claudeSession(t, root, idOld, 40)
	o := Options{Root: root, Engine: "claude", Server: testServer(), Settle: time.Nanosecond, Identify: time.Nanosecond}
	if r, err := Run(context.Background(), o); err != nil || r.Reason != "native_session_unidentified" {
		t.Fatalf("%+v %v", r, err)
	}
	listing = ""
	if r, err := Run(context.Background(), o); err != nil || r.Deleted != 1 {
		t.Fatalf("%+v %v", r, err)
	}
}
