package accountpool

import (
	"context"
	"encoding/json"
	"errors"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/communicator"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/config"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/testhome"
	"github.com/google/uuid"
	"golang.org/x/net/websocket"
)

type fakeClient struct {
	requests []string
	bodies   []map[string]any
	account  int64
}

type blockedReleaseClient struct {
	fakeClient
	started chan struct{}
	ack     chan struct{}
}

func (f *blockedReleaseClient) JSON(ctx context.Context, method, path string, in, out any, retries int) error {
	if path == "/auth/sessions/release" {
		close(f.started)
		select {
		case <-f.ack:
		case <-ctx.Done():
			return ctx.Err()
		}
	}
	return f.fakeClient.JSON(ctx, method, path, in, out, retries)
}

func TestLeaseReleaseUsesDurableHandoffAndSynchronousFallback(t *testing.T) {
	for _, engine := range []string{"codex", "claude", "grok", "kimi"} {
		for _, mode := range []string{"durable", "journal_unwritable", "unmanaged"} {
			t.Run(engine+"/"+mode, func(t *testing.T) {
				home := t.TempDir()
				t.Setenv("HOME", home)
				runtime := testhome.SocketDir(t)
				t.Setenv("XDG_RUNTIME_DIR", runtime)
				t.Setenv("CXX_COMMUNICATOR_SYNC", "")
				base := "https://lease-" + strconv.FormatInt(time.Now().UnixNano(), 10) + ".fixture.invalid"
				wake := make(chan struct{}, 1)
				if mode != "unmanaged" {
					cfg := config.Config{SchemaVersion: 1, Engine: engine, IssuedAt: "2026-11-04T00:00:00Z", Orchestrator: config.Orchestrator{BaseURL: base, APIKey: "fixture-host-key", InstallationID: "fixture", CommunicatorProtocol: 1}, Host: config.Host{ID: 1, FQDN: "fixture.invalid", Secure: true}, Wrapper: config.Wrapper{Version: "0.9.159", Track: "stable", BinaryURL: base + "/download", BinarySHA256: strings.Repeat("0", 64)}}
					path := filepath.Join(home, "config.json")
					raw, _ := json.Marshal(cfg)
					if err := os.WriteFile(path, raw, 0600); err != nil {
						t.Fatal(err)
					}
					loaded, err := config.LoadForEngine(path, nil, true, engine)
					if err != nil {
						t.Fatal(err)
					}
					communicator.WithSyncConfig(context.Background(), loaded)
					dirs, _ := filepath.Glob(filepath.Join(runtime, "cxx-comm-*"))
					if len(dirs) != 1 {
						t.Fatalf("private owner directories: %v", dirs)
					}
					listener, err := net.Listen("unix", filepath.Join(dirs[0], "control.sock"))
					if err != nil {
						t.Fatal(err)
					}
					owner := &http.Server{Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
						if r.URL.Path == "/_comm/provider-release" {
							wake <- struct{}{}
							w.WriteHeader(http.StatusAccepted)
							return // Local wake acknowledgement does not wait for remote release.
						}
						if r.URL.Path == "/_comm/state" {
							websocket.Handler(serveProviderState).ServeHTTP(w, r)
							return
						}
						_, _ = w.Write([]byte(`{"protocol":1}`))
					})}
					go owner.Serve(listener)
					defer owner.Close()
					if mode == "journal_unwritable" {
						if err := os.WriteFile(filepath.Join(home, ".cxx"), []byte("not a directory"), 0600); err != nil {
							t.Fatal(err)
						}
					}
				}
				pool := Load(engine, filepath.Join(home, "auth.json"), base)
				pool.Capable = true
				client := &blockedReleaseClient{started: make(chan struct{}), ack: make(chan struct{})}
				stop, lease, err := pool.Start(context.Background(), client, false, func(json.RawMessage, string, bool) (bool, error) { return true, nil })
				if err != nil {
					t.Fatal(err)
				}
				done := make(chan struct{})
				go func() { stop(); stop(); close(done) }()
				if mode == "durable" {
					select {
					case <-done:
					case <-client.started:
						close(client.ack)
						<-done
						t.Fatal("durably queued release still waited on duplicate remote POST")
					case <-time.After(2 * time.Second):
						t.Fatal("durable handoff blocked shell return")
					}
					select {
					case <-wake:
					default:
						t.Fatal("durable release did not wake owner")
					}
					files, _ := filepath.Glob(filepath.Join(home, ".cxx", "receipts", "*", "provider-release", lease.SessionID+".json"))
					if len(files) != 1 {
						t.Fatalf("pending release receipt lost: %v", files)
					}
					raw, err := os.ReadFile(files[0])
					var receipt map[string]string
					if err != nil || json.Unmarshal(raw, &receipt) != nil || receipt["engine"] != engine || receipt["session_id"] != lease.SessionID {
						t.Fatalf("wrong durable receipt: %s %v", raw, err)
					}
					communicator.AcknowledgeProviderRelease(base, lease.SessionID)
					if _, err := os.Stat(files[0]); !os.IsNotExist(err) {
						t.Fatal("acknowledged receipt retained")
					}
				} else {
					select {
					case <-client.started:
					case <-time.After(time.Second):
						t.Fatal("missing synchronous fallback")
					}
					select {
					case <-done:
						t.Fatal("fallback returned before release acknowledged")
					default:
					}
					close(client.ack)
					select {
					case <-done:
					case <-time.After(time.Second):
						t.Fatal("fallback ignored release acknowledgement")
					}
				}
			})
		}
	}
}

