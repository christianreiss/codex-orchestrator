package codex

import (
	"context"
	"encoding/json"
	"errors"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/config"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/testhome"
	"golang.org/x/net/websocket"
)

func TestReceiverSwitchCapableOnlyForTheInteractiveTUI(t *testing.T) {
	on := &config.Config{}
	on.AgentMessaging.ReceiverEnabled = true
	off := &config.Config{}
	for _, tc := range []struct {
		cfg       *config.Config
		args      []string
		tty, want bool
	}{
		{on, nil, true, true},
		{on, []string{"resume", "native-id"}, true, true},
		{on, []string{"fork", "native-id"}, true, true},
		{on, []string{"--model", "gpt", "prompt text"}, true, true},
		{on, []string{"exec", "prompt"}, true, false},
		{on, []string{"e", "prompt"}, true, false},
		{on, []string{"review"}, true, false},
		{on, []string{"login"}, true, false},
		{on, []string{"mcp", "list"}, true, false},
		{on, []string{"--remote", "ws://elsewhere"}, true, false},
		{on, nil, false, false},
		{off, nil, true, false},
		{nil, nil, true, false},
	} {
		if got := ReceiverSwitchCapable(tc.cfg, tc.args, tc.tty, tc.tty); got != tc.want {
			t.Errorf("%v tty=%v: capable = %v, want %v", tc.args, tc.tty, got, tc.want)
		}
	}
}

