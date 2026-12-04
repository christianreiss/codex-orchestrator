package agentbus

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"reflect"
	"runtime"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/config"
)

type roundTripFunc func(*http.Request) (*http.Response, error)

func (fn roundTripFunc) RoundTrip(req *http.Request) (*http.Response, error) { return fn(req) }

type failingWriter struct{}

func (failingWriter) Write([]byte) (int, error) { return 0, errors.New("write failed") }

type recordedRequest struct {
	path string
	body map[string]any
}

func TestReadMessageBodyRequiresExplicitStdin(t *testing.T) {
	if _, err := readMessageBody(strings.NewReader("secret peer text"), false); err == nil {
		t.Fatal("message body was accepted without --stdin")
	}
	body, err := readMessageBody(strings.NewReader("secret peer text"), true)
	if err != nil {
		t.Fatalf("read stdin body: %v", err)
	}
	if body != "secret peer text" {
		t.Fatalf("body = %q", body)
	}
	if _, err := readMessageBody(strings.NewReader(strings.Repeat("x", maxBodyBytes+1)), true); err == nil {
		t.Fatal("oversize body was accepted")
	}
}

func TestMCPToolCatalogHasMessagingButNoPermissionRelay(t *testing.T) {
	raw := string(toolCatalogJSON())
	for _, name := range []string{"agent_list", "agent_send", "agent_request", "agent_wait", "agent_reply", "agent_message_get", "agent_cancel", "agent_listen"} {
		if !strings.Contains(raw, `"name":"`+name+`"`) {
			t.Fatalf("tool catalog missing %s: %s", name, raw)
		}
	}
	if strings.Contains(strings.ToLower(raw), "permission") {
		t.Fatalf("tool catalog must not relay permissions: %s", raw)
	}
}

func TestWriterLockPathDoesNotExposeNativeSessionID(t *testing.T) {
	path, err := writerLockPath("claude", "native-session-with-sensitive-shape")
	if err != nil {
		t.Fatalf("writer lock path: %v", err)
	}
	if strings.Contains(path, "native-session") {
		t.Fatalf("writer lock path leaked native id: %s", path)
	}
	if !strings.Contains(path, "claude-") {
		t.Fatalf("writer lock path lost engine: %s", path)
	}
}

func TestServiceDefinitionsRunWorkerWithoutContentArguments(t *testing.T) {
	environment := map[string]string{
		"CDX_CONFIG_PATH": "/srv/codex configs/cdx.json",
		"CLX_CONFIG_PATH": "/srv/claude&configs/clx.json",
		"CODEX_HOME":      "/srv/isolated & 50% \"account\"",
	}
	linux := renderSystemdUserUnit("/opt/cxx", "deadbeef", environment)
	darwin := renderLaunchAgent("/opt/cxx", "deadbeef", environment)
	for name, body := range map[string]string{"systemd": linux, "launchd": darwin} {
		if !strings.Contains(body, "agent") || !strings.Contains(body, "worker") || !strings.Contains(body, "--foreground") {
			t.Fatalf("%s service does not run foreground worker: %s", name, body)
		}
		if strings.Contains(body, "content") || strings.Contains(body, "message-id") {
			t.Fatalf("%s service carries delivery data in argv: %s", name, body)
		}
		for _, key := range []string{"CDX_CONFIG_PATH", "CLX_CONFIG_PATH", "CODEX_HOME"} {
			if !strings.Contains(body, key) {
				t.Fatalf("%s service omitted %s: %s", name, key, body)
			}
		}
	}
	if !strings.Contains(linux, "Description=Codex Orchestrator background worker") {
		t.Fatalf("systemd service still describes a messaging-only process: %s", linux)
	}
	if !strings.Contains(darwin, "/srv/claude&amp;configs/clx.json") {
		t.Fatalf("launchd config path was not XML escaped: %s", darwin)
	}
	if !strings.Contains(linux, `Environment="CODEX_HOME=/srv/isolated & 50%% \"account\""`) {
		t.Fatalf("systemd credential store was not quoted safely: %s", linux)
	}
	if !strings.Contains(darwin, `<key>CODEX_HOME</key><string>/srv/isolated &amp; 50% &#34;account&#34;</string>`) {
		t.Fatalf("launchd credential store was not XML escaped: %s", darwin)
	}
}

func TestServiceEnvironmentPinsEffectiveCodexHome(t *testing.T) {
	home := t.TempDir()
	t.Setenv("HOME", home)
	for _, configured := range []string{"", "  relative-account  ", filepath.Join(home, "custom account")} {
		t.Run(configured, func(t *testing.T) {
			t.Setenv("CODEX_HOME", configured)
			environment, err := serviceConfigEnvironment()
			if err != nil {
				t.Fatal(err)
			}
			want := strings.TrimSpace(configured)
			if want == "" {
				want = filepath.Join(home, ".codex")
			}
			want, err = filepath.Abs(want)
			if err != nil {
				t.Fatal(err)
			}
			if got := environment["CODEX_HOME"]; got != want {
				t.Fatalf("CODEX_HOME=%q, want %q", got, want)
			}
		})
	}
	t.Setenv("CODEX_HOME", "/safe\nEnvironment=OTHER_ACCOUNT")
	if _, err := serviceConfigEnvironment(); err == nil {
		t.Fatal("line-breaking credential path accepted into service definition")
	}
}

func TestSystemdUserEnvironmentRepairsHeadlessCronContext(t *testing.T) {
	got := systemdUserEnvironment([]string{"PATH=/usr/bin", "XDG_RUNTIME_DIR="}, 42)
	want := map[string]string{
		"XDG_RUNTIME_DIR":          "/run/user/42",
		"DBUS_SESSION_BUS_ADDRESS": "unix:path=/run/user/42/bus",
	}
	for key, value := range want {
		var matches []string
		for _, entry := range got {
			if strings.HasPrefix(entry, key+"=") {
				matches = append(matches, strings.TrimPrefix(entry, key+"="))
			}
		}
		if !reflect.DeepEqual(matches, []string{value}) {
			t.Fatalf("%s values = %q, want %q (env %q)", key, matches, value, got)
		}
	}

	explicit := systemdUserEnvironment([]string{
		"XDG_RUNTIME_DIR=/custom/runtime",
		"DBUS_SESSION_BUS_ADDRESS=unix:path=/custom/bus",
	}, 42)
	if !reflect.DeepEqual(explicit, []string{
		"XDG_RUNTIME_DIR=/custom/runtime",
		"DBUS_SESSION_BUS_ADDRESS=unix:path=/custom/bus",
	}) {
		t.Fatalf("explicit systemd user environment was replaced: %q", explicit)
	}
}

// stubServiceProcess records every managed process invocation and optionally
// fails the ones whose first argument matches failFor.
func stubServiceProcess(t *testing.T, failFor map[string]error) *[][]string {
	t.Helper()
	old := managedServiceProcess
	t.Cleanup(func() { managedServiceProcess = old })
	// Pin the caller outside the worker unit: `go test` may itself run in any
	// cgroup, including cxx-agent.service.
	stubInsideAgentService(t, false)
	calls := &[][]string{}
	managedServiceProcess = func(_ io.Writer, _ io.Writer, name string, args ...string) error {
		*calls = append(*calls, append([]string{name}, args...))
		return failFor[name]
	}
	return calls
}