// serveProviderState attaches one provider stream and holds it open.
func serveProviderState(ws *websocket.Conn) {
	defer ws.Close()
	var open communicator.StateFrame
	if websocket.JSON.Receive(ws, &open) != nil {
		return
	}
	_ = websocket.JSON.Send(ws, communicator.StateFrame{Type: "state_snapshot", Protocol: 1, StreamID: open.StreamID, OwnerEpoch: uuid.NewString(), Revision: "1", Payload: json.RawMessage(`{"ownership_mode":"connection"}`)})
	for {
		var frame communicator.StateFrame
		if websocket.JSON.Receive(ws, &frame) != nil {
			return
		}
	}
}

func (f *fakeClient) JSON(_ context.Context, _ string, path string, in any, out any, _ int) error {
	f.requests = append(f.requests, path)
	body := in.(map[string]any)
	f.bodies = append(f.bodies, body)
	if path == "/auth/sessions" {
		id := f.account
		if id == 0 {
			id = 7
		}
		*out.(*LeaseResponse) = LeaseResponse{AccountID: id, SessionID: body["session_id"].(string), VerificationState: "verified", Auth: json.RawMessage(`{"tokens":{"access_token":"test"}}`), CanonicalDigest: "digest", AccountLabel: "Claude seven"}
	}
	return nil
}
func TestBindingScopesAndObservesOnlyVerifiedMetadata(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "auth.json")
	c := Load("codex", path, "https://fleet")
	c.Observe("/auth", []byte(`{"account_pool":true,"account_id":3,"verification_state":"failed"}`))
	if c.AccountID != 0 || !c.Capable {
		t.Fatal("accepted failed credentials or missed pool support")
	}
	c.Observe("/sync/bootstrap", []byte(`{"auth":{"account_pool":true,"account_id":3,"verification_state":"verified"}}`))
	again := Load("codex", path, "https://fleet")
	if again.AccountID != 3 || again.ScopeID != c.ScopeID {
		t.Fatal("binding not persistent")
	}
	info, err := os.Stat(c.path)
	if err != nil || info.Mode().Perm() != 0600 {
		t.Fatalf("binding permissions: %v %v", info, err)
	}
	if Load("codex", path, "https://different-fleet").AccountID != 0 {
		t.Fatal("binding leaked across servers")
	}
	original := map[string]any{"command": "retrieve"}
	tagged := c.Inject("/auth", original).(map[string]any)
	if tagged["account_id"] != int64(3) || original["account_id"] != nil {
		t.Fatal("request binding modified caller")
	}
	c.SessionID = "active"
	c.Observe("/auth", []byte(`{"account_id":4,"verification_state":"verified"}`))
	if c.AccountID != 3 {
		t.Fatal("response switched a running session")
	}
}

