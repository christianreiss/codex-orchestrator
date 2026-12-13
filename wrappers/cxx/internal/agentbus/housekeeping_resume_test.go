package agentbus

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/config"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/housekeeping"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/ipc"
)

// settleServer answers a Claude housekeeping run. Its second Inspect, the one
// after the sessions were set aside, waits until the test lets it answer.
type settleServer struct {
	calls     atomic.Int32
	setAside  chan struct{}
	answer    chan struct{}
	protected []string
}

func (s *settleServer) Inspect(context.Context) (housekeeping.Protection, error) {
	if s.calls.Add(1) == 2 {
		close(s.setAside)
		<-s.answer
	}
	return housekeeping.Protection{
		Policy: housekeeping.Policy{Enabled: true, RetentionDays: 30, MaxBytes: 5 << 30, MinAgeDays: 7},
		IDs:    s.protected,
	}, nil
}
func (*settleServer) Reserve(context.Context, string) (housekeeping.Protection, error) {
	return housekeeping.Protection{}, errors.New("not used by Claude runs")
}
func (*settleServer) Release(context.Context, string) error             { return nil }
func (*settleServer) Report(context.Context, housekeeping.Result) error { return nil }

// oldClaudeSession writes a transcript housekeeping selects: idle for 40 days.
func oldClaudeSession(t *testing.T, root, id string) string {
	t.Helper()
	path := filepath.Join(root, "projects", "-work", id+".jsonl")
	writeNativeSession(t, path)
	old := time.Now().Add(-40 * 24 * time.Hour)
	if err := os.Chtimes(path, old, old); err != nil {
		t.Fatal(err)
	}
	return path
}

func claudeDeliveryClient() *relayClient {
	return &relayClient{http: &http.Client{Transport: roundTripFunc(func(*http.Request) (*http.Response, error) {
		return &http.Response{StatusCode: 200, Header: make(http.Header), Body: io.NopCloser(strings.NewReader(`{}`))}, nil
	})}}
}

// A delivery that arrives while housekeeping has its session set aside waits
// for the run's decision instead of settling the delivery dead: the session
// comes back and the delivery runs on it. A session really deleted is still
// missing, at once.
func TestClaudeDeliveryDuringHousekeepingFindsItsSession(t *testing.T) {
	const id = headlessUUID
	home := t.TempDir()
	t.Setenv("HOME", home)
	root := filepath.Join(home, ".claude")
	transcript := oldClaudeSession(t, root, id)
	old := startNativeCommand
	defer func() { startNativeCommand = old }()
	var started, foundAtStart atomic.Bool
	startNativeCommand = func(*exec.Cmd) error {
		started.Store(true)
		_, err := os.Stat(transcript)
		foundAtStart.Store(err == nil)
		return errors.New("fixture start failure")
	}
	delivery := &relayDelivery{Target: map[string]any{"engine": config.EngineClaude, "cwd": home}}

	server := &settleServer{setAside: make(chan struct{}), answer: make(chan struct{})}
	run := make(chan housekeeping.Result, 1)
	runErr := make(chan error, 1)
	go func() {
		r, err := housekeeping.Run(context.Background(), housekeeping.Options{
			Root: root, Engine: config.EngineClaude, Server: server,
			Busy:   func(string) (bool, error) { return false, nil },
			Settle: time.Millisecond, Identify: time.Millisecond,
		})
		run <- r
		runErr <- err
	}()
	<-server.setAside
	if _, err := os.Stat(transcript); !os.IsNotExist(err) {
		t.Fatalf("the run did not set the session aside: %v", err)
	}
	delivered := make(chan nativeResult, 1)
	go func() {
		delivered <- claudeDeliveryClient().runNative(context.Background(), &config.Config{}, delivery, id, true)
	}()
	fence := filepath.Join(root, ".cxx-housekeeping", "resume", id+".lock")
	for held := false; !held; {
		select {
		case result := <-delivered:
			close(server.answer)
			<-run
			t.Fatalf("the delivery ended while its session was set aside: %+v", result)
		case <-time.After(10 * time.Millisecond):
			lock, err := ipc.TryAcquireExclusivePath(fence)
			held = errors.Is(err, ipc.ErrHeld)
			if err == nil {
				_ = lock.Release()
			}
		}
	}
	close(server.answer)
	result := <-delivered
	if r, err := <-run, <-runErr; err != nil || r.Deleted != 0 {
		t.Fatalf("run %+v %v", r, err)
	}
	if result.MissingTranscript || !started.Load() || !foundAtStart.Load() {
		t.Fatalf("the delivery did not run on its restored session: %+v started=%v found=%v", result, started.Load(), foundAtStart.Load())
	}

	// No delivery during the next run: the session is deleted, and a later
	// delivery is settled missing without waiting.
	started.Store(false)
	server = &settleServer{setAside: make(chan struct{}), answer: make(chan struct{})}
	close(server.answer)
	r, err := housekeeping.Run(context.Background(), housekeeping.Options{
		Root: root, Engine: config.EngineClaude, Server: server,
		Busy:   func(string) (bool, error) { return false, nil },
		Settle: time.Millisecond, Identify: time.Millisecond,
	})
	if err != nil || r.Deleted != 1 {
		t.Fatalf("run %+v %v", r, err)
	}
	begin := time.Now()
	result = claudeDeliveryClient().runNative(context.Background(), &config.Config{}, delivery, id, true)
	if started.Load() || !result.MissingTranscript || !errors.Is(result.Err, errNativeTranscriptMissing) {
		t.Fatalf("a deleted session was not settled missing: %+v started=%v", result, started.Load())
	}
	if time.Since(begin) > 5*time.Second {
		t.Fatal("a deleted session waited")
	}
}

// A session still set aside after the wait (a run that stopped mid-way) is
// not proven gone: the delivery is retried, not settled dead.
func TestClaudeSessionStillSetAsideIsNotMissing(t *testing.T) {
	const id = headlessUUID
	home := t.TempDir()
	t.Setenv("HOME", home)
	root := filepath.Join(home, ".claude")
	record, _ := json.Marshal(map[string]any{
		"version": 1, "token": "33333333-3333-4333-8333-333333333333",
		"sessions": []map[string]any{{"id": id, "project": "-work", "bytes": 3}},
	})
	writeNativeSession(t, filepath.Join(root, ".cxx-housekeeping", "aside.json"))
	if err := os.WriteFile(filepath.Join(root, ".cxx-housekeeping", "aside.json"), record, 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(root, "projects", "-work"), 0o700); err != nil {
		t.Fatal(err)
	}
	err := checkNativeTranscript(config.EngineClaude, id)
	if err == nil || errors.Is(err, errNativeTranscriptMissing) {
		t.Fatalf("a session set aside was taken as missing: %v", err)
	}
}