// The account switch restarts the receiver server on the same socket: the
// old process is gone before the write runs, the new one has the same
// arguments, and the session's final cleanup still stops whatever runs.
func TestReceiverBackendRestartsOnTheSameSocket(t *testing.T) {
	dir := t.TempDir()
	t.Setenv("HOME", dir)
	t.Setenv("CODEX_HOME", filepath.Join(dir, ".codex"))
	session, err := AcquireAuthSession()
	if err != nil {
		t.Fatal(err)
	}
	defer FinishAuthSession(session)
	lease, err := AcquireActiveChild()
	if err != nil {
		t.Fatal(err)
	}
	defer lease.Release()
	t.Setenv("CXX_AGENT_PORTAL_SOCKET", filepath.Join(dir, "broker.sock"))
	t.Setenv("CXX_TEST_RECEIVER_DIR", dir)
	path := filepath.Join(dir, "native")
	// Each start appends its argv to "starts" and marks itself running; a
	// TERM removes the mark. The socket is a plain file here.
	script := `#!/bin/sh
printf '%s\n' "$*" >> "$CXX_TEST_RECEIVER_DIR/starts"
: > "$CXX_TEST_RECEIVER_DIR/running"
trap 'rm -f "$CXX_TEST_RECEIVER_DIR/running"; exit 0' TERM
: > "$CXX_TEST_RECEIVER_DIR/codex.sock"
while :; do sleep 0.02; done
`
	if err := os.WriteFile(path, []byte(script), 0o700); err != nil {
		t.Fatal(err)
	}
	backend := &ReceiverBackend{}
	if backend.Running() || backend.Socket() != "" {
		t.Fatal("an unattached backend reports a server")
	}
	if err := backend.Restart(nil); !errors.Is(err, ErrNoReceiverBackend) {
		t.Fatalf("restart without a server: %v", err)
	}
	ctx := WithReceiverBackend(context.Background(), backend)
	_, cleanup, err := startReceiverServer(ctx, path, []string{"-c", "model=x"}, os.Environ(), session, lease)
	if err != nil {
		t.Fatal(err)
	}
	socket := filepath.Join(dir, "codex.sock")
	if !backend.Running() || backend.Socket() != socket {
		t.Fatalf("attached: running=%v socket=%q", backend.Running(), backend.Socket())
	}
	firstStart := backend.StartedAt()
	var sawRunning, sawSocket bool
	if err := backend.Restart(func() {
		_, runErr := os.Stat(filepath.Join(dir, "running"))
		_, sockErr := os.Stat(socket)
		sawRunning, sawSocket = runErr == nil, sockErr == nil
	}); err != nil {
		t.Fatal(err)
	}
	if sawRunning || sawSocket {
		t.Fatalf("write ran beside the old server: running=%v socket=%v", sawRunning, sawSocket)
	}
	if !backend.Running() || !backend.StartedAt().After(firstStart) {
		t.Fatal("server not started again")
	}
	starts, _ := os.ReadFile(filepath.Join(dir, "starts"))
	lines := strings.Split(strings.TrimSpace(string(starts)), "\n")
	if len(lines) != 2 || lines[0] != lines[1] || !strings.Contains(lines[0], "features.cli_resume_account_check=false") || !strings.Contains(lines[0], "model=x") {
		t.Fatalf("restart argv: %q", lines)
	}
	if err := backend.EnsureRunning(); err != nil {
		t.Fatal(err)
	}
	if starts2, _ := os.ReadFile(filepath.Join(dir, "starts")); string(starts2) != string(starts) {
		t.Fatal("a running server was started again")
	}
	// The last check runs under the lock right before the stop and gets the
	// socket; its veto stops nothing and runs nothing in between.
	errTurn := errors.New("a turn started")
	var quietSocket string
	var quietSawRunning, betweenRan bool
	vetoed := make(chan error, 1)
	go func() {
		vetoed <- backend.RestartIf(func(socket string) error {
			quietSocket = socket
			_, runErr := os.Stat(filepath.Join(dir, "running"))
			quietSawRunning = runErr == nil
			return errTurn
		}, func() { betweenRan = true })
	}()
	select {
	case err := <-vetoed:
		if !errors.Is(err, errTurn) {
			t.Fatalf("vetoed restart: %v", err)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("RestartIf deadlocked")
	}
	if quietSocket != socket || !quietSawRunning || betweenRan || !backend.Running() {
		t.Fatalf("veto: socket=%q running-at-check=%v between=%v running=%v", quietSocket, quietSawRunning, betweenRan, backend.Running())
	}
	if starts2, _ := os.ReadFile(filepath.Join(dir, "starts")); string(starts2) != string(starts) {
		t.Fatal("a vetoed restart stopped or started the server")
	}
	done := make(chan struct{})
	go func() { cleanup(); close(done) }()
	select {
	case <-done:
	case <-time.After(3 * time.Second):
		t.Fatal("cleanup did not finish")
	}
	if backend.Running() || backend.Attached() {
		t.Fatal("backend still attached after cleanup")
	}
	if _, err := os.Stat(filepath.Join(dir, "running")); !os.IsNotExist(err) {
		t.Fatal("restarted server outlived the session")
	}
}

// A launch without a backend handle (switching not advertised) keeps the
// exact server arguments it always had.
func TestReceiverWithoutBackendKeepsItsArguments(t *testing.T) {
	dir := t.TempDir()
	t.Setenv("HOME", dir)
	t.Setenv("CODEX_HOME", filepath.Join(dir, ".codex"))
	session, err := AcquireAuthSession()
	if err != nil {
		t.Fatal(err)
	}
	defer FinishAuthSession(session)
	lease, err := AcquireActiveChild()
	if err != nil {
		t.Fatal(err)
	}
	defer lease.Release()
	t.Setenv("CXX_AGENT_PORTAL_SOCKET", filepath.Join(dir, "broker.sock"))
	t.Setenv("CXX_TEST_RECEIVER_DIR", dir)
	path := filepath.Join(dir, "native")
	script := "#!/bin/sh\nprintf '%s\\n' \"$*\" > \"$CXX_TEST_RECEIVER_DIR/argv\"\n: > \"$CXX_TEST_RECEIVER_DIR/codex.sock\"\ntrap 'exit 0' TERM\nwhile :; do sleep 0.02; done\n"
	if err := os.WriteFile(path, []byte(script), 0o700); err != nil {
		t.Fatal(err)
	}
	_, cleanup, err := startReceiverServer(context.Background(), path, nil, os.Environ(), session, lease)
	if err != nil {
		t.Fatal(err)
	}
	defer cleanup()
	argv, _ := os.ReadFile(filepath.Join(dir, "argv"))
	if strings.Contains(string(argv), "cli_resume_account_check") {
		t.Fatalf("pin added without switching: %s", argv)
	}
}

// fakeAppServer answers the JSON-RPC calls AppServerIdle makes over a
// WebSocket on a Unix socket, after an unrelated notification.
func fakeAppServer(t *testing.T, statuses map[string]string) string {
	t.Helper()
	socket := filepath.Join(testhome.SocketDir(t), "app.sock")
	listener, err := net.Listen("unix", socket)
	if err != nil {
		t.Fatal(err)
	}
	server := &http.Server{Handler: websocket.Handler(func(ws *websocket.Conn) {
		for {
			var req struct {
				ID     *int            `json:"id"`
				Method string          `json:"method"`
				Params json.RawMessage `json:"params"`
			}
			if websocket.JSON.Receive(ws, &req) != nil {
				return
			}
			if req.ID == nil {
				continue
			}
			_ = websocket.JSON.Send(ws, map[string]any{"method": "thread/status/changed", "params": map[string]any{}})
			var result any = map[string]any{}
			switch req.Method {
			case "thread/loaded/list":
				ids := []string{}
				for id := range statuses {
					ids = append(ids, id)
				}
				result = map[string]any{"data": ids, "nextCursor": nil}
			case "thread/read":
				var p struct {
					ThreadID string `json:"threadId"`
				}
				_ = json.Unmarshal(req.Params, &p)
				status := map[string]any{"type": statuses[p.ThreadID]}
				if statuses[p.ThreadID] == "active" {
					status["activeFlags"] = []string{}
				}
				result = map[string]any{"thread": map[string]any{"id": p.ThreadID, "status": status}}
			}
			_ = websocket.JSON.Send(ws, map[string]any{"id": *req.ID, "result": result})
		}
	})}
	go func() { _ = server.Serve(listener) }()
	t.Cleanup(func() { _ = server.Close() })
	return socket
}

func TestAppServerIdleReadsEveryLoadedThread(t *testing.T) {
	for _, tc := range []struct {
		statuses map[string]string
		want     bool
	}{
		{map[string]string{}, true},
		{map[string]string{"root": "idle", "sub": "notLoaded"}, true},
		{map[string]string{"root": "idle", "sub": "systemError"}, true},
		{map[string]string{"root": "idle", "sub": "active"}, false},
		{map[string]string{"root": "somethingNew"}, false},
	} {
		idle, err := AppServerIdle(context.Background(), fakeAppServer(t, tc.statuses))
		if err != nil || idle != tc.want {
			t.Errorf("%v: idle=%v err=%v, want %v", tc.statuses, idle, err, tc.want)
		}
	}
	if _, loaded, err := AppServerThreads(context.Background(), fakeAppServer(t, map[string]string{"root": "idle", "sub": "notLoaded"})); err != nil || loaded != 2 {
		t.Fatalf("loaded threads = %d (%v), want 2", loaded, err)
	}
	if _, err := AppServerIdle(context.Background(), filepath.Join(t.TempDir(), "missing.sock")); err == nil {
		t.Fatal("a missing server read as idle")
	}
}