// Regression (2026-11-26): a maintenance client without a lease observed the
// server's default account and rebound a scope whose sessions ran on another.
func TestObserveWithoutLeaseKeepsALiveScopeBinding(t *testing.T) {
	path := filepath.Join(t.TempDir(), ".credentials.json")
	running := Load("claude", path, "https://fleet")
	running.Observe("/auth", []byte(`{"account_id":8,"verification_state":"verified"}`))
	stop := running.writeSessionMarker("0123456789abcdef")
	defer stop()
	maintenance := Load("claude", path, "https://fleet")
	maintenance.Observe("/auth", []byte(`{"account_id":1,"verification_state":"verified"}`))
	if got := Load("claude", path, "https://fleet").AccountID; got != 8 {
		t.Fatalf("binding moved to %d under a live session", got)
	}
	stop()
	maintenance.Observe("/auth", []byte(`{"account_id":1,"verification_state":"verified"}`))
	if got := Load("claude", path, "https://fleet").AccountID; got != 1 {
		t.Fatalf("idle scope did not follow the server: %d", got)
	}
}
func TestLeaseSelectionReleaseAndNativeCompareAndSwap(t *testing.T) {
	for _, scenario := range []struct {
		name      string
		active    bool
		selected  int64
		cas       bool
		wantError bool
	}{
		{"idle switch", false, 7, true, false}, {"same active account", true, 3, true, false},
		{"active switch refused", true, 7, true, true}, {"native changed", false, 7, false, true},
	} {
		t.Run(scenario.name, func(t *testing.T) {
			c := Load("claude", filepath.Join(t.TempDir(), ".credentials.json"), "https://fleet")
			c.AccountID = 3
			c.Capable = true
			f := &fakeClient{account: scenario.selected}
			stop, lease, err := c.Start(context.Background(), f, scenario.active, func(_ json.RawMessage, _ string, switching bool) (bool, error) {
				if switching != (scenario.selected != 3) {
					t.Fatal("incorrect switch guard")
				}
				return scenario.cas, nil
			})
			if (err != nil) != scenario.wantError {
				t.Fatalf("Start: %v", err)
			}
			if err == nil {
				if lease.AccountID != scenario.selected {
					t.Fatal("wrong account")
				}
				stop()
				stop()
			}
			if len(f.requests) != 2 || f.requests[1] != "/auth/sessions/release" {
				t.Fatalf("lease not released once: %v", f.requests)
			}
			if scenario.active && f.bodies[0]["account_id"] != int64(3) {
				t.Fatal("active child not pinned")
			}
			if !scenario.active && f.bodies[0]["account_id"] != nil {
				t.Fatal("idle launch pinned previous account")
			}
		})
	}
}
func TestLegacyServersAndFailedNativeWrites(t *testing.T) {
	c := Load("codex", filepath.Join(t.TempDir(), "auth.json"), "https://fleet")
	f := &fakeClient{}
	stop, lease, err := c.Start(context.Background(), f, false, func(json.RawMessage, string, bool) (bool, error) { t.Fatal("legacy wrote auth"); return true, nil })
	if err != nil || lease != nil || len(f.requests) != 0 {
		t.Fatal("legacy requested leases")
	}
	stop()
	c.Capable = true
	_, _, err = c.Start(context.Background(), f, false, func(json.RawMessage, string, bool) (bool, error) { return false, errors.New("write failed") })
	if err == nil || c.AccountID != 0 || c.SessionID != "" {
		t.Fatal("failed write changed binding")
	}
}
func TestInheritedUsageBinding(t *testing.T) {
	t.Setenv("CXX_PROVIDER_ACCOUNT_ID", "9")
	t.Setenv("CXX_PROVIDER_SESSION_ID", "native-session")
	b := map[string]any{}
	AddEnvironmentBinding(b)
	if b["account_id"] != int64(9) || b["session_id"] != "native-session" {
		t.Fatalf("usage binding: %v", b)
	}
}

type statusError int

func (e statusError) Error() string   { return "status" }
func (e statusError) HTTPStatus() int { return int(e) }

type heartbeatClient struct {
	heartbeat error
	account   int64
	requests  []string
	bodies    []map[string]any
}

func (f *heartbeatClient) JSON(_ context.Context, _ string, path string, in any, out any, _ int) error {
	body := in.(map[string]any)
	f.requests = append(f.requests, path)
	f.bodies = append(f.bodies, body)
	switch path {
	case "/auth/sessions/heartbeat":
		return f.heartbeat
	case "/auth/sessions":
		*out.(*LeaseResponse) = LeaseResponse{AccountID: f.account, SessionID: body["session_id"].(string), VerificationState: "verified"}
	}
	return nil
}

