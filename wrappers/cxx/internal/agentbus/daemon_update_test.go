package agentbus

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"os/user"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/config"
)

// fakeDaemonHost replaces every seam that could reach this machine's sudo,
// systemctl, /proc or /etc. PATH points at an empty directory, so a call that
// escaped a seam fails instead of touching a live service.
type fakeDaemonHost struct {
	t        *testing.T
	root     string
	home     string // the daemon account's home
	exe      string // the running wrapper
	running  string // the image the running daemon executes
	pid      int
	mu       sync.Mutex
	calls    []string
	sudoArgs [][]string
	sudoOut  string
	sudoErr  error
	started  time.Time // when the running daemon process started
}

// exitStatus stands in for the *exec.ExitError sudo returns with the
// escalated command's status.
type exitStatus int

func (e exitStatus) Error() string { return fmt.Sprintf("exit status %d", int(e)) }
func (e exitStatus) ExitCode() int { return int(e) }

func newFakeDaemonHost(t *testing.T) *fakeDaemonHost {
	t.Helper()
	root := t.TempDir()
	h := &fakeDaemonHost{t: t, root: root, home: filepath.Join(root, "home"), pid: 4242}
	for _, dir := range []string{filepath.Join(root, "etc"), filepath.Join(root, "lib"), filepath.Join(root, "proc", "4242"), filepath.Join(root, "bin"), filepath.Join(root, "path"), filepath.Join(root, "locks"), h.home} {
		if err := os.MkdirAll(dir, 0o755); err != nil {
			t.Fatal(err)
		}
	}
	t.Setenv("PATH", filepath.Join(root, "path"))
	t.Setenv("HOME", filepath.Join(root, "caller"))
	t.Setenv("CXX_LAYOUT_LOCK_DIR", filepath.Join(root, "locks"))
	// The layout lock also takes its legacy file in os.TempDir(); keep it here.
	t.Setenv("TMPDIR", filepath.Join(root, "locks"))
	t.Setenv("INVOCATION_ID", "")
	h.exe = filepath.Join(root, "bin", "cxx")
	h.writeWrapper("new build")
	h.running = filepath.Join(root, "running-image")
	if err := os.WriteFile(h.running, []byte("old build"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(h.running, filepath.Join(root, "proc", "4242", "exe")); err != nil {
		t.Fatal(err)
	}
	cfgDir := filepath.Join(h.home, ".config", "codex-orchestrator")
	path := filepath.Join(cfgDir, "cdx.json")
	fixture := config.Config{SchemaVersion: 1, Engine: "codex", IssuedAt: "2026-10-11T00:00:00Z",
		Orchestrator:   config.Orchestrator{BaseURL: "https://example.test", APIKey: "test-key", InstallationID: "test"},
		Host:           config.Host{ID: 1, FQDN: "example.test", Secure: true},
		Wrapper:        config.Wrapper{Version: "test", BinaryURL: "https://example.test/cxx", BinarySHA256: strings.Repeat("0", 64)},
		AgentMessaging: config.AgentMessaging{Enabled: true, RelayPollSeconds: 25, QueuedTTLSeconds: 86400},
	}
	body, _ := json.Marshal(fixture)
	if err := os.MkdirAll(cfgDir, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, body, 0o600); err != nil {
		t.Fatal(err)
	}
	cfg, err := config.LoadForEngine(path, nil, true, "codex")
	if err != nil {
		t.Fatal(err)
	}

	saved := []func(){}
	restore := func(f func()) { saved = append(saved, f) }
	oldUnit, oldDir, oldProc := daemonUnitPath, daemonInstallDir, daemonProcRoot
	restore(func() { daemonUnitPath, daemonInstallDir, daemonProcRoot = oldUnit, oldDir, oldProc })
	daemonUnitPath = filepath.Join(root, "etc", "cxx-daemon.service")
	daemonInstallDir = filepath.Join(root, "lib")
	daemonProcRoot = filepath.Join(root, "proc")
	oldEUID, oldLoad, oldLookup, oldSystemctl, oldPID := daemonEUID, daemonLoadConfig, daemonLookupUser, daemonSystemctl, daemonMainPID
	restore(func() {
		daemonEUID, daemonLoadConfig, daemonLookupUser, daemonSystemctl, daemonMainPID = oldEUID, oldLoad, oldLookup, oldSystemctl, oldPID
	})
	daemonEUID = func() int { return 0 }
	daemonLoadConfig = func(context.Context) (map[string]*config.Config, *relayClient, daemonSettings, error) {
		return map[string]*config.Config{"codex": cfg}, nil, daemonSettings{Enabled: true, Username: "svc"}, nil
	}
	daemonLookupUser = func(name string) (*user.User, error) {
		return &user.User{Username: name, HomeDir: h.home}, nil
	}
	daemonSystemctl = func(_, _ io.Writer, args ...string) error {
		h.mu.Lock()
		defer h.mu.Unlock()
		h.calls = append(h.calls, strings.Join(args, " "))
		return nil
	}
	daemonMainPID = func() (int, error) { return h.pid, nil }
	oldExe, oldLook, oldSudo, oldTrusted := daemonExecutable, daemonLookPath, daemonSudo, daemonTrustedExecutable
	restore(func() {
		daemonExecutable, daemonLookPath, daemonSudo, daemonTrustedExecutable = oldExe, oldLook, oldSudo, oldTrusted
	})
	daemonExecutable = func() (string, error) { return h.exe, nil }
	daemonLookPath = func(name string) (string, error) { return "/fake/" + name, nil }
	daemonTrustedExecutable = func(string) error { return nil }
	daemonSudo = func(_ context.Context, args ...string) ([]byte, error) {
		h.mu.Lock()
		defer h.mu.Unlock()
		h.sudoArgs = append(h.sudoArgs, args)
		return []byte(h.sudoOut), h.sudoErr
	}
	oldStarted, oldCount := daemonProcessStarted, daemonStateCount
	restore(func() { daemonProcessStarted, daemonStateCount = oldStarted, oldCount })
	h.started = time.Now().Add(-time.Hour)
	daemonProcessStarted = func(int) (time.Time, error) { return h.started, nil }
	t.Cleanup(func() {
		for i := len(saved) - 1; i >= 0; i-- {
			saved[i]()
		}
	})
	return h
}

func (h *fakeDaemonHost) writeWrapper(body string) {
	h.t.Helper()
	if err := os.WriteFile(h.exe, []byte(body), 0o755); err != nil {
		h.t.Fatal(err)
	}
}

func (h *fakeDaemonHost) installed() string {
	body, _ := os.ReadFile(daemonInstalledBinary())
	return string(body)
}

func (h *fakeDaemonHost) takeCalls() []string {
	h.mu.Lock()
	defer h.mu.Unlock()
	calls := h.calls
	h.calls = nil
	return calls
}

func (h *fakeDaemonHost) stateDir() string { return filepath.Join(h.home, ".cxx", "daemon") }

func (h *fakeDaemonHost) writeState(name, body string) {
	h.t.Helper()
	path := filepath.Join(h.stateDir(), name)
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		h.t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte(body), 0o600); err != nil {
		h.t.Fatal(err)
	}
}

func hasCall(calls []string, want string) bool {
	for _, call := range calls {
		if call == want {
			return true
		}
	}
	return false
}

func sha256Hex(body string) string {
	sum := sha256.Sum256([]byte(body))
	return hex.EncodeToString(sum[:])
}

// A busy daemon from 0.9.251 cannot restart itself: the update is staged and
// the restart waits; the next reconcile restarts it once its journals are idle.
func TestDaemonReconcileStagesButNeverRestartsABusyOldDaemon(t *testing.T) {
	h := newFakeDaemonHost(t)
	h.writeState("op-1.json", `{"operation":{"operation_id":"op-1"}}`)
	h.writeState("deadline.json", `{}`)
	var out bytes.Buffer
	if err := installHostDaemon(daemonModeReconcile, "", &out, io.Discard); err != nil {
		t.Fatal(err)
	}
	calls := h.takeCalls()
	if hasCall(calls, "restart cxx-daemon.service") {
		t.Fatalf("a busy daemon was restarted: %v", calls)
	}
	if !hasCall(calls, "daemon-reload") || h.installed() != "new build" {
		t.Fatalf("update was not staged: calls=%v installed=%q", calls, h.installed())
	}
	if !strings.Contains(out.String(), "update staged") || !strings.Contains(out.String(), "operations running: 1") {
		t.Fatalf("output %q", out.String())
	}
	if readDaemonPendingPID(daemonRestartPendingPath()) != h.pid {
		t.Fatal("no restart-pending record for the next reconcile")
	}
	info, err := os.Stat(daemonDeploymentMarker())
	if err != nil || info.Mode().Perm() != 0o644 {
		t.Fatalf("deployment marker must be world-readable: %v %v", info, err)
	}

	// The operation finishes with a result; nothing changed on disk since.
	h.writeState("op-1.json", `{"operation":{"operation_id":"op-1"},"result":{"status":"completed","reply":"ok"}}`)
	out.Reset()
	if err := installHostDaemon(daemonModeReconcile, "", &out, io.Discard); err != nil {
		t.Fatal(err)
	}
	if calls := h.takeCalls(); !hasCall(calls, "restart cxx-daemon.service") {
		t.Fatalf("idle old daemon was not restarted: %v", calls)
	}
	if !strings.Contains(out.String(), "· restarted") {
		t.Fatalf("output %q", out.String())
	}
	if _, err := os.Stat(daemonRestartPendingPath()); !errors.Is(err, os.ErrNotExist) {
		t.Fatal("restart-pending record survived the restart", err)
	}
}

func TestDaemonInstallWaitsForARunningPeerDelivery(t *testing.T) {
	h := newFakeDaemonHost(t)
	h.writeState("receipts/m-1.json", `{"session_id":"s","message_id":"m-1","ready":false}`)
	h.writeState("receipts/m-2.json", `{"session_id":"s","message_id":"m-2","ready":true}`)
	var out bytes.Buffer
	if err := installHostDaemon(daemonModeInstall, "", &out, io.Discard); err != nil {
		t.Fatal(err)
	}
	if calls := h.takeCalls(); hasCall(calls, "restart cxx-daemon.service") {
		t.Fatalf("an explicit install killed a running peer delivery: %v", calls)
	}
}

func TestDaemonReconcileLeavesASelfRestartingDaemonAlone(t *testing.T) {
	h := newFakeDaemonHost(t)
	h.writeState("self-restart", fmt.Sprintf(`{"pid":%d,"deployment":"older"}`, h.pid))
	var out bytes.Buffer
	if err := installHostDaemon(daemonModeReconcile, "", &out, io.Discard); err != nil {
		t.Fatal(err)
	}
	if calls := h.takeCalls(); hasCall(calls, "restart cxx-daemon.service") {
		t.Fatalf("restarted a daemon that restarts itself when idle: %v", calls)
	}
	if !strings.Contains(out.String(), "restarts itself when idle") {
		t.Fatalf("output %q", out.String())
	}
}

func TestDaemonReconcileStartsAStoppedServiceAndIsQuietWhenCurrent(t *testing.T) {
	h := newFakeDaemonHost(t)
	h.pid = 0
	var out bytes.Buffer
	if err := installHostDaemon(daemonModeReconcile, "", &out, io.Discard); err != nil {
		t.Fatal(err)
	}
	if calls := h.takeCalls(); !hasCall(calls, "start cxx-daemon.service") || hasCall(calls, "restart cxx-daemon.service") {
		t.Fatalf("calls %v", calls)
	}
	// Running from the staged binary with nothing changed: start is a no-op.
	h.pid = 4242
	link := filepath.Join(daemonProcRoot, "4242", "exe")
	if err := os.Remove(link); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(daemonInstalledBinary(), link); err != nil {
		t.Fatal(err)
	}
	out.Reset()
	if err := installHostDaemon(daemonModeReconcile, "", &out, io.Discard); err != nil {
		t.Fatal(err)
	}
	if calls := h.takeCalls(); hasCall(calls, "restart cxx-daemon.service") || !hasCall(calls, "start cxx-daemon.service") {
		t.Fatalf("current daemon: calls %v", calls)
	}
}

func TestDaemonUpdateOnlyRefreshesTheInstalledServiceForItsAccount(t *testing.T) {
	h := newFakeDaemonHost(t)
	digest := sha256Hex("new build")
	err := installHostDaemon(daemonModeUpdate, digest, io.Discard, io.Discard)
	if err == nil || !strings.Contains(err.Error(), "sudo cxx daemon install") {
		t.Fatalf("an escalated update installed a new service: %v", err)
	}
	if err := os.WriteFile(daemonUnitPath, []byte("[Service]\nUser=root\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	err = installHostDaemon(daemonModeUpdate, digest, io.Discard, io.Discard)
	if err == nil || !strings.Contains(err.Error(), "account changed") {
		t.Fatalf("an escalated update changed the service account: %v", err)
	}
	if calls := h.takeCalls(); len(calls) != 0 || h.installed() != "" {
		t.Fatalf("refused update still acted: calls=%v installed=%q", calls, h.installed())
	}
	if err := os.WriteFile(daemonUnitPath, []byte("[Service]\nUser=svc\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := installHostDaemon(daemonModeUpdate, sha256Hex("other build"), io.Discard, io.Discard); err == nil {
		t.Fatal("an update copied bytes the caller did not verify")
	}
	if err := installHostDaemon(daemonModeUpdate, digest, io.Discard, io.Discard); err != nil {
		t.Fatal(err)
	}
	if h.installed() != "new build" {
		t.Fatal("verified update was not staged")
	}
}

// Cron and an interactive launch can reconcile at the same moment; their
// staging and activation must not interleave.
func TestDaemonReconcilesSerialize(t *testing.T) {
	newFakeDaemonHost(t)
	var inside, overlap atomic.Int32
	daemonSystemctl = func(_, _ io.Writer, args ...string) error {
		if args[0] == "daemon-reload" {
			if inside.Add(1) > 1 {
				overlap.Add(1)
			}
			time.Sleep(20 * time.Millisecond)
			return nil
		}
		if args[0] == "enable" {
			inside.Add(-1)
		}
		return nil
	}
	var wg sync.WaitGroup
	errs := make(chan error, 4)
	for i := 0; i < 4; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			errs <- installHostDaemon(daemonModeInstall, "", io.Discard, io.Discard)
		}()
	}
	wg.Wait()
	close(errs)
	for err := range errs {
		if err != nil {
			t.Fatal(err)
		}
	}
	if overlap.Load() != 0 {
		t.Fatal("two daemon reconciles ran concurrently")
	}
}

func TestDaemonStateBusyCountsUnfinishedWork(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "daemon")
	if busy, err := daemonStateBusy(dir, time.Time{}); busy != 0 || err != nil {
		t.Fatal("a daemon that never ran is idle", busy, err)
	}
	files := map[string]string{
		"deadline.json":   `{"expires_at":""}`,
		"done.json":       `{"operation":{"operation_id":"done"},"result":{"status":"completed"}}`,
		"running.json":    `{"operation":{"operation_id":"running"}}`,
		"receipts/a.json": `{"ready":true}`,
		"receipts/b.json": `{"ready":false}`,
		"instance":        "id",
		"self-restart":    `{"pid":1}`,
		"update-restart":  "target",
	}
	for name, body := range files {
		path := filepath.Join(dir, name)
		if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(path, []byte(body), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	if busy, err := daemonStateBusy(dir, time.Time{}); busy != 2 || err != nil {
		t.Fatalf("busy=%d err=%v", busy, err)
	}
}

func TestUnprivilegedReconcileUpdatesThroughSudo(t *testing.T) {
	h := newFakeDaemonHost(t)
	daemonEUID = func() int { return 1000 }
	if err := os.WriteFile(daemonUnitPath, []byte("[Service]\nUser=svc\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(daemonInstalledBinary(), []byte("old build"), 0o755); err != nil {
		t.Fatal(err)
	}
	h.sudoOut = "host daemon: cxx-daemon.service enabled · restarted (connection: cxx daemon status)\n"
	var out bytes.Buffer
	if err := ReconcileHostDaemon(&out, io.Discard); err != nil {
		t.Fatal(err)
	}
	want := []string{h.exe, "daemon", "reconcile", "--update-only", "--sha256", sha256Hex("new build")}
	if len(h.sudoArgs) != 1 || strings.Join(h.sudoArgs[0], " ") != strings.Join(want, " ") {
		t.Fatalf("sudo args %q want %q", h.sudoArgs, want)
	}
	if !strings.Contains(out.String(), "· restarted") {
		t.Fatalf("escalated output not shown: %q", out.String())
	}
	if len(h.takeCalls()) != 0 {
		t.Fatal("the unprivileged side called systemctl")
	}
}

func TestUnprivilegedReconcileShowsASudoRefusalOncePerVersion(t *testing.T) {
	h := newFakeDaemonHost(t)
	daemonEUID = func() int { return 1000 }
	if err := os.WriteFile(daemonUnitPath, []byte("[Service]\nUser=svc\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(daemonInstalledBinary(), []byte("old build"), 0o755); err != nil {
		t.Fatal(err)
	}
	h.sudoOut, h.sudoErr = "sudo: a password is required\n", errors.New("exit status 1")
	err := ReconcileHostDaemon(io.Discard, io.Discard)
	if err == nil || !strings.Contains(err.Error(), "needs a password") || !strings.Contains(err.Error(), "sudo cxx daemon install") {
		t.Fatalf("first notice must say why: %v", err)
	}
	if err := ReconcileHostDaemon(io.Discard, io.Discard); err != nil {
		t.Fatal("the same pending version was reported again:", err)
	}
	if len(h.sudoArgs) != 1 {
		t.Fatal("sudo was retried for a version it refused", h.sudoArgs)
	}
	h.writeWrapper("newer build")
	if err := ReconcileHostDaemon(io.Discard, io.Discard); err == nil {
		t.Fatal("a new pending version was not reported")
	}
	if len(h.sudoArgs) != 2 {
		t.Fatal("a new version did not try sudo", h.sudoArgs)
	}
}

func TestUnprivilegedReconcileRetriesAFailedUpdateLater(t *testing.T) {
	h := newFakeDaemonHost(t)
	daemonEUID = func() int { return 1000 }
	if err := os.WriteFile(daemonUnitPath, []byte("[Service]\nUser=svc\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(daemonInstalledBinary(), []byte("old build"), 0o755); err != nil {
		t.Fatal(err)
	}
	h.sudoOut, h.sudoErr = "cxx daemon: no signed messaging-enabled engine config available\n", errors.New("exit status 1")
	for i := 0; i < 2; i++ {
		err := ReconcileHostDaemon(io.Discard, io.Discard)
		if err == nil || !strings.Contains(err.Error(), "no signed messaging-enabled engine config") {
			t.Fatalf("pass %d: %v", i, err)
		}
	}
	if len(h.sudoArgs) != 1 {
		t.Fatal("a failed update was retried before daemonEscalationRetry", h.sudoArgs)
	}
	old := daemonEscalationRetry
	daemonEscalationRetry = 0
	t.Cleanup(func() { daemonEscalationRetry = old })
	_ = ReconcileHostDaemon(io.Discard, io.Discard)
	if len(h.sudoArgs) != 2 {
		t.Fatal("a failed update was never retried", h.sudoArgs)
	}
}

func TestUnprivilegedReconcileNeverEscalatesAUserWritableWrapper(t *testing.T) {
	if os.Geteuid() == 0 {
		t.Skip("every file is root-owned for root")
	}
	h := newFakeDaemonHost(t)
	daemonEUID = func() int { return 1000 }
	daemonTrustedExecutable = rootOwnedExecutable
	if err := os.WriteFile(daemonUnitPath, []byte("[Service]\nUser=svc\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	err := ReconcileHostDaemon(io.Discard, io.Discard)
	if err == nil || !strings.Contains(err.Error(), "not a root-owned install") {
		t.Fatalf("err %v", err)
	}
	if len(h.sudoArgs) != 0 {
		t.Fatal("a user-writable wrapper was run through sudo")
	}
}

func TestUnprivilegedReconcileFinishesAPendingRestart(t *testing.T) {
	h := newFakeDaemonHost(t)
	daemonEUID = func() int { return 1000 }
	if err := os.WriteFile(daemonUnitPath, []byte("[Service]\nUser=svc\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(daemonInstalledBinary(), []byte("new build"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := ReconcileHostDaemon(io.Discard, io.Discard); err != nil || len(h.sudoArgs) != 0 {
		t.Fatalf("a current daemon escalated: %v %v", err, h.sudoArgs)
	}
	if err := os.WriteFile(daemonRestartPendingPath(), []byte("4242\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := ReconcileHostDaemon(io.Discard, io.Discard); err != nil || len(h.sudoArgs) != 1 {
		t.Fatalf("a pending restart was not retried: %v %v", err, h.sudoArgs)
	}
}

func TestDaemonReconcileCommandRejectsAPartialUpdate(t *testing.T) {
	for _, args := range [][]string{{"--update-only"}, {"--sha256", sha256Hex("x")}, {"--update-only", "--sha256", "short"}, {"--force"}} {
		if code := runDaemonReconcileCommand(args, io.Discard, io.Discard); code != 2 {
			t.Fatalf("%v: exit %d", args, code)
		}
	}
}

// selfUpdateFixture models /proc/self/exe with a hard link: like the kernel's
// link it keeps naming the running inode after the path is replaced.
func selfUpdateFixture(t *testing.T) (state string) {
	t.Helper()
	h := newFakeDaemonHost(t)
	if err := os.WriteFile(daemonInstalledBinary(), []byte("running build"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(daemonProcRoot, "self"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.Link(daemonInstalledBinary(), filepath.Join(daemonProcRoot, "self", "exe")); err != nil {
		t.Fatal(err)
	}
	if err := writePublicFile(daemonDeploymentMarker(), []byte("deployment-1\n")); err != nil {
		t.Fatal(err)
	}
	return h.stateDir()
}

func TestDaemonRestartsItselfOnceWhenIdle(t *testing.T) {
	state := selfUpdateFixture(t)
	t.Setenv("INVOCATION_ID", "unit-test")
	var log bytes.Buffer
	u := newDaemonSelfUpdate(state, &log)
	if record, ok := readDaemonSelfRestart(state); !ok || record.PID != os.Getpid() || record.Deployment != "deployment-1" {
		t.Fatalf("self-restart record %+v %v", record, ok)
	}
	if _, due := u.due(); due {
		t.Fatal("a current daemon wanted to restart")
	}
	// Staging replaces the binary first; the daemon must wait for the marker,
	// which follows daemon-reload, or it could restart twice.
	if err := replaceServiceBinary(daemonInstalledBinary(), []byte("staged build")); err != nil {
		t.Fatal(err)
	}
	if _, due := u.due(); due {
		t.Fatal("restarted before the staged unit was reloaded")
	}
	if err := writePublicFile(daemonDeploymentMarker(), []byte("deployment-2\n")); err != nil {
		t.Fatal(err)
	}
	var mu sync.Mutex
	active := map[string]context.CancelFunc{"session": func() {}}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	if drainForUpdate(u, &mu, active, cancel) || ctx.Err() != nil {
		t.Fatal("a busy daemon restarted")
	}
	delete(active, "session")
	if !drainForUpdate(u, &mu, active, cancel) {
		t.Fatal("an idle daemon kept running a replaced binary")
	}
	// A peer delivery that registers after the drain decision never starts.
	late, stop := context.WithCancel(ctx)
	defer stop()
	if late.Err() == nil {
		t.Fatal("a delivery after the drain decision got a live context")
	}
	if guard, ok := u.readGuard(); !ok || guard.Target != "deployment-2" || guard.Attempts != 1 {
		t.Fatalf("exit not recorded: %+v", guard)
	}
	_ = log
}

func TestDaemonRestartsItselfForAStagedUnit(t *testing.T) {
	state := selfUpdateFixture(t)
	t.Setenv("INVOCATION_ID", "unit-test")
	u := newDaemonSelfUpdate(state, io.Discard)
	if err := writePublicFile(daemonDeploymentMarker(), []byte("deployment-2\n")); err != nil {
		t.Fatal(err)
	}
	if _, due := u.due(); !due {
		t.Fatal("a staged unit was ignored")
	}
}

func TestManualDaemonRunNeverRestartsItself(t *testing.T) {
	state := selfUpdateFixture(t)
	u := newDaemonSelfUpdate(state, io.Discard) // no INVOCATION_ID: not under systemd
	if err := writePublicFile(daemonDeploymentMarker(), []byte("deployment-2\n")); err != nil {
		t.Fatal(err)
	}
	if _, due := u.due(); due {
		t.Fatal("a manual daemon run would exit")
	}
	if _, ok := readDaemonSelfRestart(state); ok {
		t.Fatal("a manual run claimed to restart itself")
	}
}

// The unit is part of the upgrade contract: a daemon exits non-zero to be
// restarted, which needs Restart=on-failure exactly as 0.9.251 wrote it.
func TestHostDaemonUnitUnchangedSince0_9_251(t *testing.T) {
	want := "[Unit]\nDescription=Codex Orchestrator optional host daemon\nAfter=network-online.target\nWants=network-online.target\n[Service]\nType=simple\nUser=svc\nWorkingDirectory=~\nEnvironment=\"HOME=/home/svc\"\nEnvironment=\"CDX_CONFIG_PATH=/home/svc/c.json\"\nExecStart=\"/usr/local/lib/cxx-daemon/cxx\" daemon run\nRestart=on-failure\nRestartSec=5\nUMask=0077\nKillMode=control-group\nTimeoutStopSec=45\n[Install]\nWantedBy=multi-user.target\n"
	got := hostDaemonUnit("svc", "/home/svc", "Environment=\"CDX_CONFIG_PATH=/home/svc/c.json\"\n", "/usr/local/lib/cxx-daemon/cxx")
	if got != want {
		t.Fatalf("unit changed:\n%s", got)
	}
}

func TestAFailedRestartLeavesTheUpdatePending(t *testing.T) {
	h := newFakeDaemonHost(t)
	daemonSystemctl = func(_, _ io.Writer, args ...string) error {
		if args[0] == "restart" {
			return errors.New("systemctl restart: exit status 1")
		}
		return nil
	}
	if err := installHostDaemon(daemonModeReconcile, "", io.Discard, io.Discard); err == nil {
		t.Fatal("a failed restart was reported as success")
	}
	// The binary is staged now, so only the pending record says the old
	// daemon still runs. The next unprivileged pass must ask again.
	daemonEUID = func() int { return 1000 }
	if err := ReconcileHostDaemon(io.Discard, io.Discard); err != nil {
		t.Fatal(err)
	}
	if len(h.sudoArgs) != 1 {
		t.Fatal("a half-finished update went quiet", h.sudoArgs)
	}
}

func TestUnprivilegedReconcileTreatsAnyOwnSudoRefusalAsBlocked(t *testing.T) {
	h := newFakeDaemonHost(t)
	daemonEUID = func() int { return 1000 }
	if err := os.WriteFile(daemonUnitPath, []byte("[Service]\nUser=svc\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	h.sudoOut, h.sudoErr = "sudo: Ein Passwort ist notwendig\n", errors.New("exit status 1")
	if err := ReconcileHostDaemon(io.Discard, io.Discard); err == nil || !strings.Contains(err.Error(), "sudo refused") {
		t.Fatalf("err %v", err)
	}
	if err := ReconcileHostDaemon(io.Discard, io.Discard); err != nil || len(h.sudoArgs) != 1 {
		t.Fatalf("a localized refusal was retried or shown again: %v %v", err, h.sudoArgs)
	}
}

func TestDaemonStateBusyNeverFollowsALink(t *testing.T) {
	dir := t.TempDir()
	target := filepath.Join(t.TempDir(), "elsewhere.json")
	if err := os.WriteFile(target, []byte(`{"operation":{},"result":{"status":"completed"}}`), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(target, filepath.Join(dir, "op.json")); err != nil {
		t.Skip("symlinks unavailable:", err)
	}
	if busy, err := daemonStateBusy(dir, time.Time{}); busy != 1 || err != nil {
		t.Fatalf("a linked journal was read as finished: busy=%d err=%v", busy, err)
	}
}

// The argv the unprivileged side hands to sudo is a working root command.
func TestEscalatedArgvRunsTheUpdate(t *testing.T) {
	if runtime.GOOS != "linux" {
		t.Skip("Linux service")
	}
	h := newFakeDaemonHost(t)
	daemonEUID = func() int { return 1000 }
	if err := os.WriteFile(daemonUnitPath, []byte("[Service]\nUser=svc\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := ReconcileHostDaemon(io.Discard, io.Discard); err != nil {
		t.Fatal(err)
	}
	if len(h.sudoArgs) != 1 || h.sudoArgs[0][0] != h.exe || h.sudoArgs[0][1] != "daemon" {
		t.Fatalf("sudo argv %q", h.sudoArgs)
	}
	daemonEUID = func() int { return 0 }
	var stderr bytes.Buffer
	if code := RunDaemonCommand(h.sudoArgs[0][2:], io.Discard, &stderr, "test"); code != 0 {
		t.Fatalf("exit %d: %s", code, stderr.String())
	}
	if h.installed() != "new build" {
		t.Fatal("the escalated command staged nothing")
	}
}

// runHostDaemon wires the drain into its loop: a staged update ends an idle
// daemon with errDaemonUpdateRestart, which RunDaemonCommand turns into exit 1.
func TestIdleDaemonExitsForAStagedUpdate(t *testing.T) {
	state := selfUpdateFixture(t)
	t.Setenv("HOME", filepath.Dir(filepath.Dir(state)))
	t.Setenv("INVOCATION_ID", "unit-test")
	old := workerLoadConfigs
	t.Cleanup(func() { workerLoadConfigs = old })
	workerLoadConfigs = func() (map[string]*config.Config, *config.Config, error) {
		return nil, nil, errors.New("server unreachable")
	}
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	done := make(chan error, 1)
	go func() { done <- runHostDaemon(ctx, "test", io.Discard, io.Discard) }()
	time.Sleep(200 * time.Millisecond)
	if err := writePublicFile(daemonDeploymentMarker(), []byte("deployment-2\n")); err != nil {
		t.Fatal(err)
	}
	select {
	case err := <-done:
		if !errors.Is(err, errDaemonUpdateRestart) {
			t.Fatalf("err %v", err)
		}
	case <-ctx.Done():
		t.Fatal("an idle daemon kept running after an update was staged")
	}
}

func installedUnitFor(t *testing.T, user string) {
	t.Helper()
	if err := os.WriteFile(daemonUnitPath, []byte("[Service]\nUser="+user+"\n"), 0o600); err != nil {
		t.Fatal(err)
	}
}

// A busy 0.9.251 daemon must not make every launch pay for sudo, a root
// config fetch and daemon-reload: the root side reports the deferral and the
// user side waits daemonDeferredRetry before it asks again.
func TestEscalatedUpdateReportsADeferredRestart(t *testing.T) {
	if runtime.GOOS != "linux" {
		t.Skip("Linux service")
	}
	h := newFakeDaemonHost(t)
	installedUnitFor(t, "svc")
	h.writeState("op.json", `{"operation":{"operation_id":"op"}}`)
	var out bytes.Buffer
	code := RunDaemonCommand([]string{"reconcile", "--update-only", "--sha256", sha256Hex("new build")}, &out, io.Discard, "test")
	if code != daemonDeferredExit || !strings.Contains(out.String(), "update staged") {
		t.Fatalf("exit %d output %q", code, out.String())
	}
}

func TestADeferredEscalationIsThrottled(t *testing.T) {
	h := newFakeDaemonHost(t)
	daemonEUID = func() int { return 1000 }
	installedUnitFor(t, "svc")
	if err := os.WriteFile(daemonInstalledBinary(), []byte("old build"), 0o755); err != nil {
		t.Fatal(err)
	}
	h.sudoOut = "host daemon: cxx-daemon.service enabled · update staged; restart waits until the daemon is idle (operations running: 1)\n"
	h.sudoErr = exitStatus(daemonDeferredExit)
	var out bytes.Buffer
	if err := ReconcileHostDaemon(&out, io.Discard); err != nil {
		t.Fatal("a deferred restart is not a failure:", err)
	}
	if !strings.Contains(out.String(), "update staged") {
		t.Fatalf("output %q", out.String())
	}
	// The root side staged the binary and left restart-pending behind.
	if err := os.WriteFile(daemonInstalledBinary(), []byte("new build"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := writePublicFile(daemonRestartPendingPath(), []byte("4242\n")); err != nil {
		t.Fatal(err)
	}
	for i := 0; i < 3; i++ {
		if err := ReconcileHostDaemon(io.Discard, io.Discard); err != nil {
			t.Fatal(err)
		}
	}
	if len(h.sudoArgs) != 1 {
		t.Fatalf("every launch escalated while the daemon was busy: %d", len(h.sudoArgs))
	}
	old := daemonDeferredRetry
	daemonDeferredRetry = 0
	t.Cleanup(func() { daemonDeferredRetry = old })
	if err := ReconcileHostDaemon(io.Discard, io.Discard); err != nil {
		t.Fatal(err)
	}
	if len(h.sudoArgs) != 2 {
		t.Fatal("a deferred restart was never asked for again", len(h.sudoArgs))
	}
}

// A journal without a result written before the running daemon started was
// left by an earlier process: nothing runs it, and 0.9.251 resolves it only
// once it reaches the server. It must not hold the restart for ever.
func TestAnEarlierProcessJournalDoesNotBlockTheRestart(t *testing.T) {
	h := newFakeDaemonHost(t)
	h.writeState("op.json", `{"operation":{"operation_id":"op"}}`)
	old := h.started.Add(-time.Hour)
	if err := os.Chtimes(filepath.Join(h.stateDir(), "op.json"), old, old); err != nil {
		t.Fatal(err)
	}
	if err := installHostDaemon(daemonModeReconcile, "", io.Discard, io.Discard); err != nil {
		t.Fatal(err)
	}
	if calls := h.takeCalls(); !hasCall(calls, "restart cxx-daemon.service") {
		t.Fatalf("a stale journal blocked the restart: %v", calls)
	}
	// Without a known start time every unfinished journal still counts.
	daemonProcessStarted = func(int) (time.Time, error) { return time.Time{}, errors.New("no /proc") }
	if err := os.WriteFile(daemonInstalledBinary(), []byte("other"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := installHostDaemon(daemonModeReconcile, "", io.Discard, io.Discard); err != nil {
		t.Fatal(err)
	}
	if calls := h.takeCalls(); hasCall(calls, "restart cxx-daemon.service") {
		t.Fatalf("restarted without knowing the journal was stale: %v", calls)
	}
}

func TestEscalatedUpdateNeverStartsOrEnablesTheService(t *testing.T) {
	h := newFakeDaemonHost(t)
	installedUnitFor(t, "svc")
	h.pid = 0 // stopped by the operator
	var out bytes.Buffer
	if err := installHostDaemon(daemonModeUpdate, sha256Hex("new build"), &out, io.Discard); err != nil {
		t.Fatal(err)
	}
	calls := h.takeCalls()
	for _, call := range calls {
		if strings.HasPrefix(call, "start") || strings.HasPrefix(call, "enable") || strings.HasPrefix(call, "restart") {
			t.Fatalf("an update acted on a stopped service: %v", calls)
		}
	}
	if h.installed() != "new build" || !hasCall(calls, "daemon-reload") {
		t.Fatalf("not staged: %v", calls)
	}
	if _, err := os.Stat(daemonRestartPendingPath()); !errors.Is(err, os.ErrNotExist) {
		t.Fatal("a stopped service left a pending restart that makes every launch escalate")
	}
	if !strings.Contains(out.String(), "stopped") {
		t.Fatalf("output %q", out.String())
	}
	// Running and current: an update starts nothing either.
	h.pid = 4242
	link := filepath.Join(daemonProcRoot, "4242", "exe")
	_ = os.Remove(link)
	if err := os.Symlink(daemonInstalledBinary(), link); err != nil {
		t.Fatal(err)
	}
	if err := installHostDaemon(daemonModeUpdate, sha256Hex("new build"), io.Discard, io.Discard); err != nil {
		t.Fatal(err)
	}
	for _, call := range h.takeCalls() {
		if strings.HasPrefix(call, "start") || strings.HasPrefix(call, "enable") {
			t.Fatalf("an update started or enabled the service: %s", call)
		}
	}
}

// The old daemon's state is read twice, once to decide and again right
// before the restart, so work accepted while the update was being staged and
// checked survives. The process itself is never paused.
func TestAnOldDaemonIsCheckedAgainRightBeforeTheRestart(t *testing.T) {
	h := newFakeDaemonHost(t)
	reads := 0
	daemonStateCount = func(dir string, since time.Time) (int, error) {
		reads++
		if reads == 1 {
			// Idle at the first read; an operation is accepted right after.
			busy, err := daemonStateBusy(dir, since)
			h.writeState("late.json", `{"operation":{"operation_id":"late"}}`)
			return busy, err
		}
		return daemonStateBusy(dir, since)
	}
	if err := installHostDaemon(daemonModeReconcile, "", io.Discard, io.Discard); err != nil {
		t.Fatal(err)
	}
	if calls := h.takeCalls(); hasCall(calls, "restart cxx-daemon.service") || reads != 2 {
		t.Fatalf("work accepted after the first idle read was killed: reads=%d calls=%v", reads, calls)
	}
	if readDaemonPendingPID(daemonRestartPendingPath()) != h.pid {
		t.Fatal("a deferred restart left no pending record")
	}
	_ = os.Remove(filepath.Join(h.stateDir(), "late.json"))
	reads = 1 // later reads see no new work
	if err := installHostDaemon(daemonModeReconcile, "", io.Discard, io.Discard); err != nil {
		t.Fatal(err)
	}
	if calls := h.takeCalls(); !hasCall(calls, "restart cxx-daemon.service") || reads != 3 {
		t.Fatalf("idle on both reads was not restarted: reads=%d calls=%v", reads, calls)
	}
}

func TestProcessStartFromProc(t *testing.T) {
	// comm may contain spaces and parentheses; starttime is field 22.
	stat := []byte("4242 (cxx (x) y) S 1 4242 4242 0 -1 4194560 1 0 0 0 0 0 0 0 20 0 16 0 123456 0 0")
	got, err := parseProcessStart(stat, []byte("cpu 1 2 3\nbtime 1765600000\nprocesses 9\n"))
	if err != nil {
		t.Fatal(err)
	}
	if want := time.Unix(1765600000, 0).Add(1234560 * time.Millisecond); !got.Equal(want) {
		t.Fatalf("got %v want %v", got, want)
	}
	if _, err := parseProcessStart([]byte("garbage"), []byte("btime 1")); err == nil {
		t.Fatal("garbage parsed")
	}
}

// The guard against a restart loop belongs to one staged marker and to the
// image the process started with, so restaging A, B, A, B still restarts.
func TestSelfRestartGuardIsPerStagedMarker(t *testing.T) {
	state := selfUpdateFixture(t) // marker deployment-1
	t.Setenv("INVOCATION_ID", "unit-test")
	var mu sync.Mutex
	drain := func(u *daemonSelfUpdate) bool {
		_, cancel := context.WithCancel(context.Background())
		defer cancel()
		return drainForUpdate(u, &mu, map[string]context.CancelFunc{}, cancel)
	}
	stage := func(marker string) {
		if err := writePublicFile(daemonDeploymentMarker(), []byte(marker+"\n")); err != nil {
			t.Fatal(err)
		}
	}
	// A -> B: the process exits; the restarted one starts at B.
	u := newDaemonSelfUpdate(state, io.Discard)
	stage("deployment-2")
	if !drain(u) {
		t.Fatal("A->B did not restart")
	}
	u = newDaemonSelfUpdate(state, io.Discard) // started at B
	// B -> A -> B: each staged marker restarts once more.
	stage("deployment-1")
	if !drain(u) {
		t.Fatal("B->A did not restart")
	}
	u = newDaemonSelfUpdate(state, io.Discard) // started at A
	stage("deployment-2")
	if !drain(u) {
		t.Fatal("A->B a second time was refused")
	}
	// The marker went back to A before the restarted process read it, then
	// B is staged again: one such flip is not a loop and still restarts.
	u = newDaemonSelfUpdate(state, io.Discard) // started at B
	stage("deployment-1")
	if !drain(u) {
		t.Fatal("B->A did not restart")
	}
	stage("deployment-2")
	if !drain(newDaemonSelfUpdate(state, io.Discard)) { // started at B: nothing to do
		t.Log("current at B")
	}
	stage("deployment-1")
	u = newDaemonSelfUpdate(state, io.Discard) // started at A
	stage("deployment-2")
	if !drain(u) {
		t.Fatal("A->B was refused after the marker flipped back once")
	}
	stage("deployment-1")
	u = newDaemonSelfUpdate(state, io.Discard) // came back at A again
	stage("deployment-2")
	if !drain(u) {
		t.Fatal("restaging B after a flip back to A was refused")
	}
	// A restart that keeps coming back at A is a loop: it stops.
	var log bytes.Buffer
	for i := 0; i < 5; i++ {
		stage("deployment-1")
		u = newDaemonSelfUpdate(state, &log) // came back at A
		stage("deployment-2")
		if !drain(u) {
			break
		}
	}
	if !strings.Contains(log.String(), "did not reach the staged update") {
		t.Fatal("a restart loop was not bounded")
	}
}

func TestWritePublicFileIfChangedKeepsUnitReadableAndRepairsOldMode(t *testing.T) {
	path := filepath.Join(t.TempDir(), "cxx-daemon.service")
	changed, err := writePublicFileIfChanged(path, []byte("unit"))
	if err != nil || !changed {
		t.Fatalf("new file: %v %v", changed, err)
	}
	if info, _ := os.Stat(path); info.Mode().Perm() != 0o644 {
		t.Fatalf("mode %v", info.Mode().Perm())
	}
	if err := os.Chmod(path, 0o600); err != nil {
		t.Fatal(err)
	}
	changed, err = writePublicFileIfChanged(path, []byte("unit"))
	if err != nil || changed {
		t.Fatalf("unchanged file: %v %v", changed, err)
	}
	if info, _ := os.Stat(path); info.Mode().Perm() != 0o644 {
		t.Fatalf("old 0600 unit not repaired: %v", info.Mode().Perm())
	}
}
