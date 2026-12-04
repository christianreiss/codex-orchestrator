package agentbus

import (
	"bytes"
	"encoding/json"
	"io"
	"net"
	"net/http"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
)

// kimiBroker is a fake portal broker socket that records activity events.
func kimiBroker(t *testing.T, pending *atomic.Value) (events func() []string) {
	t.Helper()
	socket := filepath.Join(socketFixtureDir(t), "broker.sock")
	listener, err := net.Listen("unix", socket)
	if err != nil {
		t.Fatal(err)
	}
	var mu sync.Mutex
	var seen []string
	server := &http.Server{Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch filepath.Base(r.URL.Path) {
		case "native":
			_, _ = io.WriteString(w, "{}")
		case "activity-hook":
			var body struct {
				Event string `json:"event"`
			}
			_ = json.NewDecoder(r.Body).Decode(&body)
			mu.Lock()
			seen = append(seen, body.Event)
			mu.Unlock()
			_, _ = io.WriteString(w, "{}")
		case "mailbox":
			_, _ = io.WriteString(w, pending.Load().(string))
		default:
			w.WriteHeader(400)
		}
	})}
	go server.Serve(listener)
	t.Cleanup(func() { server.Close() })
	t.Setenv(envSocket, socket)
	return func() []string {
		mu.Lock()
		defer mu.Unlock()
		return append([]string(nil), seen...)
	}
}

// A Stop the ring blocks continues the turn: it must not report the turn as
// idle, or an account-switch restart could stop kimi-code mid-continuation.
func TestKimiStopReportsIdleOnlyWhenTheTurnEnds(t *testing.T) {
	t.Setenv("HOME", t.TempDir())
	t.Setenv("CXX_AGENT_PORTAL_ENGINE", "kimi")
	t.Setenv(envSessionID, "kimi-stop-order")
	var pending atomic.Value
	pending.Store(`{"pending":[{"message_id":"peer-pending","kind":"message","from":{"alias":"Peer","engine":"kimi"}}]}`)
	events := kimiBroker(t, &pending)
	payload := `{"hook_event_name":"Stop","session_id":"` + testKimiID + `"}`
	var out, diag bytes.Buffer
	if code := RunCommand([]string{"poll", "--hook", "Stop", "--dialect", "kimi"}, strings.NewReader(payload), &out, &diag, "test"); code != 2 {
		t.Fatal("pending message did not block the Stop", code, diag.String())
	}
	if got := events(); len(got) != 0 {
		t.Fatalf("a blocking Stop reported %v", got)
	}
	pending.Store(`{"pending":[]}`)
	out.Reset()
	diag.Reset()
	if code := RunCommand([]string{"poll", "--hook", "Stop", "--dialect", "kimi"}, strings.NewReader(payload), &out, &diag, "test"); code != 0 || out.Len() != 0 || diag.Len() != 0 {
		t.Fatal(code, out.String(), diag.String())
	}
	if got := events(); len(got) != 1 || got[0] != hookEventStop {
		t.Fatalf("the turn-ending Stop reported %v", got)
	}
}

// Kimi 2.9.0 calls Stop after a Stop continuation turn with stop_hook_active
// true and ignores its block. That Stop must not spend the ring: no output,
// exit 0, idle reported, and the message still rings at the next real Stop.
func TestKimiContinuationStopKeepsTheRingAndReportsIdle(t *testing.T) {
	t.Setenv("HOME", t.TempDir())
	t.Setenv("CXX_AGENT_PORTAL_ENGINE", "kimi")
	t.Setenv(envSessionID, "kimi-stop-continuation")
	var pending atomic.Value
	pending.Store(`{"pending":[{"message_id":"peer-pending","kind":"message","from":{"alias":"Peer","engine":"kimi"}}]}`)
	events := kimiBroker(t, &pending)
	poll := func(payload string) (int, string, string) {
		var out, diag bytes.Buffer
		code := RunCommand([]string{"poll", "--hook", "Stop", "--dialect", "kimi"}, strings.NewReader(payload), &out, &diag, "test")
		return code, out.String(), diag.String()
	}
	continuation := `{"hook_event_name":"Stop","session_id":"` + testKimiID + `","stop_hook_active":true}`
	if code, out, diag := poll(continuation); code != 0 || out != "" || diag != "" {
		t.Fatal("continuation Stop rang", code, out, diag)
	}
	if got := events(); len(got) != 1 || got[0] != hookEventStop {
		t.Fatalf("continuation Stop reported %v", got)
	}
	// Only a real boolean marks a continuation; anything else rings as before.
	for _, step := range []struct{ marker, id string }{{`false`, "peer-pending"}, {`"true"`, "peer-next"}} {
		pending.Store(`{"pending":[{"message_id":"` + step.id + `","kind":"message","from":{"alias":"Peer","engine":"kimi"}}]}`)
		payload := `{"hook_event_name":"Stop","session_id":"` + testKimiID + `","stop_hook_active":` + step.marker + `}`
		if code, _, diag := poll(payload); code != 2 || !strings.Contains(diag, step.id) {
			t.Fatal("Stop did not ring", step.marker, code, diag)
		}
	}
	if got := events(); len(got) != 1 {
		t.Fatalf("a blocking Stop reported %v", got)
	}
}