func TestHeartbeatReacquiresReapedLease(t *testing.T) {
	for _, scenario := range []struct {
		name      string
		heartbeat error
		account   int64
		want      []string
	}{
		{"live lease", nil, 3, []string{"/auth/sessions/heartbeat"}},
		{"transient failure", errors.New("offline"), 3, []string{"/auth/sessions/heartbeat"}},
		{"removed account", statusError(409), 3, []string{"/auth/sessions/heartbeat"}},
		{"reaped after sleep", statusError(404), 3, []string{"/auth/sessions/heartbeat", "/auth/sessions"}},
		{"reattached elsewhere", statusError(404), 7, []string{"/auth/sessions/heartbeat", "/auth/sessions", "/auth/sessions/release"}},
	} {
		t.Run(scenario.name, func(t *testing.T) {
			c := Load("claude", filepath.Join(t.TempDir(), ".credentials.json"), "https://fleet")
			f := &heartbeatClient{heartbeat: scenario.heartbeat, account: scenario.account}
			c.AccountID, c.SessionID = 3, "session-0123456789"
			_ = c.Heartbeat(context.Background(), f)
			if len(f.requests) != len(scenario.want) {
				t.Fatalf("requests: %v", f.requests)
			}
			for i := range scenario.want {
				if f.requests[i] != scenario.want[i] {
					t.Fatalf("requests: %v", f.requests)
				}
			}
			if len(f.requests) > 1 {
				b := f.bodies[1]
				if b["session_id"] != "session-0123456789" || b["account_id"] != int64(3) || b["scope_id"] != c.ScopeID {
					t.Fatalf("re-acquire body: %v", b)
				}
			}
		})
	}
}

type gatewayClient struct {
	fakeClient
	failure  error
	attempts int
	firstID  string
}

func (f *gatewayClient) JSON(ctx context.Context, method, path string, in any, out any, retries int) error {
	if path == "/auth/sessions" {
		f.attempts++
		id := in.(map[string]any)["session_id"].(string)
		if f.firstID == "" {
			f.firstID = id
		}
		if id != f.firstID {
			return errors.New("retry changed lease identity")
		}
		if f.attempts == 1 {
			return f.failure
		}
	}
	return f.fakeClient.JSON(ctx, method, path, in, out, retries)
}
func TestLaunchRetriesGatewayFailureWithSameLeaseAndActiveAccount(t *testing.T) {
	for _, engine := range []string{"codex", "claude", "grok", "kimi"} {
		t.Run(engine, func(t *testing.T) {
			c := Load(engine, filepath.Join(t.TempDir(), "auth.json"), "https://fleet")
			c.Capable, c.AccountID = true, 3
			f := &gatewayClient{fakeClient: fakeClient{account: 3}, failure: statusError(502)}
			stop, _, err := c.Start(context.Background(), f, true, func(json.RawMessage, string, bool) (bool, error) { return true, nil })
			if err != nil {
				t.Fatal(err)
			}
			stop()
			if f.attempts != 2 || f.bodies[0]["account_id"] != int64(3) {
				t.Fatalf("attempts=%d bodies=%v", f.attempts, f.bodies)
			}
		})
	}
}
func TestLeaseRetryDoesNotRetryPermanentFailureAndHonorsCancellation(t *testing.T) {
	for _, code := range []int{401, 403, 409, 429, 502, 503, 504} {
		t.Run(strconv.Itoa(code), func(t *testing.T) {
			ctx, cancel := context.WithCancel(context.Background())
			cancel()
			f := &gatewayClient{failure: statusError(code)}
			err := acquireLease(ctx, f, map[string]any{"session_id": "same"}, &LeaseResponse{})
			if f.attempts != 1 || err == nil {
				t.Fatalf("attempts=%d err=%v", f.attempts, err)
			}
			if code >= 502 && !errors.Is(err, context.Canceled) {
				t.Fatal(err)
			}
		})
	}
}

func TestHeartbeatReacquireRestatesSwitchModes(t *testing.T) {
	c := Load("codex", filepath.Join(t.TempDir(), "auth.json"), "https://fleet")
	f := &heartbeatClient{heartbeat: statusError(404), account: 3}
	c.AccountID, c.SessionID, c.SwitchModes = 3, "session-0123456789", []string{SwitchModeRestart}
	c.armedModes = []string{SwitchModeRestart}
	_ = c.Heartbeat(context.Background(), f)
	if len(f.bodies) != 2 {
		t.Fatalf("requests: %v", f.requests)
	}
	modes, _ := f.bodies[1]["switch_modes"].([]string)
	if len(modes) != 1 || modes[0] != SwitchModeRestart {
		t.Fatalf("re-acquire body: %v", f.bodies[1])
	}
	// Capable but no supervisor running: the re-reserved lease claims
	// nothing and, until arming is settled, says its modes follow.
	c.armedModes, c.armSettled, f.bodies, f.requests = nil, false, nil, nil
	_ = c.Heartbeat(context.Background(), f)
	if _, ok := f.bodies[1]["switch_modes"]; ok {
		t.Fatalf("a launch without a running supervisor sent modes: %v", f.bodies[1])
	}
	if f.bodies[1]["switch_modes_pending"] != true {
		t.Fatalf("an unarmed re-reservation did not say its modes follow: %v", f.bodies[1])
	}
	c.armSettled, f.bodies, f.requests = true, nil, nil
	_ = c.Heartbeat(context.Background(), f)
	if _, ok := f.bodies[1]["switch_modes_pending"]; ok {
		t.Fatalf("a settled launch said its modes follow: %v", f.bodies[1])
	}
}