func stubLinger(t *testing.T, username string, loginctlPresent bool) {
	t.Helper()
	oldLookPath, oldUser := serviceLookPath, serviceUserName
	t.Cleanup(func() { serviceLookPath, serviceUserName = oldLookPath, oldUser })
	serviceLookPath = func(string) (string, error) {
		if !loginctlPresent {
			return "", errors.New("not found")
		}
		return "/usr/bin/loginctl", nil
	}
	serviceUserName = func() string { return username }
}

// The relay is a systemd --user unit, so without lingering logind stops it with
// the installing user's last session and the host quietly answers nothing.
// Enabling it must never be able to fail the install, though: hosts without
// logind, and unprivileged users under polkit, both legitimately refuse.
func TestSystemdInstallEnablesLingerBestEffort(t *testing.T) {
	if runtime.GOOS != "linux" {
		t.Skip("systemd action is Linux-specific")
	}
	for _, testCase := range []struct {
		name            string
		loginctlPresent bool
		username        string
		lingerErr       error
		wantLingerCall  bool
		wantWarning     bool
	}{
		{name: "enabled", loginctlPresent: true, username: "relayuser", wantLingerCall: true},
		{
			name:            "refused still installs",
			loginctlPresent: true,
			username:        "relayuser",
			lingerErr:       errors.New("polkit refused"),
			wantLingerCall:  true,
			wantWarning:     true,
		},
		{name: "no loginctl", loginctlPresent: false, username: "relayuser"},
		{name: "unknown user", loginctlPresent: true, username: ""},
	} {
		t.Run(testCase.name, func(t *testing.T) {
			root := t.TempDir()
			t.Setenv("HOME", root)
			t.Setenv("XDG_CONFIG_HOME", filepath.Join(root, "xdg"))
			var failFor map[string]error
			if testCase.lingerErr != nil {
				failFor = map[string]error{"loginctl": testCase.lingerErr}
			}
			calls := stubServiceProcess(t, failFor)
			stubLinger(t, testCase.username, testCase.loginctlPresent)
			var warnings bytes.Buffer
			if err := runSystemdAction("install", io.Discard, &warnings); err != nil {
				t.Fatalf("install must survive a refused linger: %v", err)
			}
			var sawLinger bool
			for _, call := range *calls {
				if call[0] == "loginctl" {
					sawLinger = true
					if !reflect.DeepEqual(call, []string{"loginctl", "enable-linger", testCase.username}) {
						t.Fatalf("linger call = %v", call)
					}
				}
			}
			if sawLinger != testCase.wantLingerCall {
				t.Fatalf("linger call attempted = %v, want %v", sawLinger, testCase.wantLingerCall)
			}
			if got := strings.Contains(warnings.String(), "enable-linger"); got != testCase.wantWarning {
				t.Fatalf("warning printed = %v, want %v (%q)", got, testCase.wantWarning, warnings.String())
			}
			if len(*calls) == 0 || (*calls)[len(*calls)-1][0] != "systemctl" {
				t.Fatalf("install did not reach systemctl: %v", *calls)
			}
		})
	}
}

func TestSystemdInstallRestartsChangedDeploymentButNotUnchangedWorker(t *testing.T) {
	if runtime.GOOS != "linux" {
		t.Skip("systemd action is Linux-specific")
	}
	root := t.TempDir()
	t.Setenv("HOME", root)
	t.Setenv("XDG_CONFIG_HOME", filepath.Join(root, "xdg"))
	t.Setenv("CDX_CONFIG_PATH", filepath.Join(root, "custom", "cdx.json"))
	t.Setenv("CLX_CONFIG_PATH", filepath.Join(root, "custom", "clx.json"))
	calls := stubServiceProcess(t, nil)
	stubLinger(t, "relayuser", true)
	if err := runSystemdAction("install", io.Discard, io.Discard); err != nil {
		t.Fatalf("install systemd service: %v", err)
	}
	wantCalls := [][]string{
		{"loginctl", "enable-linger", "relayuser"},
		{"systemctl", "--user", "daemon-reload"},
		{"systemctl", "--user", "enable", "cxx-agent.service"},
		{"systemctl", "--user", "restart", "cxx-agent.service"},
	}
	if !reflect.DeepEqual(*calls, wantCalls) {
		t.Fatalf("systemd install calls = %v, want %v", *calls, wantCalls)
	}
	*calls = nil
	if err := runSystemdAction("install", io.Discard, io.Discard); err != nil {
		t.Fatalf("idempotent systemd install: %v", err)
	}
	wantCalls = [][]string{
		{"loginctl", "enable-linger", "relayuser"},
		{"systemctl", "--user", "daemon-reload"},
		{"systemctl", "--user", "enable", "cxx-agent.service"},
		{"systemctl", "--user", "start", "cxx-agent.service"},
	}
	if !reflect.DeepEqual(*calls, wantCalls) {
		t.Fatalf("idempotent systemd calls = %v, want %v", *calls, wantCalls)
	}
	path, err := servicePath()
	if err != nil {
		t.Fatal(err)
	}
	raw, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	unit := string(raw)
	for _, path := range []string{os.Getenv("CDX_CONFIG_PATH"), os.Getenv("CLX_CONFIG_PATH")} {
		if !strings.Contains(unit, path) {
			t.Fatalf("systemd unit omitted config path %q: %s", path, unit)
		}
	}
}

func TestSystemdRemovePreservesUnitWhenStopFails(t *testing.T) {
	if runtime.GOOS != "linux" {
		t.Skip("systemd action is Linux-specific")
	}
	root := t.TempDir()
	t.Setenv("HOME", root)
	t.Setenv("XDG_CONFIG_HOME", filepath.Join(root, "xdg"))
	path, err := servicePath()
	if err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte("unit"), 0o600); err != nil {
		t.Fatal(err)
	}
	oldProcess, oldMissing := managedServiceProcess, systemdUnitMissing
	t.Cleanup(func() {
		managedServiceProcess = oldProcess
		systemdUnitMissing = oldMissing
	})
	managedServiceProcess = func(_ io.Writer, _ io.Writer, _ string, _ ...string) error {
		return errors.New("systemctl unavailable")
	}
	systemdUnitMissing = func(string) (bool, error) { return false, nil }
	stubUserManager(t, true)
	if err := runSystemdAction("remove", io.Discard, io.Discard); err == nil {
		t.Fatal("remove ignored a service stop failure")
	}
	if _, err := os.Stat(path); err != nil {
		t.Fatalf("unit was removed after failed stop: %v", err)
	}
}

