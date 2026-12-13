package agentbus

import (
	"context"
	"encoding/json"
	"io"
	"net"
	"net/http"
	"path/filepath"
	"strings"
	"testing"
)

// Grok classifies every 429 and every 503/529 as `rate_limit`; only the
// credit wording marks the account (multi-account phase 2, P10 unverified).
func TestGrokCreditExhaustionIsTheOnlyGrokAccountLimit(t *testing.T) {
	t.Setenv("CXX_AGENT_PORTAL_ENGINE", "grok")
	for _, tc := range []struct {
		name  string
		v     map[string]any
		quota bool
	}{
		{"credits fixture", map[string]any{"hookEventName": "StopFailure", "error": "rate_limit", "errorDetails": `{"code":429,"error":"You ran out of credits. [WKE=personal-team-blocked:spending-limit]"}`}, true},
		{"credits in the message", map[string]any{"hook_event_name": "StopFailure", "error": "rate_limit", "lastAssistantMessage": "You are out of credits for this billing period."}, true},
		{"spending limit slug", map[string]any{"hookEventName": "StopFailure", "error": "rate_limit", "errorDetails": "blocked: spending-limit"}, true},
		{"usage limit", map[string]any{"hookEventName": "StopFailure", "error": "rate_limit", "errorDetails": "Usage limit reached for your plan"}, true},
		{"plain throttling", map[string]any{"hookEventName": "StopFailure", "error": "rate_limit", "errorDetails": "429 Too Many Requests: rate limit exceeded"}, false},
		{"bare rate limit", map[string]any{"hookEventName": "StopFailure", "error": "rate_limit"}, false},
		{"capacity 503", map[string]any{"hookEventName": "StopFailure", "error": "rate_limit", "errorDetails": "503 model at capacity, out of credits never"}, false},
		{"overloaded 529", map[string]any{"hookEventName": "StopFailure", "error": "rate_limit", "errorDetails": "529 overloaded"}, false},
		{"credit text without the class", map[string]any{"hookEventName": "StopFailure", "error": "unknown", "errorDetails": "You ran out of credits."}, false},
		{"subagent", map[string]any{"hookEventName": "StopFailure", "error": "rate_limit", "subagentType": "explore", "errorDetails": "You ran out of credits."}, false},
		{"cancelled", map[string]any{"hookEventName": "StopCancelled", "reason": "no_progress", "lastAssistantMessage": "out of credits"}, false},
	} {
		if got := watchdogHookQuotaLimit(tc.v); got != tc.quota {
			t.Errorf("%s: quota limit %v, want %v", tc.name, got, tc.quota)
		}
	}
	// Claude does not read Grok's wording.
	t.Setenv("CXX_AGENT_PORTAL_ENGINE", "claude")
	if watchdogHookQuotaLimit(map[string]any{"hookEventName": "StopFailure", "error": "unknown", "errorDetails": "You ran out of credits."}) {
		t.Fatal("Grok wording counted for Claude")
	}
}

func TestGrokCreditExhaustionReachesTheServerAsAQuotaLimit(t *testing.T) {
	var body map[string]any
	commandBroker(t, func(w http.ResponseWriter, r *http.Request) {
		json.NewDecoder(r.Body).Decode(&body)
		io.WriteString(w, `{}`)
	})
	t.Setenv("CXX_AGENT_PORTAL_ENGINE", "grok")
	raw, _ := json.Marshal(map[string]any{"hookEventName": "StopFailure", "error": "rate_limit", "sessionId": "native",
		"errorDetails": "You ran out of credits. [WKE=personal-team-blocked:spending-limit]"})
	if err := reportWatchdogEvent(strings.NewReader(string(raw))); err != nil {
		t.Fatal(err)
	}
	if body["failure"] != "capacity" || body["quota_limit"] != true {
		t.Fatalf("observation=%v", body)
	}
	if strings.Contains(string(mustJSON(body)), "credits") {
		t.Fatal("provider wording left the hook")
	}
}

func mustJSON(v any) []byte { raw, _ := json.Marshal(v); return raw }