// The lease states switch modes only once the supervisor runs, a failed
// statement is repeated by the next heartbeat, and a stopped supervisor's
// claim is withdrawn (2026-11-29: a Kimi launch without the portal advertised
// restart at acquire and then ran without a supervisor).
func TestSwitchModesStatedOnlyByARunningSupervisor(t *testing.T) {
	c := Load("kimi", filepath.Join(t.TempDir(), "auth.json"), "https://fleet")
	c.Capable, c.SwitchModes = true, []string{SwitchModeRestart}
	f := &heartbeatClient{account: 3}
	stop, _, err := c.Start(context.Background(), &fakeClient{account: 3}, false, func(json.RawMessage, string, bool) (bool, error) { return true, nil })
	if err != nil {
		t.Fatal(err)
	}
	defer stop()
	if got := c.StatedModes(); len(got) != 0 {
		t.Fatalf("acquire stated %v before any supervisor ran", got)
	}
	// Heartbeats of an unarmed lease state nothing.
	_ = c.Heartbeat(context.Background(), f)
	if len(f.requests) != 1 || f.requests[0] != "/auth/sessions/heartbeat" {
		t.Fatalf("unarmed heartbeat requests: %v", f.requests)
	}
	// No supervisor (adapter without modes): nothing armed, nothing stated.
	none := StartArmedSupervisor[int](context.Background(), c, f, &fakeSupervisorPool{}, NoSwitchAdapter[int]{}, nil)
	none()
	if len(f.requests) != 1 || len(c.ArmedModes()) != 0 {
		t.Fatalf("a launch without a supervisor stated modes: %v", f.requests)
	}
	// Arming fails once: the next heartbeat states it.
	failing := &heartbeatClient{account: 3, heartbeat: nil}
	failOnce := &failFirstClient{inner: failing, path: "/auth/sessions"}
	if err := c.ArmSwitch(context.Background(), failOnce, []string{SwitchModeRestart}); err == nil {
		t.Fatal("failed statement reported success")
	}
	if len(c.StatedModes()) != 0 {
		t.Fatal("a failed statement was recorded as stated")
	}
	_ = c.Heartbeat(context.Background(), failOnce)
	last := failing.bodies[len(failing.bodies)-1]
	if failing.requests[len(failing.requests)-1] != "/auth/sessions" || last["session_id"] != c.SessionID || last["account_id"] != int64(3) {
		t.Fatalf("heartbeat did not restate the lease: %v %v", failing.requests, last)
	}
	if modes, _ := last["switch_modes"].([]string); len(modes) != 1 || modes[0] != SwitchModeRestart {
		t.Fatalf("restatement modes: %v", last)
	}
	if got := c.StatedModes(); len(got) != 1 {
		t.Fatalf("stated after restatement: %v", got)
	}
	// Stated once: later heartbeats do not repeat it.
	n := len(failing.requests)
	_ = c.Heartbeat(context.Background(), failOnce)
	if len(failing.requests) != n+1 {
		t.Fatalf("an unchanged claim was restated: %v", failing.requests[n:])
	}
	// Withdrawn: the next restatement clears it server-side.
	if err := c.ArmSwitch(context.Background(), failing, nil); err != nil {
		t.Fatal(err)
	}
	last = failing.bodies[len(failing.bodies)-1]
	if _, ok := last["switch_modes"]; ok || len(c.StatedModes()) != 0 {
		t.Fatalf("withdrawal still states modes: %v", last)
	}
}

// failFirstClient fails the first request to path, then passes through.
type failFirstClient struct {
	inner  Client
	path   string
	failed bool
}

func (f *failFirstClient) JSON(ctx context.Context, method, path string, in, out any, retries int) error {
	if path == f.path && !f.failed {
		f.failed = true
		return statusError(503)
	}
	return f.inner.JSON(ctx, method, path, in, out, retries)
}

