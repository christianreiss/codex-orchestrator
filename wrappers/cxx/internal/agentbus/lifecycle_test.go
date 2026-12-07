package agentbus

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

func TestClaudeWriterConflictHookDecisions(t *testing.T) {
	for _, tc := range []struct {
		event  string
		status int
		code   string
	}{
		{"SessionStart", 409, "native_session_busy"},
		{"UserPromptSubmit", 409, "native_session_busy"},
		{"PreToolUse", 409, "native_session_busy"},
		{"UserPromptSubmit", 409, "activity_hook_stale"},
		{"UserPromptSubmit", 503, "native_writer_unavailable"},
		{"PreToolUse", 503, "broker_unavailable"},
		{"UserPromptSubmit", 200, ""},
	} {
		t.Run(tc.event+"/"+tc.code, func(t *testing.T) {
			t.Setenv("CXX_AGENT_PORTAL_ENGINE", "claude")
			commandBroker(t, func(w http.ResponseWriter, r *http.Request) {
				w.WriteHeader(tc.status)
				_ = json.NewEncoder(w).Encode(map[string]string{"code": tc.code})
			})
			cmd := "activity-event"
			if tc.event == "SessionStart" {
				cmd = "native-session"
			}
			agentID := ""
			if tc.event == "PreToolUse" {
				agentID = "child"
			}
			in := fmt.Sprintf(`{"session_id":"fixture","hook_event_name":%q,"source":"resume","agent_id":%q}`, tc.event, agentID)
			var out, stderr strings.Builder
			if exit := RunCommand([]string{cmd}, strings.NewReader(in), &out, &stderr, "test"); exit != 0 {
				t.Fatalf("exit %d: %s", exit, stderr.String())
			}
			if tc.code != "native_session_busy" {
				if out.Len() != 0 {
					t.Fatalf("ordinary hook changed the turn: %s", out.String())
				}
				return
			}
			var result struct {
				SystemMessage      string
				Decision           string
				Reason             string
				HookSpecificOutput struct {
					HookEventName, PermissionDecision, PermissionDecisionReason string
				}
			}
			if err := json.Unmarshal([]byte(out.String()), &result); err != nil {
				t.Fatal(err)
			}
			switch tc.event {
			case "SessionStart":
				if !strings.Contains(result.SystemMessage, "Another managed session") {
					t.Fatal("missing picker warning", result)
				}
			case "UserPromptSubmit":
				if result.Decision != "block" || result.Reason == "" {
					t.Fatal("prompt was not refused", result)
				}
			case "PreToolUse":
				decision := result.HookSpecificOutput
				if decision.HookEventName != tc.event || decision.PermissionDecision != "deny" || decision.PermissionDecisionReason == "" {
					t.Fatal("tool call was not refused", result)
				}
			}
		})
	}
}

func TestOversizedClaudeWorkHookStillChecksThePendingWriter(t *testing.T) {
	const event = "UserPromptSubmit"
	commandBroker(t, func(w http.ResponseWriter, r *http.Request) {
		body, err := io.ReadAll(r.Body)
		if err != nil || len(body) > 256 || !strings.Contains(string(body), `"event":"UserPromptSubmit"`) {
			t.Errorf("expected a metadata-only writer check, got %d bytes: %v", len(body), err)
		}
		w.WriteHeader(http.StatusConflict)
		_, _ = io.WriteString(w, `{"code":"native_session_busy"}`)
	})
	input := `{"prompt":"` + strings.Repeat("x", 1<<20) + `","hook_event_name":"UserPromptSubmit","session_id":"fixture"}`
	var out strings.Builder
	if code := RunCommand([]string{"activity-event", event}, strings.NewReader(input), &out, io.Discard, "test"); code != 0 || !strings.Contains(out.String(), `"decision":"block"`) {
		t.Fatalf("oversized prompt bypassed the writer: %d %s", code, out.String())
	}
}