// newListenClient returns a client whose claim endpoint yields one delivery, and
// the slice every request is recorded into.
func newListenClient(messageID, conversationID string, requests *[]recordedRequest) *sessionClient {
	client := &sessionClient{id: "33333333-3333-4333-8333-333333333333"}
	client.http = &http.Client{Transport: roundTripFunc(func(req *http.Request) (*http.Response, error) {
		raw, _ := io.ReadAll(req.Body)
		var body map[string]any
		_ = json.Unmarshal(raw, &body)
		*requests = append(*requests, recordedRequest{path: req.URL.Path, body: body})
		payload := map[string]any{}
		if strings.HasSuffix(req.URL.Path, "/ack") {
			payload["message"] = map[string]any{"status": body["outcome"]}
		}
		if strings.HasSuffix(req.URL.Path, "/deliveries/claim") {
			payload["delivery"] = map[string]any{
				"message_id": messageID, "conversation_id": conversationID,
				"content": "hello",
				"sender":  map[string]any{"address": "agent:sender"},
			}
		}
		encoded, _ := json.Marshal(payload)
		return &http.Response{StatusCode: http.StatusOK, Header: make(http.Header), Body: io.NopCloser(bytes.NewReader(encoded))}, nil
	})}
	return client
}

// A listened delivery must stay `leased`. Acknowledging it `accepted` would make
// a mid-turn crash terminal: the server converts an `accepted` lease that
// expires into `ambiguous`, which is never redelivered, while a `leased` one is
// requeued and picked up by the relay.
func TestAgentListenClaimsWithoutAcknowledging(t *testing.T) {
	const messageID = "11111111-1111-4111-8111-111111111111"
	const conversationID = "22222222-2222-4222-8222-222222222222"
	requests := []recordedRequest{}
	client := newListenClient(messageID, conversationID, &requests)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	state := newChannelTracker(client)

	result, err := callMCPTool(ctx, client, state, "agent_listen", map[string]any{"wait_seconds": 1})
	if err != nil {
		t.Fatalf("agent_listen: %v", err)
	}
	if result["message_id"] != messageID || result["conversation_id"] != conversationID {
		t.Fatalf("listen result = %+v", result)
	}
	if result["timed_out"] != false {
		t.Fatalf("listen reported a timeout for a real delivery: %+v", result)
	}
	if got := ackOutcomes(requests); len(got) != 0 {
		t.Fatalf("agent_listen acknowledged the delivery: %v", got)
	}

	// The bind must precede the claim and must assert receive capability, since
	// the server re-checks heartbeat freshness inside the claim itself.
	var order []string
	for _, req := range requests {
		switch {
		case strings.HasSuffix(req.path, "/bind"):
			if req.body["receive_capable"] != true {
				t.Fatalf("listen bind did not assert receive capability: %+v", req.body)
			}
			order = append(order, "bind")
		case strings.HasSuffix(req.path, "/deliveries/claim"):
			order = append(order, "claim")
		}
	}
	if len(order) != 2 || order[0] != "bind" || order[1] != "claim" {
		t.Fatalf("listen request order = %v", order)
	}
}

// Listening again means the previous turn is over. Without this the server's
// one-in-flight-per-address rule would starve every later listen until the lease
// expired, and a model could never decline to answer a message.
func TestAgentListenCompletesTheOutstandingDeliveryFirst(t *testing.T) {
	const messageID = "11111111-1111-4111-8111-111111111111"
	const conversationID = "22222222-2222-4222-8222-222222222222"
	requests := []recordedRequest{}
	client := newListenClient(messageID, conversationID, &requests)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	state := newChannelTracker(client)

	if _, err := callMCPTool(ctx, client, state, "agent_listen", map[string]any{"wait_seconds": 0}); err != nil {
		t.Fatalf("first agent_listen: %v", err)
	}
	before := len(requests)
	if _, err := callMCPTool(ctx, client, state, "agent_listen", map[string]any{"wait_seconds": 0}); err != nil {
		t.Fatalf("second agent_listen: %v", err)
	}

	if got := ackOutcomes(requests); len(got) != 1 || got[0] != "completed" {
		t.Fatalf("second listen outcomes = %v", got)
	}
	// The completion must come before the second claim, not after it.
	var sawAck bool
	for _, req := range requests[before:] {
		if strings.HasSuffix(req.path, "/ack") {
			sawAck = true
		}
		if strings.HasSuffix(req.path, "/deliveries/claim") && !sawAck {
			t.Fatal("second listen claimed before completing the outstanding delivery")
		}
	}
}

// An empty claim is a timeout, not an error, and must not leave a phantom
// tracked delivery behind.
func TestAgentListenReportsTimeoutOnEmptyClaim(t *testing.T) {
	requests := []recordedRequest{}
	client := &sessionClient{id: "33333333-3333-4333-8333-333333333333"}
	client.http = &http.Client{Transport: roundTripFunc(func(req *http.Request) (*http.Response, error) {
		raw, _ := io.ReadAll(req.Body)
		var body map[string]any
		_ = json.Unmarshal(raw, &body)
		requests = append(requests, recordedRequest{path: req.URL.Path, body: body})
		encoded, _ := json.Marshal(map[string]any{})
		return &http.Response{StatusCode: http.StatusOK, Header: make(http.Header), Body: io.NopCloser(bytes.NewReader(encoded))}, nil
	})}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	state := newChannelTracker(client)

	result, err := callMCPTool(ctx, client, state, "agent_listen", map[string]any{"wait_seconds": 0})
	if err != nil {
		t.Fatalf("agent_listen: %v", err)
	}
	if result["timed_out"] != true || result["message"] != nil {
		t.Fatalf("empty claim result = %+v", result)
	}
	if got := ackOutcomes(requests); len(got) != 0 {
		t.Fatalf("empty claim acknowledged something: %v", got)
	}
}

// agent_reply must complete a delivery that arrived through agent_listen, not
// only one that arrived through the Channel pump. Before the tracker was built
// unconditionally this path was dead in the ordinary lane.
func TestAgentReplyCompletesAListenedDelivery(t *testing.T) {
	const messageID = "11111111-1111-4111-8111-111111111111"
	const conversationID = "22222222-2222-4222-8222-222222222222"
	requests := []recordedRequest{}
	client := newListenClient(messageID, conversationID, &requests)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	state := newChannelTracker(client)

	if _, err := callMCPTool(ctx, client, state, "agent_listen", map[string]any{"wait_seconds": 0}); err != nil {
		t.Fatalf("agent_listen: %v", err)
	}
	if _, err := callMCPTool(ctx, client, state, "agent_reply", map[string]any{
		"message_id": messageID, "content": "answer",
	}); err != nil {
		t.Fatalf("agent_reply: %v", err)
	}
	if got := ackOutcomes(requests); len(got) != 1 || got[0] != "completed" {
		t.Fatalf("outcomes after reply = %v", got)
	}
}