// StartArmedSupervisor states the adapter's modes once the supervisor runs
// and its stop withdraws the local claim.
func TestStartArmedSupervisorArmsAndDisarms(t *testing.T) {
	c := Load("grok", filepath.Join(t.TempDir(), "auth.json"), "https://fleet")
	c.AccountID, c.SessionID = 3, "session-0123456789"
	f := &heartbeatClient{account: 3}
	stop := StartArmedSupervisor[int](context.Background(), c, f, &fakeSupervisorPool{wake: make(chan struct{}, 1)}, modesAdapter{modes: []string{SwitchModeLive}}, nil)
	if got := c.StatedModes(); len(got) != 1 || got[0] != SwitchModeLive {
		stop()
		t.Fatalf("stated: %v (requests %v)", got, f.requests)
	}
	stop()
	if len(c.ArmedModes()) != 0 {
		t.Fatal("stopped supervisor still armed")
	}
}

// ArmWhenReady never states modes when the backend never comes up, and
// states them once it does.
func TestArmWhenReadyWaitsForTheBackend(t *testing.T) {
	old := ArmPollEvery
	ArmPollEvery = time.Millisecond
	defer func() { ArmPollEvery = old }()
	c := Load("codex", filepath.Join(t.TempDir(), "auth.json"), "https://fleet")
	c.AccountID, c.SessionID = 3, "session-0123456789"
	f := &heartbeatClient{account: 3}
	never := ArmWhenReady(context.Background(), c, f, []string{SwitchModeRestart}, func() bool { return false }, 20*time.Millisecond)
	time.Sleep(40 * time.Millisecond)
	never()
	if len(f.requests) != 0 || len(c.StatedModes()) != 0 {
		t.Fatalf("a backend that never attached got modes stated: %v", f.requests)
	}
	var mu sync.Mutex
	attached := false
	later := ArmWhenReady(context.Background(), c, f, []string{SwitchModeRestart}, func() bool { mu.Lock(); defer mu.Unlock(); return attached }, time.Second)
	time.Sleep(10 * time.Millisecond)
	mu.Lock()
	attached = true
	mu.Unlock()
	deadline := time.Now().Add(2 * time.Second)
	for len(c.StatedModes()) == 0 && time.Now().Before(deadline) {
		time.Sleep(time.Millisecond)
	}
	later()
	if got := c.StatedModes(); len(got) != 1 || got[0] != SwitchModeRestart {
		t.Fatalf("attached backend not armed: %v", got)
	}
}

// modesAdapter is an adapter that advertises modes and never acts.
type modesAdapter struct {
	NoSwitchAdapter[int]
	modes []string
}

func (a modesAdapter) SwitchModes() []string { return a.modes }

// releasedClient refuses the first repeat acquire and, like the server,
// has released the lease then: the heartbeat answers 404 until a
// re-reservation.
type releasedClient struct {
	heartbeatClient
	refused, released bool
}

func (r *releasedClient) JSON(ctx context.Context, method, path string, in, out any, retries int) error {
	switch {
	case path == "/auth/sessions" && !r.refused:
		r.refused, r.released = true, true
		r.requests = append(r.requests, path+"#refused")
		return statusError(503)
	case path == "/auth/sessions/heartbeat" && r.released:
		r.requests = append(r.requests, path+"#404")
		return statusError(404)
	case path == "/auth/sessions":
		r.released = false
	}
	return r.heartbeatClient.JSON(ctx, method, path, in, out, retries)
}

// A refused statement checks the lease at once and re-reserves a released
// one with the armed modes, instead of leaving a lasting 404 to the launch.
func TestRefusedStatementReReservesAReleasedLease(t *testing.T) {
	c := Load("kimi", filepath.Join(t.TempDir(), "auth.json"), "https://fleet")
	c.AccountID, c.SessionID = 3, "session-0123456789"
	f := &releasedClient{heartbeatClient: heartbeatClient{account: 3}}
	if err := c.ArmSwitch(context.Background(), f, []string{SwitchModeRestart}); err == nil {
		t.Fatal("refused statement reported success")
	}
	want := []string{"/auth/sessions#refused", "/auth/sessions/heartbeat#404", "/auth/sessions"}
	if strings.Join(f.requests, ",") != strings.Join(want, ",") {
		t.Fatalf("requests %v, want %v", f.requests, want)
	}
	if got := c.StatedModes(); len(got) != 1 || got[0] != SwitchModeRestart {
		t.Fatalf("re-reserved lease stated %v", got)
	}
}