func TestGrokLeaderIdleReadsTheWholeRoster(t *testing.T) {
	for _, tc := range []struct {
		name     string
		sessions []map[string]any
		idle     bool
	}{
		{"empty", nil, true},
		{"all idle", []map[string]any{{"sessionId": "a", "resident": true, "activity": "idle"}, {"sessionId": "b", "sessionKind": "subagent", "resident": true, "activity": "idle"}}, true},
		{"subagent working", []map[string]any{{"sessionId": "a", "resident": true, "activity": "idle"}, {"sessionId": "b", "sessionKind": "subagent", "resident": true, "activity": "working"}}, false},
		{"needs input", []map[string]any{{"sessionId": "a", "resident": true, "activity": "needs_input"}}, false},
		{"unknown state", []map[string]any{{"sessionId": "a", "resident": true, "activity": "compacting"}}, false},
		{"dead and unloaded ignored", []map[string]any{{"sessionId": "a", "resident": true, "activity": "dead"}, {"sessionId": "b", "resident": false, "activity": "working"}}, true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			socket := filepath.Join(socketFixtureDir(t), "leader.sock")
			l, err := net.Listen("unix", socket)
			if err != nil {
				t.Fatal(err)
			}
			defer l.Close()
			go func() {
				conn, err := l.Accept()
				if err != nil {
					return
				}
				defer conn.Close()
				q := &grokQueue{conn: conn}
				if _, err := q.read(); err != nil {
					return
				}
				_ = q.write(map[string]any{"type": "registered"})
				frame, err := q.read()
				if err != nil {
					return
				}
				var request map[string]any
				_ = json.Unmarshal([]byte(stringArg(frame, "payload")), &request)
				if stringArg(request, "method") != "_x.ai/sessions/list" {
					return
				}
				result, _ := json.Marshal(map[string]any{"jsonrpc": "2.0", "id": request["id"], "result": map[string]any{"result": map[string]any{"sessions": tc.sessions}}})
				_ = q.write(map[string]any{"type": "acp", "payload": string(result)})
			}()
			idle, err := GrokLeaderIdle(context.Background(), socket)
			if err != nil || idle != tc.idle {
				t.Fatalf("idle=%v err=%v, want %v", idle, err, tc.idle)
			}
		})
	}
	if idle, err := GrokLeaderIdle(context.Background(), filepath.Join(t.TempDir(), "missing.sock")); idle || err == nil {
		t.Fatal("missing leader reads as idle")
	}
}

// A team administrator's refusal (headless runs or always-approve switched off,
// Grok 1.0.108+) is a policy matter of the account's team: nothing a refresh or
// an account switch repairs, even when the hook labels it an authentication
// failure. Other engines never read Grok's wording.
func TestGrokTeamPolicyRefusalIsBlockedNotAuth(t *testing.T) {
	t.Setenv("CXX_AGENT_PORTAL_ENGINE", "grok")
	headless := "Error: Your team administrator has disabled headless mode. Run grok without -p to use it interactively, or ask your administrator to enable it."
	approve := "Error: Your team administrator has disabled always-approve. Ask your administrator to enable it."
	for _, tc := range []struct {
		name string
		v    map[string]any
		want string
	}{
		{"headless, labelled auth", map[string]any{"hookEventName": "StopFailure", "error": "authentication_failed", "errorDetails": headless}, "blocked"},
		{"always-approve, labelled auth", map[string]any{"hook_event_name": "StopFailure", "error": "authentication_failed", "error_details": approve}, "blocked"},
		{"always-approve, unlabelled", map[string]any{"hookEventName": "StopFailure", "error": "unknown", "lastAssistantMessage": approve}, "blocked"},
		{"real auth failure stays auth", map[string]any{"hookEventName": "StopFailure", "error": "authentication_failed", "errorDetails": "OAuth token has expired"}, "auth"},
		{"subagent is not reported", map[string]any{"hookEventName": "StopFailure", "error": "authentication_failed", "subagentType": "explore", "errorDetails": headless}, ""},
	} {
		if got := watchdogHookFailure(tc.v); got != tc.want {
			t.Errorf("%s: failure %q, want %q", tc.name, got, tc.want)
		}
	}
	t.Setenv("CXX_AGENT_PORTAL_ENGINE", "claude")
	if got := watchdogHookFailure(map[string]any{"hookEventName": "StopFailure", "error": "authentication_failed", "errorDetails": headless}); got != "auth" {
		t.Errorf("claude reads Grok wording: %q", got)
	}
}