// A definite refusal of a held reply (here the server's 404 for a
// related_work_id that does not belong to the recipient) stores nothing, so
// the caller may correct the payload under the same client_message_id.
// Ambiguous failures (409, transport) keep the original body pinned (feedback
// d04f918b, 2026-12-04).
func TestAgentReplyCorrectsAfterDefiniteRejection(t *testing.T) {
	const messageID = "11111111-1111-4111-8111-111111111111"
	const conversationID = "22222222-2222-4222-8222-222222222222"
	const relatedWork = "44444444-4444-4444-8444-444444444444"
	for _, tc := range []struct {
		name        string
		status      int
		code        string
		transport   bool
		correctable bool
	}{
		{name: "not found", status: http.StatusNotFound, code: "agent_messaging_message_not_found", correctable: true},
		{name: "validation", status: http.StatusUnprocessableEntity, code: "validation_error", correctable: true},
		{name: "conflict", status: http.StatusConflict, code: "agent_messaging_idempotency_conflict"},
		{name: "server error", status: http.StatusBadGateway, code: "bad_gateway"},
		{name: "transport", transport: true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			requests := []recordedRequest{}
			replies := 0
			client := &sessionClient{id: "33333333-3333-4333-8333-333333333333"}
			client.http = &http.Client{Transport: roundTripFunc(func(req *http.Request) (*http.Response, error) {
				raw, _ := io.ReadAll(req.Body)
				var body map[string]any
				_ = json.Unmarshal(raw, &body)
				requests = append(requests, recordedRequest{path: req.URL.Path, body: body})
				payload := map[string]any{}
				if strings.HasSuffix(req.URL.Path, "/reply") {
					replies++
					if replies == 1 {
						if tc.transport {
							return nil, errors.New("connection reset")
						}
						encoded, _ := json.Marshal(map[string]any{"error": map[string]any{"code": tc.code, "message": "refused"}})
						return &http.Response{StatusCode: tc.status, Header: make(http.Header), Body: io.NopCloser(bytes.NewReader(encoded))}, nil
					}
				}
				if strings.HasSuffix(req.URL.Path, "/ack") {
					payload["message"] = map[string]any{"status": body["outcome"]}
				}
				if strings.HasSuffix(req.URL.Path, "/deliveries/claim") {
					payload["delivery"] = map[string]any{
						"message_id": messageID, "conversation_id": conversationID,
						"content": "hello",
						"sender":  map[string]any{"address": "agent:sender"},
					}
				}
				encoded, _ := json.Marshal(payload)
				return &http.Response{StatusCode: http.StatusOK, Header: make(http.Header), Body: io.NopCloser(bytes.NewReader(encoded))}, nil
			})}
			ctx, cancel := context.WithCancel(context.Background())
			defer cancel()
			state := newChannelTracker(client)
			if _, err := callMCPTool(ctx, client, state, "agent_listen", map[string]any{"wait_seconds": 0}); err != nil {
				t.Fatalf("agent_listen: %v", err)
			}
			if _, err := callMCPTool(ctx, client, state, "agent_reply", map[string]any{
				"message_id": messageID, "content": "partial package", "related_work_id": relatedWork,
			}); err == nil {
				t.Fatal("first reply unexpectedly succeeded")
			}
			_, err := callMCPTool(ctx, client, state, "agent_reply", map[string]any{
				"message_id": messageID, "content": "partial package",
			})
			if !tc.correctable {
				if err == nil || !strings.Contains(err.Error(), "reply receipt is still pending") {
					t.Fatalf("changed body after ambiguous failure: err = %v", err)
				}
				if replies != 1 {
					t.Fatalf("changed body reached the server after ambiguous failure: %d replies", replies)
				}
				if got := ackOutcomes(requests); len(got) != 0 {
					t.Fatalf("outcomes after ambiguous failure = %v", got)
				}
				return
			}
			if err != nil {
				t.Fatalf("corrected reply: %v", err)
			}
			var ids []string
			var last map[string]any
			for _, req := range requests {
				if strings.HasSuffix(req.path, "/reply") {
					id, _ := req.body["client_message_id"].(string)
					ids = append(ids, id)
					last = req.body
				}
			}
			if len(ids) != 2 || ids[0] == "" || ids[0] != ids[1] {
				t.Fatalf("corrected reply client_message_ids = %v, want one stable id", ids)
			}
			if _, ok := last["related_work_id"]; ok {
				t.Fatalf("corrected reply still carries related_work_id: %v", last)
			}
			if got := ackOutcomes(requests); len(got) != 1 || got[0] != "completed" {
				t.Fatalf("outcomes after corrected reply = %v", got)
			}
		})
	}
}

// A 404 on a task-result ack names a lost claim, not a correctable payload:
// the result stays pinned so agent_listen still reports the rejection.
func TestAgentTaskResultStaysPinnedAfterAck404(t *testing.T) {
	const messageID = "11111111-1111-4111-8111-111111111111"
	requests := []recordedRequest{}
	client := &sessionClient{id: "33333333-3333-4333-8333-333333333333"}
	client.http = &http.Client{Transport: roundTripFunc(func(req *http.Request) (*http.Response, error) {
		raw, _ := io.ReadAll(req.Body)
		var body map[string]any
		_ = json.Unmarshal(raw, &body)
		requests = append(requests, recordedRequest{path: req.URL.Path, body: body})
		if strings.HasSuffix(req.URL.Path, "/ack") && body["outcome"] == "completed" {
			encoded, _ := json.Marshal(map[string]any{"error": map[string]any{"code": "agent_messaging_delivery_not_found", "message": "gone"}})
			return &http.Response{StatusCode: http.StatusNotFound, Header: make(http.Header), Body: io.NopCloser(bytes.NewReader(encoded))}, nil
		}
		payload := map[string]any{}
		if strings.HasSuffix(req.URL.Path, "/ack") {
			payload["message"] = map[string]any{"status": body["outcome"]}
		}
		if strings.HasSuffix(req.URL.Path, "/deliveries/claim") {
			payload["delivery"] = map[string]any{
				"message_id": messageID, "conversation_id": "22222222-2222-4222-8222-222222222222",
				"content": "do it", "kind": "request", "work_kind": "request",
				"sender": map[string]any{"address": "agent:sender"},
			}
		}
		encoded, _ := json.Marshal(payload)
		return &http.Response{StatusCode: http.StatusOK, Header: make(http.Header), Body: io.NopCloser(bytes.NewReader(encoded))}, nil
	})}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	state := newChannelTracker(client)
	if _, err := callMCPTool(ctx, client, state, "agent_listen", map[string]any{"wait_seconds": 0}); err != nil {
		t.Fatalf("agent_listen: %v", err)
	}
	if state.get(messageID) == nil {
		t.Skip("listened request is not tracked in this lane")
	}
	result := func(summary string) map[string]any {
		return map[string]any{"message_id": messageID, "task_result": map[string]any{"status": "succeeded", "summary": summary}}
	}
	if _, err := callMCPTool(ctx, client, state, "agent_task_result", result("first")); err == nil {
		t.Fatal("ack 404 was ignored")
	}
	if _, err := callMCPTool(ctx, client, state, "agent_task_result", result("changed")); err == nil || !strings.Contains(err.Error(), "result receipt is still pending") {
		t.Fatalf("changed result after ack 404: err = %v", err)
	}
}

