package agentbus

import (
	"bytes"
	"encoding/json"
	"io"
	"net/http"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"testing"
)

// Kimi 2.11.0 names the agent on every agent-level hook, "main" for the root.
// Older releases name none on most hooks.
func kimiHookPayload(event, agentID string) string {
	fields := map[string]any{"hook_event_name": event, "session_id": testKimiID}
	if agentID != "" {
		fields["agent_id"] = agentID
	}
	if event == "StopFailure" {
		fields["error_type"], fields["error_message"] = "APIProviderQuotaExhaustedError", "429"
	}
	raw, _ := json.Marshal(fields)
	return string(raw)
}

// recordingBroker answers every receiver call and keeps "operation event" of
// each; the mailbox always holds one pending peer message.
func recordingBroker(t *testing.T) func() []string {
	t.Helper()
	var mu sync.Mutex
	var calls []string
	commandBroker(t, func(w http.ResponseWriter, r *http.Request) {
		var body struct{ Event, Failure string }
		_ = json.NewDecoder(r.Body).Decode(&body)
		mu.Lock()
		calls = append(calls, strings.TrimSpace(filepath.Base(r.URL.Path)+" "+body.Event+body.Failure))
		mu.Unlock()
		if filepath.Base(r.URL.Path) == "mailbox" {
			_, _ = io.WriteString(w, `{"pending":[{"message_id":"peer-pending","kind":"message","from":{"alias":"Peer","engine":"kimi"}}]}`)
			return
		}
		_, _ = io.WriteString(w, "{}")
	})
	return func() []string {
		mu.Lock()
		defer mu.Unlock()
		out := calls
		calls = nil
		return out
	}
}

func TestKimiMainAgentHooksAreTheRootTurn(t *testing.T) {
	t.Setenv("HOME", t.TempDir())
	t.Setenv("CXX_AGENT_PORTAL_ENGINE", "kimi")
	calls := recordingBroker(t)
	for _, event := range []string{"TurnStarted", "PreToolUse", "PostToolUse", "PermissionRequest", "PermissionResult", "Interrupt", "Stop", "StopFailure"} {
		for agentID, want := range map[string][]string{"": {"activity-hook " + event}, "main": {"activity-hook " + event}, "agent-0": nil} {
			if err := reportActivityHook(nil, strings.NewReader(kimiHookPayload(event, agentID)), io.Discard); err != nil {
				t.Fatal(event, agentID, err)
			}
			if got := calls(); !slices.Equal(got, want) {
				t.Errorf("%s from %q reported %q, want %q", event, agentID, got, want)
			}
		}
	}
}

// Only Kimi calls its root agent "main"; elsewhere any id is a subagent.
func TestMainAgentIDStaysASubagentOutsideKimi(t *testing.T) {
	for _, engine := range []string{"claude", "codex", "grok", ""} {
		t.Setenv("CXX_AGENT_PORTAL_ENGINE", engine)
		for id, want := range map[string]bool{"": false, " ": false, "main": true, "a1": true} {
			if got := subagentHook(id); got != want {
				t.Errorf("%q: subagentHook(%q)=%v", engine, id, got)
			}
		}
	}
}

// A subagent's Stop fires while the root turn still runs. It must neither
// report the root idle nor spend the message's once-only ring.
func TestKimiSubagentPollLeavesRootStateAndRingAlone(t *testing.T) {
	for _, event := range []string{hookEventPrompt, hookEventStop} {
		for _, root := range []string{"", "main"} {
			t.Run(event+"/"+root, func(t *testing.T) {
				t.Setenv("HOME", t.TempDir())
				t.Setenv("CXX_AGENT_PORTAL_ENGINE", "kimi")
				calls := recordingBroker(t)
				args := []string{"poll", "--hook", event, "--dialect", "kimi"}
				var out, diag bytes.Buffer
				if code := RunCommand(args, strings.NewReader(kimiHookPayload(event, "agent-0")), &out, &diag, "test"); code != 0 || out.Len()+diag.Len() != 0 {
					t.Fatalf("subagent hook answered: %d %q %q", code, out.String(), diag.String())
				}
				if got := calls(); len(got) != 0 {
					t.Fatalf("subagent hook reached the broker: %q", got)
				}
				code := RunCommand(args, strings.NewReader(kimiHookPayload(event, root)), &out, &diag, "test")
				if !strings.Contains(out.String()+diag.String(), "peer-pending") || (code == 2) != (event == hookEventStop) {
					t.Fatalf("root ring lost: %d %q %q", code, out.String(), diag.String())
				}
			})
		}
	}
}

func TestKimiSubagentStopFailureIsNoWatchdogOrQuotaReport(t *testing.T) {
	t.Setenv("HOME", t.TempDir())
	t.Setenv("CXX_AGENT_PORTAL_ENGINE", "kimi")
	calls := recordingBroker(t)
	for agentID, want := range map[string][]string{"": {"activity capacity"}, "main": {"activity capacity"}, "agent-0": nil} {
		payload := kimiHookPayload("StopFailure", agentID)
		if err := reportWatchdogEvent(strings.NewReader(payload)); err != nil {
			t.Fatal(err)
		}
		if got := calls(); !slices.Equal(got, want) {
			t.Errorf("StopFailure from %q reported %q, want %q", agentID, got, want)
		}
		var fields map[string]any
		_ = json.Unmarshal([]byte(payload), &fields)
		if got := watchdogHookQuotaLimit(fields); got != (want != nil) {
			t.Errorf("StopFailure from %q quota limit %v", agentID, got)
		}
	}
}