// The prompt hook carries a switch notice even when the mailbox is empty.
func TestKimiPromptShowsSwitchNoticeWithEmptyMailbox(t *testing.T) {
	t.Setenv("HOME", t.TempDir())
	t.Setenv("CXX_AGENT_PORTAL_ENGINE", "kimi")
	t.Setenv(envSessionID, "kimi-switch-notice")
	var pending atomic.Value
	pending.Store(`{"pending":[]}`)
	events := kimiBroker(t, &pending)
	publishTestNotice(t, "kimi")
	payload := `{"hook_event_name":"UserPromptSubmit","session_id":"` + testKimiID + `","prompt":[{"type":"text","text":"next"}]}`
	var out, diag bytes.Buffer
	if code := RunCommand([]string{"poll", "--hook", hookEventPrompt, "--dialect", "kimi"}, strings.NewReader(payload), &out, &diag, "test"); code != 0 || diag.Len() != 0 {
		t.Fatal(code, diag.String())
	}
	if !strings.Contains(out.String(), "Kimi Code credentials were updated") {
		t.Fatalf("notice missing: %q", out.String())
	}
	if got := events(); len(got) != 1 || got[0] != hookEventPrompt {
		t.Fatalf("prompt reported %v", got)
	}
	out.Reset()
	if code := RunCommand([]string{"poll", "--hook", hookEventPrompt, "--dialect", "kimi"}, strings.NewReader(payload), &out, &diag, "test"); code != 0 || out.Len() != 0 {
		t.Fatal("notice repeated", code, out.String())
	}
}

func TestKimiStopFailureQuotaDialect(t *testing.T) {
	t.Setenv("CXX_AGENT_PORTAL_ENGINE", "kimi")
	for _, tc := range []struct {
		v       map[string]any
		failure string
		quota   bool
	}{
		// kimi-code 2.5.3: HTTP 429 exceeded_current_quota_error.
		{map[string]any{"hook_event_name": "StopFailure", "error_type": "APIProviderQuotaExhaustedError", "error_message": "You exceeded your current quota"}, "capacity", true},
		{map[string]any{"hookEventName": "StopFailure", "errorType": "APIProviderQuotaExhaustedError"}, "capacity", true},
		{map[string]any{"hook_event_name": "StopFailure", "error_type": "APIProviderRateLimitError", "error_message": "quota"}, "capacity", false},
		{map[string]any{"hook_event_name": "StopFailure", "error_type": "APIProviderOverloadedError"}, "capacity", false},
		{map[string]any{"hook_event_name": "StopFailure", "error_type": "APIConnectionError", "error_message": "usage limit"}, "", false},
		{map[string]any{"hook_event_name": "StopFailure", "error_type": "APIProviderQuotaExhaustedError", "subagent_type": "helper"}, "", false},
	} {
		if got := watchdogHookFailure(tc.v); got != tc.failure {
			t.Errorf("%v failure %q want %q", tc.v, got, tc.failure)
		}
		if got := watchdogHookQuotaLimit(tc.v); got != tc.quota {
			t.Errorf("%v quota %v want %v", tc.v, got, tc.quota)
		}
	}
	// Another engine's StopFailure keeps its own classifier.
	t.Setenv("CXX_AGENT_PORTAL_ENGINE", "claude")
	if got := watchdogHookFailure(map[string]any{"hook_event_name": "StopFailure", "error": "rate_limit", "error_type": "APIProviderQuotaExhaustedError"}); got != "capacity" {
		t.Fatal(got)
	}
}

// The rendered StopFailure hook (`agent watchdog-event`) posts a Kimi quota
// failure with quota_limit and the native session the server matches.
func TestKimiStopFailureReportsQuotaLimitToTheWatchdog(t *testing.T) {
	var paths []string
	var body map[string]any
	commandBroker(t, func(w http.ResponseWriter, r *http.Request) {
		paths = append(paths, r.URL.Path)
		_ = json.NewDecoder(r.Body).Decode(&body)
		_, _ = io.WriteString(w, `{}`)
	})
	t.Setenv("CXX_AGENT_PORTAL_ENGINE", "kimi")
	// kimi-code 2.5.3 hook payload: camelCase fields converted to snake_case.
	raw := `{"hook_event_name":"StopFailure","session_id":"` + testKimiID + `","cwd":"/srv","error_type":"APIProviderQuotaExhaustedError","error_message":"429 exceeded_current_quota_error"}`
	if err := reportWatchdogEvent(strings.NewReader(raw)); err != nil {
		t.Fatal(err)
	}
	if len(paths) != 1 || body["failure"] != "capacity" || body["quota_limit"] != true || body["native_session_id"] != testKimiID {
		t.Fatalf("paths=%v body=%v", paths, body)
	}
	if _, sent := body["retry_not_before"]; sent {
		t.Fatal("Kimi names no reset", body)
	}
	body, paths = nil, nil
	if err := reportWatchdogEvent(strings.NewReader(`{"hook_event_name":"StopFailure","session_id":"` + testKimiID + `","error_type":"APIProviderRateLimitError"}`)); err != nil {
		t.Fatal(err)
	}
	if body["failure"] != "capacity" || body["quota_limit"] != nil {
		t.Fatalf("a rate limit marked the account: %v", body)
	}
	body, paths = nil, nil
	if err := reportWatchdogEvent(strings.NewReader(`{"hook_event_name":"StopFailure","session_id":"` + testKimiID + `","error_type":"APIConnectionError"}`)); err != nil || len(paths) != 0 {
		t.Fatal("an unrelated Kimi failure reached the watchdog", paths, err)
	}
}