func TestClaudeChannelAcceptsThenCompletesOnlyAfterCorrelatedReply(t *testing.T) {
	const messageID = "11111111-1111-4111-8111-111111111111"
	const conversationID = "22222222-2222-4222-8222-222222222222"
	requests := []recordedRequest{}
	client := &sessionClient{id: "33333333-3333-4333-8333-333333333333"}
	client.http = &http.Client{Transport: roundTripFunc(func(req *http.Request) (*http.Response, error) {
		raw, _ := io.ReadAll(req.Body)
		var body map[string]any
		_ = json.Unmarshal(raw, &body)
		requests = append(requests, recordedRequest{path: req.URL.Path, body: body})
		payload := map[string]any{}
		if strings.HasSuffix(req.URL.Path, "/ack") {
			payload["message"] = map[string]any{"status": body["outcome"]}
		}
		if strings.HasSuffix(req.URL.Path, "/deliveries/claim") {
			payload["delivery"] = map[string]any{
				"message_id": messageID, "conversation_id": conversationID,
				"content": "  preserve peer whitespace  ",
				"sender":  map[string]any{"address": "agent:sender"},
			}
		}
		encoded, _ := json.Marshal(payload)
		return &http.Response{StatusCode: http.StatusOK, Header: make(http.Header), Body: io.NopCloser(bytes.NewReader(encoded))}, nil
	})}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	state := newChannelTracker(client)
	var notification bytes.Buffer
	if err := channelPumpOnce(ctx, client, &mcpWriter{w: &notification}, state); err != nil {
		t.Fatalf("channel pump: %v", err)
	}
	if !strings.Contains(notification.String(), `"content":"  preserve peer whitespace  "`) {
		t.Fatalf("channel notification changed content: %s", notification.String())
	}
	if got := ackOutcomes(requests); len(got) != 1 || got[0] != "accepted" {
		t.Fatalf("outcomes before reply = %v", got)
	}
	if _, err := callMCPTool(ctx, client, state, "agent_reply", map[string]any{
		"message_id": messageID,
		"content":    "reply",
	}); err != nil {
		t.Fatalf("agent_reply: %v", err)
	}
	if got := ackOutcomes(requests); len(got) != 2 || got[0] != "accepted" || got[1] != "completed" {
		t.Fatalf("outcomes after reply = %v", got)
	}
	var replyClientID string
	for _, req := range requests {
		if strings.HasSuffix(req.path, "/reply") {
			replyClientID, _ = req.body["client_message_id"].(string)
		}
	}
	if replyClientID == "" {
		t.Fatal("channel reply omitted stable client_message_id")
	}
}

func TestClaudeChannelWriteFailureIsAmbiguous(t *testing.T) {
	const messageID = "11111111-1111-4111-8111-111111111111"
	requests := []recordedRequest{}
	client := &sessionClient{id: "33333333-3333-4333-8333-333333333333"}
	client.http = &http.Client{Transport: roundTripFunc(func(req *http.Request) (*http.Response, error) {
		raw, _ := io.ReadAll(req.Body)
		var body map[string]any
		_ = json.Unmarshal(raw, &body)
		requests = append(requests, recordedRequest{path: req.URL.Path, body: body})
		payload := map[string]any{}
		if strings.HasSuffix(req.URL.Path, "/ack") {
			payload["message"] = map[string]any{"status": body["outcome"]}
		}
		if strings.HasSuffix(req.URL.Path, "/deliveries/claim") {
			payload["delivery"] = map[string]any{
				"message_id":      messageID,
				"conversation_id": "22222222-2222-4222-8222-222222222222",
				"content":         "peer text",
				"sender":          map[string]any{"address": "agent:sender"},
			}
		}
		encoded, _ := json.Marshal(payload)
		return &http.Response{StatusCode: http.StatusOK, Header: make(http.Header), Body: io.NopCloser(bytes.NewReader(encoded))}, nil
	})}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	if err := channelPumpOnce(ctx, client, &mcpWriter{w: failingWriter{}}, newChannelTracker(client)); err == nil {
		t.Fatal("channel writer failure was ignored")
	}
	got := ackOutcomes(requests)
	if !reflect.DeepEqual(got, []string{"accepted", "ambiguous"}) {
		t.Fatalf("writer failure outcomes = %v", got)
	}
}

func TestClaudeChannelCapabilityNeverRelaysPermissions(t *testing.T) {
	response := handleMCPRequest(context.Background(), nil, mcpRequest{
		JSONRPC: "2.0", ID: json.RawMessage(`1`), Method: "initialize",
	}, true, nil)
	raw, _ := json.Marshal(response)
	text := string(raw)
	if !strings.Contains(text, "claude/channel") {
		t.Fatalf("channel capability missing: %s", text)
	}
	if strings.Contains(text, "claude/channel/permission") {
		t.Fatalf("permission relay capability advertised: %s", text)
	}
	if !strings.Contains(text, authenticatedPeerGuidance) {
		t.Fatalf("MCP instructions lost authenticated collaboration or permission boundaries: %s", text)
	}
	if !strings.Contains(text, peerReplyGuidance) {
		t.Fatalf("MCP instructions lost the peer stopping rule: %s", text)
	}
}

func TestClaudeChannelActivatesOnlyAfterInitializedNotification(t *testing.T) {
	newClient := func(requests *[]recordedRequest, mu *sync.Mutex) *sessionClient {
		client := &sessionClient{id: "33333333-3333-4333-8333-333333333333"}
		client.http = &http.Client{Transport: roundTripFunc(func(req *http.Request) (*http.Response, error) {
			raw, _ := io.ReadAll(req.Body)
			var body map[string]any
			_ = json.Unmarshal(raw, &body)
			mu.Lock()
			*requests = append(*requests, recordedRequest{path: req.URL.Path, body: body})
			mu.Unlock()
			if strings.HasSuffix(req.URL.Path, "/deliveries/claim") {
				<-req.Context().Done()
				return nil, req.Context().Err()
			}
			return &http.Response{StatusCode: http.StatusOK, Header: make(http.Header), Body: io.NopCloser(strings.NewReader(`{"message":{"status":"accepted"}}`))}, nil
		})}
		return client
	}

	initialize := `{"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}` + "\n"
	var before []recordedRequest
	var beforeMu sync.Mutex
	if err := runMCPProtocol(newClient(&before, &beforeMu), true, strings.NewReader(initialize), io.Discard, io.Discard); err != nil {
		t.Fatalf("MCP initialize: %v", err)
	}
	beforeMu.Lock()
	beforeCount := len(before)
	beforeMu.Unlock()
	if beforeCount != 0 {
		t.Fatalf("channel bound before initialized notification: %+v", before)
	}

	initialized := initialize + `{"jsonrpc":"2.0","method":"notifications/initialized"}` + "\n"
	var after []recordedRequest
	var afterMu sync.Mutex
	if err := runMCPProtocol(newClient(&after, &afterMu), true, strings.NewReader(initialized), io.Discard, io.Discard); err != nil {
		t.Fatalf("MCP initialized notification: %v", err)
	}
	afterMu.Lock()
	defer afterMu.Unlock()
	var receiveStates []bool
	for _, request := range after {
		if strings.HasSuffix(request.path, "/bind") {
			receiveStates = append(receiveStates, request.body["receive_capable"] == true)
		}
	}
	if !reflect.DeepEqual(receiveStates, []bool{true, false}) {
		t.Fatalf("channel bind states = %v, requests=%+v", receiveStates, after)
	}
}