func TestNativeSessionHookDecodesBothEngineSpellings(t *testing.T) {
	for _, payload := range []string{
		`{"session_id":"native-session"}`,
		`{"sessionId":"native-session"}`,
		`{"session_id":"native-session","sessionId":"other-session"}`,
	} {
		t.Run(payload, func(t *testing.T) {
			socket := filepath.Join(socketFixtureDir(t), "broker.sock")
			listener, err := net.Listen("unix", socket)
			if err != nil {
				t.Fatal(err)
			}
			server := &http.Server{Handler: http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
				var body map[string]string
				if err := json.NewDecoder(req.Body).Decode(&body); err != nil {
					t.Error(err)
				}
				// Claude's SessionStart also reports the idle prompt, after the identity.
				if req.URL.Path == "/host/agent-sessions/session/receiver/activity-hook" && body["event"] == "SessionStart" && body["native_session_id"] == "native-session" {
					_, _ = io.WriteString(w, `{}`)
					return
				}
				if req.URL.Path != "/host/agent-sessions/session/receiver/native" || body["native_session_id"] != "native-session" {
					t.Errorf("unexpected native identity: %s %v", req.URL.Path, body)
				}
				_, _ = io.WriteString(w, `{}`)
			})}
			t.Cleanup(func() { _ = server.Close() })
			go func() { _ = server.Serve(listener) }()
			t.Setenv(envSocket, socket)
			t.Setenv(envSessionID, "session")
			var out strings.Builder
			if err := reportNativeSession(strings.NewReader(payload), &out); err != nil {
				t.Fatal(err)
			}
			if out.Len() != 0 {
				t.Fatalf("a plain start must leave the native prompt unchanged: %q", out.String())
			}
		})
	}
}

func TestNativeSessionHookAnchorsAnActiveRoleAfterCompaction(t *testing.T) {
	for _, tc := range []struct {
		payload string
		role    string
		want    bool
	}{
		{`{"session_id":"native-session","source":"compact"}`, `{"active":true,"role":{"slug":"design","display_name":"Design-Agent","version":3,"sha":"0123456789abcdef","version_state":"published"}}`, true},
		{`{"session_id":"native-session","source":"resume"}`, `{"active":true,"role":{"slug":"design","display_name":"Design-Agent","version":3,"sha":"0123456789abcdef","version_state":"withdrawn"}}`, true},
		{`{"session_id":"native-session","source":"startup"}`, `{"active":true,"role":{"slug":"design","version":3}}`, false},
		{`{"session_id":"native-session","source":"compact"}`, `{"active":null}`, false},
		{`{"sessionId":"native-session","source":"compact"}`, `{"active":true,"role":{"slug":"design","version":3}}`, false},
	} {
		t.Run(tc.payload+tc.role, func(t *testing.T) {
			socket := filepath.Join(socketFixtureDir(t), "broker.sock")
			listener, err := net.Listen("unix", socket)
			if err != nil {
				t.Fatal(err)
			}
			server := &http.Server{Handler: http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
				if strings.HasSuffix(req.URL.Path, "/agent-messaging/roles/current") {
					_, _ = io.WriteString(w, tc.role)
					return
				}
				_, _ = io.WriteString(w, `{}`)
			})}
			t.Cleanup(func() { _ = server.Close() })
			go func() { _ = server.Serve(listener) }()
			t.Setenv(envSocket, socket)
			t.Setenv(envSessionID, "session")
			var out strings.Builder
			if err := reportNativeSession(strings.NewReader(tc.payload), &out); err != nil {
				t.Fatal(err)
			}
			if !tc.want {
				if out.Len() != 0 {
					t.Fatalf("unexpected anchor: %q", out.String())
				}
				return
			}
			var hook struct {
				Output struct {
					Event   string `json:"hookEventName"`
					Context string `json:"additionalContext"`
				} `json:"hookSpecificOutput"`
			}
			if err := json.Unmarshal([]byte(out.String()), &hook); err != nil {
				t.Fatal(err)
			}
			if hook.Output.Event != "SessionStart" || !strings.HasPrefix(hook.Output.Context, "ROLE/1 role=design version=3 sha=0123456789ab\n") || !strings.Contains(hook.Output.Context, "agent_role_current {include_core:true}") {
				t.Fatalf("unexpected anchor: %+v", hook.Output)
			}
			if strings.Contains(tc.role, "withdrawn") != strings.Contains(hook.Output.Context, "withdrawn") {
				t.Fatalf("withdrawn state not carried: %q", hook.Output.Context)
			}
		})
	}
}

