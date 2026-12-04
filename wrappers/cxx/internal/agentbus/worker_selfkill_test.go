package agentbus

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"runtime"
	"strings"
	"sync"
	"testing"

	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/config"
)

// Feedback 4ecdca3a: a native child of the worker ran maintenance, whose
// `agent service install` restarted cxx-agent.service from inside it. systemd
// killed the whole cgroup, the installer included, before the deployment
// marker was written, so every later delivery repeated the kill.
func TestSystemdInstallInsideWorkerNeverRestartsItsOwnUnit(t *testing.T) {
	if runtime.GOOS != "linux" {
		t.Skip("systemd action is Linux-specific")
	}
	root := t.TempDir()
	t.Setenv("HOME", root)
	t.Setenv("XDG_CONFIG_HOME", filepath.Join(root, "xdg"))
	t.Setenv("CDX_CONFIG_PATH", filepath.Join(root, "custom", "cdx.json"))
	calls := stubServiceProcess(t, nil)
	stubLinger(t, "relayuser", true)
	stubInsideAgentService(t, true)
	marker, err := serviceDeploymentMarkerPath()
	if err != nil {
		t.Fatal(err)
	}
	wantDeferred := [][]string{
		{"loginctl", "enable-linger", "relayuser"},
		{"systemctl", "--user", "daemon-reload"},
		{"systemctl", "--user", "enable", "cxx-agent.service"},
		{"systemctl", "--user", "start", "cxx-agent.service"},
	}

	// Stale marker (new binary or unit): inside the unit the restart is deferred
	// and no marker is written.
	if err := runSystemdAction("install", io.Discard, io.Discard); err != nil {
		t.Fatalf("install inside worker: %v", err)
	}
	if !reflect.DeepEqual(*calls, wantDeferred) {
		t.Fatalf("install inside worker calls = %v, want %v", *calls, wantDeferred)
	}
	if _, err := os.Stat(marker); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("install inside worker recorded the deployment marker: %v", err)
	}

	// The next install outside the unit completes the deferred restart.
	stubInsideAgentService(t, false)
	*calls = nil
	if err := runSystemdAction("install", io.Discard, io.Discard); err != nil {
		t.Fatalf("install outside worker: %v", err)
	}
	if last := (*calls)[len(*calls)-1]; !reflect.DeepEqual(last, []string{"systemctl", "--user", "restart", "cxx-agent.service"}) {
		t.Fatalf("outside install did not complete the deferred restart: %v", *calls)
	}
	if _, err := os.Stat(marker); err != nil {
		t.Fatalf("outside install did not record the deployment: %v", err)
	}

	// A unit file altered out of band on a recorded deployment is rewritten
	// from inside the worker. That rewrite must not be forgotten: the marker is
	// invalidated so the next outside install still restarts.
	unitPath, err := servicePath()
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(unitPath, []byte("[Unit]\nDescription=edited\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	stubInsideAgentService(t, true)
	*calls = nil
	if err := runSystemdAction("install", io.Discard, io.Discard); err != nil {
		t.Fatalf("changed unit inside worker: %v", err)
	}
	if !reflect.DeepEqual(*calls, wantDeferred) {
		t.Fatalf("changed unit inside worker calls = %v, want %v", *calls, wantDeferred)
	}
	if _, err := os.Stat(marker); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("unit rewritten inside worker kept the recorded deployment: %v", err)
	}
	stubInsideAgentService(t, false)
	*calls = nil
	if err := runSystemdAction("install", io.Discard, io.Discard); err != nil {
		t.Fatalf("install outside worker after unit change: %v", err)
	}
	if last := (*calls)[len(*calls)-1]; !reflect.DeepEqual(last, []string{"systemctl", "--user", "restart", "cxx-agent.service"}) {
		t.Fatalf("unit change written inside the worker was never restarted: %v", *calls)
	}
}

func TestCgroupInsideAgentService(t *testing.T) {
	for _, tc := range []struct {
		name, cgroup string
		want         bool
	}{
		{"v2 worker", "0::/user.slice/user-1000.slice/user@1000.service/app.slice/cxx-agent.service\n", true},
		{"v1 worker", "12:pids:/user.slice/user-1000.slice/user@1000.service\n1:name=systemd:/user.slice/user-1000.slice/user@1000.service/cxx-agent.service\n0::/user.slice/user-1000.slice/user@1000.service/cxx-agent.service\n", true},
		{"interactive scope", "0::/user.slice/user-1000.slice/session-4.scope\n", false},
		{"cron", "0::/system.slice/crond.service\n", false},
		{"lookalike unit", "0::/user.slice/user-1000.slice/user@1000.service/app.slice/notcxx-agent.service\n", false},
		{"lookalike prefix", "0::/user.slice/user-1000.slice/user@1000.service/app.slice/cxx-agent.service-extra.scope\n", false},
		{"empty", "", false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if got := cgroupInsideAgentService(tc.cgroup); got != tc.want {
				t.Fatalf("cgroupInsideAgentService(%q) = %v, want %v", tc.cgroup, got, tc.want)
			}
		})
	}
}