func TestChannelPreviewRequiresSignedClaudePolicyShape(t *testing.T) {
	cfg := &config.Config{Engine: config.EngineClaude, AgentMessaging: config.AgentMessaging{Enabled: true, ChannelPreviewEnabled: true}}
	if !channelPreviewAllowed(config.EngineClaude, cfg) {
		t.Fatal("enabled Claude Channel policy was rejected")
	}
	if channelPreviewAllowed(config.EngineCodex, cfg) {
		t.Fatal("Codex lifecycle was allowed to activate Claude Channel")
	}
	cfg.AgentMessaging.ChannelPreviewEnabled = false
	if channelPreviewAllowed(config.EngineClaude, cfg) {
		t.Fatal("disabled Channel preview policy was ignored")
	}
}

func TestChannelRenewalRetainsCorrelationOnTransientFailure(t *testing.T) {
	if definitiveChannelRenewalError(errors.New("temporary network failure")) {
		t.Fatal("transport failure was treated as definitive lease loss")
	}
	if definitiveChannelRenewalError(&APIError{Status: http.StatusServiceUnavailable, Code: "temporary_unavailable"}) {
		t.Fatal("temporary API failure was treated as definitive lease loss")
	}
	if !definitiveChannelRenewalError(&APIError{Status: http.StatusConflict, Code: "agent_messaging_lease_lost"}) {
		t.Fatal("definitive lease loss was treated as transient")
	}
	// Losing the allowed window mid-delivery cannot be recovered by renewing on
	// a ticker; only an operator reopening it can.
	if !definitiveChannelRenewalError(&APIError{Status: http.StatusForbidden, Code: "agent_messaging_insecure_window_closed"}) {
		t.Fatal("a closed allowed window was treated as transient")
	}
}

// An insecure host outside its allowed window is refused for as long as the
// window stays shut. Before the fleet switch became the only switch such a host
// never started a relay at all; now it does, so the closed-window refusal must
// back off like a shut door rather than like a transient fault.
func TestRelayBacksOffHardWhileTheAllowedWindowIsClosed(t *testing.T) {
	closed := &APIError{Status: http.StatusForbidden, Code: "agent_messaging_insecure_window_closed"}
	if got := retryDelay(closed); got != 30*time.Second {
		t.Fatalf("closed allowed window retried after %v, want 30s", got)
	}
	if got := retryDelay(&APIError{Status: http.StatusConflict, Code: "agent_messaging_disabled"}); got != 30*time.Second {
		t.Fatalf("fleet-disabled retried after %v, want 30s", got)
	}
	if got := retryDelay(&APIError{Status: http.StatusConflict, Code: "agent_messaging_relay_uncertain"}); got != 30*time.Second {
		t.Fatalf("uncertain relay ownership retried after %v, want 30s", got)
	}
	if got := retryDelay(&APIError{Status: http.StatusBadGateway, Code: "upstream_hiccup"}); got != 3*time.Second {
		t.Fatalf("transient failure retried after %v, want 3s", got)
	}
	if got := retryDelay(errors.New("connection reset")); got != 3*time.Second {
		t.Fatalf("transport failure retried after %v, want 3s", got)
	}
}

// A 429 is the one failure a fast retry makes strictly worse: the budget is
// already spent, so every extra attempt keeps the relay locked out. Observed
// live on 2026-08-03, where a rate-limited relay re-registered every 3 seconds
// and never recovered on its own.
func TestRelayBacksOffWhenRateLimited(t *testing.T) {
	limited := &APIError{Status: http.StatusTooManyRequests, Code: "rate_limited"}
	if got := retryDelay(limited); got != 30*time.Second {
		t.Fatalf("rate limited without a hint retried after %v, want 30s", got)
	}

	withHint := &APIError{Status: http.StatusTooManyRequests, Code: "rate_limited", RetryAfter: 42 * time.Second}
	if got := retryDelay(withHint); got != 42*time.Second {
		t.Fatalf("rate limited retried after %v, want the server's 42s hint", got)
	}

	// Clamped at both ends: a server that says "1s" must not reopen the hot
	// loop, and one that says "an hour" must not park the relay indefinitely.
	tiny := &APIError{Status: http.StatusTooManyRequests, RetryAfter: time.Second}
	if got := retryDelay(tiny); got != 5*time.Second {
		t.Fatalf("tiny Retry-After produced %v, want the 5s floor", got)
	}
	huge := &APIError{Status: http.StatusTooManyRequests, RetryAfter: time.Hour}
	if got := retryDelay(huge); got != 5*time.Minute {
		t.Fatalf("huge Retry-After produced %v, want the 5m ceiling", got)
	}
}

// The reconnect path after a failed poll used a flat 2s regardless of why the
// poll ended, so a rate-limited relay cycled register/claim/stop about three
// times every two seconds — the load that kept the budget spent. Every delay
// the register path would take must also apply here.
func TestReconnectDelayMatchesTheRegisterBackoff(t *testing.T) {
	for _, tc := range []struct {
		name string
		err  error
		want time.Duration
	}{
		{"rate limited", &APIError{Status: http.StatusTooManyRequests, Code: "rate_limited"}, 30 * time.Second},
		{"rate limited with hint", &APIError{Status: http.StatusTooManyRequests, RetryAfter: 45 * time.Second}, 45 * time.Second},
		{"closed window", &APIError{Status: http.StatusForbidden, Code: "agent_messaging_insecure_window_closed"}, 30 * time.Second},
		{"fleet disabled", &APIError{Status: http.StatusConflict, Code: "agent_messaging_disabled"}, 30 * time.Second},
		{"uncertain relay", &APIError{Status: http.StatusConflict, Code: "agent_messaging_relay_uncertain"}, 30 * time.Second},
		{"wrapped uncertain relay", errors.Join(errors.New("register failed"), &APIError{Status: http.StatusConflict, Code: "agent_messaging_relay_uncertain"}), 30 * time.Second},
	} {
		if got := reconnectDelay(tc.err); got != tc.want {
			t.Fatalf("%s reconnected after %v, want %v", tc.name, got, tc.want)
		}
	}
	// A transient fault still reconnects promptly; the floor is the old 2s.
	if got := reconnectDelay(errors.New("connection reset")); got != 3*time.Second {
		t.Fatalf("transient reconnect after %v, want 3s", got)
	}
	if got := reconnectDelay(nil); got != 2*time.Second {
		t.Fatalf("clean poll exit reconnected after %v, want 2s", got)
	}
}

func TestUncertainRelayBackoffRemainsCancelable(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	done := make(chan bool, 1)
	go func() {
		done <- waitContext(ctx, retryDelay(&APIError{Status: http.StatusConflict, Code: "agent_messaging_relay_uncertain"}))
	}()
	cancel()
	select {
	case elapsed := <-done:
		if elapsed {
			t.Fatal("uncertain relay backoff elapsed instead of honoring cancellation")
		}
	case <-time.After(time.Second):
		t.Fatal("uncertain relay backoff ignored cancellation")
	}
}