func TestRequestWaitFailurePreservesDurableSend(t *testing.T) {
	client := &sessionClient{id: "session", http: &http.Client{Transport: roundTripFunc(func(req *http.Request) (*http.Response, error) {
		status, body := 200, `{"created":true,"message":{"id":"message","conversation_id":"conversation","sequence":1}}`
		if strings.HasSuffix(req.URL.Path, "/wait") {
			status, body = 503, `{"message":"temporary outage"}`
		}
		return &http.Response{StatusCode: status, Header: make(http.Header), Body: io.NopCloser(strings.NewReader(body))}, nil
	})}}
	out, err := callMCPTool(context.Background(), client, newChannelTracker(client), "agent_request", map[string]any{"to": "peer", "content": "check fixture", "wait_seconds": 0})
	if err != nil {
		t.Fatalf("a wait failure hides an already accepted send: %v", err)
	}
	sent, _ := out["sent"].(map[string]any)
	message, _ := sent["message"].(map[string]any)
	if message["id"] != "message" || out["wait_error"] == nil {
		t.Fatalf("lost retry context: %v", out)
	}
}

func TestDirectSendRetainsCallerRetryID(t *testing.T) {
	const id = "d8e3b755-727f-4661-98cf-7d927bec37fe"
	var ids []string
	client := &sessionClient{id: "session", http: &http.Client{Transport: roundTripFunc(func(req *http.Request) (*http.Response, error) {
		var body map[string]any
		_ = json.NewDecoder(req.Body).Decode(&body)
		if strings.HasSuffix(req.URL.Path, "/send") {
			ids = append(ids, stringArg(body, "client_message_id"))
		}
		return &http.Response{StatusCode: 200, Header: make(http.Header), Body: io.NopCloser(strings.NewReader(`{"message":{"id":"message","conversation_id":"conversation","sequence":1}}`))}, nil
	})}}
	for _, name := range []string{"agent_send", "agent_request"} {
		if _, err := callMCPTool(context.Background(), client, newChannelTracker(client), name, map[string]any{"to": "peer", "content": "check fixture", "client_message_id": id, "wait_seconds": 0}); err != nil {
			t.Fatal(err)
		}
	}
	if len(ids) != 2 || ids[0] != id || ids[1] != id {
		t.Fatalf("retry IDs changed: %v", ids)
	}
}

func TestCompletionStorageKeepsTheAcceptedLeaseAlive(t *testing.T) {
	var renewed atomic.Int32
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	client := &relayClient{id: "relay", baseURL: "https://fixture.invalid", completionRenewEvery: time.Millisecond}
	client.http = &http.Client{Transport: roundTripFunc(func(req *http.Request) (*http.Response, error) {
		if strings.HasSuffix(req.URL.Path, "/renew") {
			renewed.Add(1)
		} else {
			// Result storage is slow after the native child has already exited.
			select {
			case <-time.After(25 * time.Millisecond):
			case <-req.Context().Done():
				return nil, req.Context().Err()
			}
			if renewed.Load() == 0 {
				t.Error("completion storage abandoned its delivery lease")
			}
		}
		return &http.Response{StatusCode: 200, Header: make(http.Header), Body: io.NopCloser(strings.NewReader(`{}`))}, nil
	})}
	delivery := &relayDelivery{MessageID: "message", ClaimID: "claim", WorkKind: "request"}
	if err := client.completeTask(ctx, delivery, &taskResult{Status: "succeeded", Summary: "fixture passed"}, &nativeResult{}); err != nil {
		t.Fatal(err)
	}
}