// Headless relay children must not start host upkeep: that upkeep runs inside
// the worker's own service and is what restarted it.
func TestWorkerNativeChildDisablesBackgroundMaintenance(t *testing.T) {
	old := startNativeCommand
	t.Cleanup(func() { startNativeCommand = old })
	for _, engine := range []string{config.EngineCodex, config.EngineClaude, config.EngineGrok, config.EngineKimi} {
		t.Run(engine, func(t *testing.T) {
			t.Setenv("HOME", t.TempDir())
			t.Setenv("CXX_BACKGROUND_MAINTENANCE", "1")
			var env []string
			startNativeCommand = func(cmd *exec.Cmd) error {
				env = append([]string(nil), cmd.Env...)
				return errors.New("fixture: not started")
			}
			client := &relayClient{id: "relay", token: "fixture", baseURL: "https://relay.invalid"}
			client.http = &http.Client{Transport: roundTripFunc(func(*http.Request) (*http.Response, error) {
				return &http.Response{StatusCode: http.StatusOK, Header: make(http.Header), Body: io.NopCloser(strings.NewReader(`{}`))}, nil
			})}
			delivery := &relayDelivery{MessageID: "m", ClaimID: "c", Kind: "request", Content: "hello", Target: map[string]any{"engine": engine, "cwd": t.TempDir(), "address": "agent:target"}}
			client.runNative(context.Background(), &config.Config{Engine: engine}, delivery, "", true)
			if env == nil {
				t.Fatal("native command was not prepared")
			}
			var values []string
			for _, entry := range env {
				if value, ok := strings.CutPrefix(entry, "CXX_BACKGROUND_MAINTENANCE="); ok {
					values = append(values, value)
				}
			}
			// exec uses the last duplicate; require it to be the opt-out.
			if len(values) == 0 || values[len(values)-1] != "0" {
				t.Fatalf("native child maintenance env = %q, want last value 0", values)
			}
		})
	}
}

// SIGTERM cancels the worker context while a native child runs. The terminal
// ack must still reach the server, or the message stays accepted under a dead
// relay and its successor waits five minutes on agent_messaging_relay_uncertain.
func TestTerminalAckSurvivesWorkerShutdown(t *testing.T) {
	oldAdapter := runNativeAdapter
	t.Cleanup(func() { runNativeAdapter = oldAdapter })
	var mu sync.Mutex
	var requests []recordedRequest
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
		var body map[string]any
		_ = json.NewDecoder(req.Body).Decode(&body)
		mu.Lock()
		requests = append(requests, recordedRequest{path: req.URL.Path, body: body})
		mu.Unlock()
		w.Header().Set("Content-Type", "application/json")
		_, _ = io.WriteString(w, `{"message":{"status":"accepted"}}`)
	}))
	t.Cleanup(server.Close)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	runNativeAdapter = func(c *relayClient, ctx context.Context, _ *config.Config, d *relayDelivery, _ string, _ bool) nativeResult {
		if err := c.ack(ctx, d, "accepted", "", nil); err != nil {
			return nativeResult{Err: err}
		}
		cancel() // systemd stops the unit while the native child runs
		return nativeResult{Started: true, Err: errors.New("native codex exited unsuccessfully")}
	}
	client := &relayClient{id: "relay", token: "fixture", baseURL: server.URL, http: server.Client()}
	delivery := &relayDelivery{MessageID: "delivery", ClaimID: "claim", Kind: "request", Content: "hello", Target: map[string]any{"engine": config.EngineCodex, "address": "agent:target"}}
	t.Setenv("HOME", t.TempDir())
	_ = client.processDelivery(ctx, map[string]*config.Config{config.EngineCodex: {Engine: config.EngineCodex}}, delivery)
	mu.Lock()
	defer mu.Unlock()
	if got := strings.Join(ackOutcomes(requests), ","); got != "accepted,ambiguous" {
		t.Fatalf("ack lifecycle after shutdown = %q, want accepted,ambiguous", got)
	}
}

func stubInsideAgentService(t *testing.T, inside bool) {
	t.Helper()
	old := runningInsideAgentService
	t.Cleanup(func() { runningInsideAgentService = old })
	runningInsideAgentService = func() bool { return inside }
}