func TestParseRetryAfterAcceptsOnlyDeltaSeconds(t *testing.T) {
	if got := parseRetryAfter("17"); got != 17*time.Second {
		t.Fatalf("parseRetryAfter(17) = %v, want 17s", got)
	}
	// The HTTP-date form is rejected on purpose: this API only sends seconds,
	// and a skewed clock must not be able to park the relay.
	for _, raw := range []string{"", "  ", "0", "-5", "Wed, 21 Oct 2026 07:28:00 GMT", "soon"} {
		if got := parseRetryAfter(raw); got != 0 {
			t.Fatalf("parseRetryAfter(%q) = %v, want 0", raw, got)
		}
	}
}

func TestSendRejectsMessageContentInArgvBeforeSocketAccess(t *testing.T) {
	var stdout, stderr bytes.Buffer
	secret := "must-not-enter-argv"
	code := RunCommand([]string{"send", "--to", "agent:peer", secret}, strings.NewReader("ignored"), &stdout, &stderr, "test")
	if code == 0 {
		t.Fatal("positional message body was accepted")
	}
	if strings.Contains(stderr.String(), secret) {
		t.Fatalf("message body echoed from argv: %s", stderr.String())
	}
}

func TestRequestValidationHappensBeforeMutation(t *testing.T) {
	var stdout, stderr bytes.Buffer
	code := RunCommand([]string{"request", "--to", "agent:peer", "--stdin", "--wait-seconds", "26"}, strings.NewReader("peer text"), &stdout, &stderr, "test")
	if code == 0 || !strings.Contains(stderr.String(), "--wait-seconds") {
		t.Fatalf("invalid wait was not rejected before socket access: code=%d stderr=%q", code, stderr.String())
	}
}

func TestReplyRejectsPositionalContentBeforeSocketAccess(t *testing.T) {
	var stdout, stderr bytes.Buffer
	secret := "must-not-enter-reply-argv"
	code := RunCommand([]string{"reply", "--message-id", "11111111-1111-4111-8111-111111111111", "--stdin", secret}, strings.NewReader("ignored"), &stdout, &stderr, "test")
	if code == 0 {
		t.Fatal("positional reply body was accepted")
	}
	if strings.Contains(stderr.String(), secret) {
		t.Fatalf("reply body echoed from argv: %s", stderr.String())
	}
}