func TestClaudeProvesItsPipesBeforeAdvertisingReadiness(t *testing.T) {
	t.Setenv("CXX_AGENT_PORTAL_ENGINE", "claude")
	var delivered atomic.Int32
	var pinged atomic.Bool
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	r := &autoReceiver{}
	r.output = &mcpWriter{w: lifecycleWriter(func(data []byte) (int, error) {
		n, err := (receiverHealthWriter{r: r, deliveries: &delivered}).Write(data)
		if err == nil && strings.Contains(string(data), `"method":"ping"`) {
			pinged.Store(true)
		}
		return n, err
	})}
	client := &sessionClient{id: "session", http: &http.Client{Transport: roundTripFunc(func(req *http.Request) (*http.Response, error) {
		body := `{"native_session_id":"native"}`
		if strings.HasSuffix(req.URL.Path, "/register") {
			r.mu.Lock()
			proved := pinged.Load() && r.pendingPing == "" && !r.lastPong.IsZero()
			r.mu.Unlock()
			if !proved {
				t.Error("receiver registered before a successful current ping")
			}
			cancel()
		}
		return &http.Response{StatusCode: 200, Header: make(http.Header), Body: io.NopCloser(strings.NewReader(body))}, nil
	})}}
	r.client, r.tracker = client, newChannelTracker(client)
	_ = r.connection(ctx)
	if delivered.Load() != 0 {
		t.Fatal("health used a model turn")
	}
}

type lifecycleWriter func([]byte) (int, error)

func (w lifecycleWriter) Write(data []byte) (int, error) { return w(data) }

func TestWrongReplyToolNamesTheOwnedDeliverySource(t *testing.T) {
	client := &sessionClient{id: "session", http: &http.Client{Transport: roundTripFunc(func(req *http.Request) (*http.Response, error) {
		t.Fatal("misrouted reply must not be sent to either API")
		return nil, io.ErrUnexpectedEOF
	})}}
	tracker := newChannelTracker(client)
	tracker.items["peer"] = &channelPending{claimID: "claim"}
	tracker.receiver = &autoReceiver{client: client, tracker: tracker, pendingPortal: map[string]any{"message_id": "portal"}}
	for _, tc := range []struct{ tool, id, hint string }{
		{"agent_receiver_reply", "peer", "call agent_reply"},
		{"agent_reply", "portal", "call agent_receiver_reply"},
		{"agent_task_result", "portal", "call agent_receiver_reply"},
	} {
		_, err := callMCPTool(context.Background(), client, tracker, tc.tool, map[string]any{"message_id": tc.id, "content": "fixture"})
		if err == nil || !strings.Contains(err.Error(), tc.hint) {
			t.Fatalf("%s: missing recovery guidance: %v", tc.tool, err)
		}
	}
}

func TestLostCompletionResponseStillConfirmsAfterTerminalRenewal(t *testing.T) {
	var stored atomic.Int32
	var renewals atomic.Int32
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	client := &relayClient{id: "relay", baseURL: "https://fixture.invalid", completionRenewEvery: time.Millisecond}
	client.http = &http.Client{Transport: roundTripFunc(func(req *http.Request) (*http.Response, error) {
		status, body := 200, `{}`
		if strings.HasSuffix(req.URL.Path, "/renew") {
			renewals.Add(1)
			status, body = 409, `{"code":"agent_messaging_lease_lost","message":"already completed"}`
		} else if stored.Add(1) == 1 {
			time.Sleep(25 * time.Millisecond)
			return nil, io.ErrUnexpectedEOF
		}
		return &http.Response{StatusCode: status, Header: make(http.Header), Body: io.NopCloser(strings.NewReader(body))}, nil
	})}
	if err := client.completeTask(ctx, &relayDelivery{MessageID: "message", ClaimID: "claim", WorkKind: "request"}, &taskResult{Status: "succeeded", Summary: "done"}, &nativeResult{}); err != nil {
		t.Fatal(err)
	}
	if stored.Load() != 2 || renewals.Load() == 0 {
		t.Fatalf("storage=%d renewals=%d", stored.Load(), renewals.Load())
	}
}