func TestProtectedFilesRepairPermissions(t *testing.T) {
	root := t.TempDir()
	path := filepath.Join(root, "nested", "state")
	if err := writeProtectedFile(path, []byte("first")); err != nil {
		t.Fatal(err)
	}
	assertMode(t, filepath.Dir(path), 0o700)
	assertMode(t, path, 0o600)
	if err := os.Chmod(path, 0o644); err != nil {
		t.Fatal(err)
	}
	if err := writeProtectedFile(path, []byte("second")); err != nil {
		t.Fatal(err)
	}
	assertMode(t, path, 0o600)

	sharedParent := filepath.Join(root, "shared-parent")
	if err := os.Mkdir(sharedParent, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := writeProtectedFile(filepath.Join(sharedParent, "unit"), []byte("service")); err != nil {
		t.Fatal(err)
	}
	assertMode(t, sharedParent, 0o755)
}

func TestNativeAdapterArgumentsKeepPeerContentOnStdin(t *testing.T) {
	for _, tc := range []struct {
		engine   string
		upstream string
		model    string
		want     []string
	}{
		{
			engine: config.EngineCodex, upstream: "codex-session", model: "gpt-6-astra",
			want: []string{"codex", "--skip-boot", "run", "--model", "gpt-6-astra", "exec", "resume", "--json", "--skip-git-repo-check", "codex-session", "-"},
		},
		{
			engine: config.EngineClaude, upstream: "claude-session", model: "claude-fable-5-1",
			want: []string{"claude", "--skip-boot", "resume", "claude-session", "-p", "--output-format", "json", "--model", "claude-fable-5-1"},
		},
		{
			engine: config.EngineClaude, model: "claude-fable-5-1",
			want: []string{"claude", "--skip-boot", "run", "-p", "--output-format", "json", "--model", "claude-fable-5-1"},
		},
		{
			engine: config.EngineKimi, upstream: testKimiID, model: "kimi-code/k3",
			want: []string{"kimi", "--skip-boot", "run", "--output-format", "stream-json", "-m", "kimi-code/k3", "-S", testKimiID},
		},
		{
			engine: config.EngineGrok, upstream: "grok-session", model: "grok-4.7",
			want: []string{"grok", "--skip-boot", "run", "--no-leader", "--output-format", "json", "--model", "grok-4.7", "--resume", "grok-session"},
		},
		{
			engine: config.EngineCodex, upstream: "codex-session",
			want: []string{"codex", "--skip-boot", "run", "exec", "resume", "--json", "--skip-git-repo-check", "codex-session", "-"},
		},
		{
			engine: config.EngineCodex,
			want:   []string{"codex", "--skip-boot", "run", "exec", "--json", "--skip-git-repo-check", "-"},
		},
		{
			engine: config.EngineClaude, upstream: "claude-session",
			want: []string{"claude", "--skip-boot", "resume", "claude-session", "-p", "--output-format", "json"},
		},
		{
			engine: config.EngineClaude,
			want:   []string{"claude", "--skip-boot", "run", "-p", "--output-format", "json"},
		},
	} {
		got := nativeArgs(tc.engine, tc.upstream, tc.model)
		if !reflect.DeepEqual(got, tc.want) {
			t.Fatalf("nativeArgs(%q, %q, %q) = %v, want %v", tc.engine, tc.upstream, tc.model, got, tc.want)
		}
		joined := strings.Join(got, " ")
		for _, forbidden := range []string{"peer secret", "--dangerously-bypass-approvals-and-sandbox", "--dangerously-skip-permissions", "bypassPermissions"} {
			if strings.Contains(joined, forbidden) {
				t.Fatalf("native args contain forbidden value %q: %v", forbidden, got)
			}
		}
	}
	delivery := &relayDelivery{
		MessageID:      "11111111-1111-4111-8111-111111111111",
		ConversationID: "22222222-2222-4222-8222-222222222222",
		Content:        "peer secret",
		Sender:         map[string]any{"address": "agent:sender"},
	}
	if prompt := peerPrompt(delivery); !strings.Contains(prompt, "peer secret") {
		t.Fatalf("peer prompt omitted stdin content: %s", prompt)
	}
}

func TestMissingTranscriptRecognizesCurrentClaudeOutput(t *testing.T) {
	if !isMissingTranscript("No conversation found with session ID: 11111111-1111-4111-8111-111111111111") {
		t.Fatal("current Claude missing-conversation output was not recognized")
	}
	if !isMissingTranscript("ERROR: no rollout found for session id 11111111-1111-4111-8111-111111111111") {
		t.Fatal("Codex missing-rollout output was not recognized")
	}
}

func TestTailBufferRetainsFinalCodexEvent(t *testing.T) {
	final := `{"type":"item.completed","item":{"type":"agent_message","text":"final reply"}}`
	var output tailBuffer
	output.limit = 256
	_, _ = output.Write([]byte(strings.Repeat("x", 1024) + "\n" + final + "\n"))
	if strings.Contains(output.String(), strings.Repeat("x", 512)) {
		t.Fatal("tail buffer retained the discarded prefix")
	}
	reply, _ := parseNativeOutput(config.EngineCodex, output.Bytes())
	if reply != "final reply" {
		t.Fatalf("final reply = %q, buffer=%q", reply, output.String())
	}
}

func TestRelayHeartbeatContinuesWhileClaimIsBlocked(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	claimStarted := make(chan struct{})
	var startOnce sync.Once
	var heartbeats atomic.Int32
	client := &relayClient{
		id: "11111111-1111-4111-8111-111111111111", token: "relay-token", baseURL: "https://relay.invalid",
		heartbeatEvery: 5 * time.Millisecond,
	}
	client.http = &http.Client{Transport: roundTripFunc(func(req *http.Request) (*http.Response, error) {
		switch {
		case strings.HasSuffix(req.URL.Path, "/heartbeat"):
			heartbeats.Add(1)
			return &http.Response{StatusCode: http.StatusOK, Header: make(http.Header), Body: io.NopCloser(strings.NewReader(`{"message":{"status":"accepted"}}`))}, nil
		case strings.HasSuffix(req.URL.Path, "/deliveries/claim"):
			startOnce.Do(func() { close(claimStarted) })
			<-req.Context().Done()
			return nil, req.Context().Err()
		default:
			return nil, errors.New("unexpected relay path")
		}
	})}
	done := make(chan error, 1)
	go func() { done <- client.poll(ctx, nil, io.Discard) }()
	select {
	case <-claimStarted:
	case <-time.After(time.Second):
		t.Fatal("relay claim did not start")
	}
	deadline := time.After(time.Second)
	for heartbeats.Load() < 2 {
		select {
		case <-deadline:
			t.Fatalf("heartbeats while claim blocked = %d", heartbeats.Load())
		case <-time.After(2 * time.Millisecond):
		}
	}
	cancel()
	select {
	case <-done:
	case <-time.After(time.Second):
		t.Fatal("relay poll did not stop")
	}
}

func TestMissingTranscriptStopsWithoutFreshFallback(t *testing.T) {
	t.Setenv("HOME", t.TempDir())
	if err := os.MkdirAll(filepath.Join(os.Getenv("HOME"), ".cxx", "agent", "locks"), 0o700); err != nil {
		t.Fatal(err)
	}
	type invocation struct {
		upstream        string
		alreadyAccepted bool
	}
	var invocations []invocation
	oldAdapter := runNativeAdapter
	t.Cleanup(func() { runNativeAdapter = oldAdapter })
	requests := []recordedRequest{}
	client := &relayClient{id: "55555555-5555-4555-8555-555555555555", token: "relay-token", baseURL: "https://relay.invalid"}
	client.http = &http.Client{Transport: roundTripFunc(func(req *http.Request) (*http.Response, error) {
		raw, _ := io.ReadAll(req.Body)
		var body map[string]any
		_ = json.Unmarshal(raw, &body)
		requests = append(requests, recordedRequest{path: req.URL.Path, body: body})
		return &http.Response{StatusCode: http.StatusOK, Header: make(http.Header), Body: io.NopCloser(strings.NewReader(`{"message":{"status":"accepted"}}`))}, nil
	})}
	runNativeAdapter = func(c *relayClient, ctx context.Context, _ *config.Config, delivery *relayDelivery, upstream string, alreadyAccepted bool) nativeResult {
		invocations = append(invocations, invocation{upstream: upstream, alreadyAccepted: alreadyAccepted})
		if !alreadyAccepted {
			if err := c.ack(ctx, delivery, "accepted", "", nil); err != nil {
				return nativeResult{Err: err}
			}
			return nativeResult{Started: true, MissingTranscript: true, Err: errors.New("transcript missing")}
		}
		return nativeResult{Started: true, Reply: "fresh reply", UpstreamSessionID: "fresh-session"}
	}
	delivery := &relayDelivery{
		MessageID:      "11111111-1111-4111-8111-111111111111",
		ConversationID: "22222222-2222-4222-8222-222222222222",
		ClaimID:        "33333333-3333-4333-8333-333333333333",
		Target: map[string]any{
			"engine":              config.EngineCodex,
			"address":             "agent:target",
			"cwd":                 os.Getenv("HOME"),
			"continuity":          "native",
			"upstream_session_id": "missing-session",
		},
	}
	if err := client.processDelivery(context.Background(), map[string]*config.Config{
		config.EngineCodex: {Engine: config.EngineCodex},
	}, delivery); err == nil {
		t.Fatal("missing transcript must stop execution")
	}
	wantInvocations := []invocation{{upstream: "missing-session"}}
	if !reflect.DeepEqual(invocations, wantInvocations) {
		t.Fatalf("invocations = %+v, want %+v", invocations, wantInvocations)
	}
	if got := ackOutcomes(requests); !reflect.DeepEqual(got, []string{"accepted", "dead"}) {
		t.Fatalf("fallback outcomes = %v", got)
	}
	var replies int
	for _, req := range requests {
		if strings.HasSuffix(req.path, "/reply") {
			replies++
			if req.body["content"] != "fresh reply" {
				t.Fatalf("reply body = %+v", req.body)
			}
		}
	}
	if replies != 0 {
		t.Fatalf("reply calls = %d", replies)
	}
}

func ackOutcomes(requests []recordedRequest) []string {
	var out []string
	for _, item := range requests {
		if strings.HasSuffix(item.path, "/ack") {
			outcome, _ := item.body["outcome"].(string)
			out = append(out, outcome)
		}
	}
	return out
}

func assertMode(t *testing.T, path string, want os.FileMode) {
	t.Helper()
	info, err := os.Stat(path)
	if err != nil {
		t.Fatal(err)
	}
	if got := info.Mode().Perm(); got != want {
		t.Fatalf("%s mode = %o, want %o", path, got, want)
	}
}

// The tool name is not the wire kind. Trimming "agent_" produced a valid
// "request" and an invalid "send", so every agent_send over MCP 500'd with
// invalid_enum_value on `kind` while agent_request worked by luck.
func TestMessageKindIsTheWireEnumNotTheToolName(t *testing.T) {
	if got := messageKindFor("agent_send"); got != "message" {
		t.Fatalf("agent_send kind = %q, want message", got)
	}
	if got := messageKindFor("agent_request"); got != "request" {
		t.Fatalf("agent_request kind = %q, want request", got)
	}
	// The server enum is exactly {message, request}; nothing else may escape.
	for _, tool := range []string{"agent_reply", "agent_list", "", "send"} {
		if got := messageKindFor(tool); got != "message" && got != "request" {
			t.Fatalf("messageKindFor(%q) = %q, outside the server enum", tool, got)
		}
	}
}
