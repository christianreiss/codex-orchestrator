package agentbus

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"io"
	"net"
	"net/http"
	"path/filepath"
	"strings"
	"testing"

	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/plannotice"
)

// Card #2 P3: the plan brief reaches the model after context loss or a plan
// change, per engine (docs/engine-parity.md "Plan re-injection").

const planBriefFixture = "PLAN/1 overhaul rev 4 · active · you: coordinator (gen 1)\nNow: S1 \"Server\" in_progress."

func planDigestFixture(value string) string {
	sum := sha256.Sum256([]byte(value))
	return hex.EncodeToString(sum[:])
}

// planBroker answers the broker paths a SessionStart or prompt hook uses. The
// mailbox carries the brief like a server answering a session with
// plan_notice_version 1.
func planBroker(t *testing.T, digest string) {
	t.Helper()
	socket := filepath.Join(socketFixtureDir(t), "broker.sock")
	listener, err := net.Listen("unix", socket)
	if err != nil {
		t.Fatal(err)
	}
	server := &http.Server{Handler: http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
		var body map[string]any
		_ = json.NewDecoder(req.Body).Decode(&body)
		switch {
		case strings.HasSuffix(req.URL.Path, "/receiver/native"):
			out := map[string]any{"native_session_id": body["native_session_id"]}
			if body["plan"] == true && digest != "" {
				out["plan_brief"], out["plan_brief_digest"] = planBriefFixture, digest
			}
			_ = json.NewEncoder(w).Encode(out)
		case strings.HasSuffix(req.URL.Path, "/agent-messaging/mailbox"):
			out := map[string]any{"pending": []any{}, "missed": []any{}}
			if digest != "" {
				out["plan_brief"], out["plan_brief_digest"] = planBriefFixture, digest
			}
			_ = json.NewEncoder(w).Encode(out)
		default:
			_, _ = io.WriteString(w, `{}`)
		}
	})}
	t.Cleanup(func() { _ = server.Close() })
	go func() { _ = server.Serve(listener) }()
	t.Setenv(envSocket, socket)
}

func planSession(t *testing.T, engine string) {
	t.Helper()
	t.Setenv("HOME", t.TempDir())
	t.Setenv("CODEX_HOME", "")
	t.Setenv(envSessionID, "plan-session")
	t.Setenv("CXX_AGENT_PORTAL_ENGINE", engine)
}

func TestClaudeSessionStartPrintsThePlanBriefAfterContextLoss(t *testing.T) {
	for _, source := range []string{"compact", "resume", "clear", "startup"} {
		t.Run(source, func(t *testing.T) {
			planSession(t, "claude")
			planBroker(t, planDigestFixture("plan"))
			var out bytes.Buffer
			if err := reportNativeSession(strings.NewReader(`{"session_id":"native-session","source":"`+source+`"}`), &out); err != nil {
				t.Fatal(err)
			}
			var hook struct {
				Output struct {
					Event   string `json:"hookEventName"`
					Context string `json:"additionalContext"`
				} `json:"hookSpecificOutput"`
			}
			if err := json.Unmarshal(out.Bytes(), &hook); err != nil || hook.Output.Event != "SessionStart" || !strings.HasSuffix(hook.Output.Context, "\n"+planBriefFixture) {
				t.Fatalf("SessionStart output: %q %v", out.String(), err)
			}
			// Printed and acknowledged: the next prompt does not repeat it.
			var prompt bytes.Buffer
			if err := emitHook(&prompt, hookEventPrompt, &mailbox{PlanBrief: planBriefFixture, PlanDigest: planDigestFixture("plan")}, nil); err != nil {
				t.Fatal(err)
			}
			if strings.Contains(prompt.String(), "PLAN/1") {
				t.Fatalf("brief repeated at the next prompt: %s", prompt.String())
			}
			// The next compaction of the same plan delivers it again.
			out.Reset()
			if err := reportNativeSession(strings.NewReader(`{"session_id":"native-session","source":"compact"}`), &out); err != nil || !strings.Contains(out.String(), "PLAN/1 overhaul") {
				t.Fatalf("second compaction: %q %v", out.String(), err)
			}
		})
	}
}

func TestClaudeSessionStartWithoutAPlanRoleLeavesThePromptUnchanged(t *testing.T) {
	planSession(t, "claude")
	planBroker(t, "")
	var out bytes.Buffer
	if err := reportNativeSession(strings.NewReader(`{"session_id":"native-session","source":"startup"}`), &out); err != nil {
		t.Fatal(err)
	}
	if out.Len() != 0 {
		t.Fatalf("a plain start must leave the native prompt unchanged: %q", out.String())
	}
}

func TestClaudePromptHookCarriesAChangedPlanOnce(t *testing.T) {
	planSession(t, "claude")
	box := &mailbox{PlanBrief: planBriefFixture, PlanDigest: planDigestFixture("rev 4")}
	var out bytes.Buffer
	if err := emitHook(&out, hookEventPrompt, box, nil); err != nil {
		t.Fatal(err)
	}
	var hook struct {
		Output struct {
			Context string `json:"additionalContext"`
		} `json:"hookSpecificOutput"`
		Human string `json:"systemMessage"`
	}
	if err := json.Unmarshal(out.Bytes(), &hook); err != nil || !strings.Contains(hook.Output.Context, planBriefFixture) || hook.Human != "Plan brief re-injected" {
		t.Fatalf("prompt hook: %q %v", out.String(), err)
	}
	out.Reset()
	if err := emitHook(&out, hookEventPrompt, box, nil); err != nil || out.Len() != 0 {
		t.Fatalf("same plan delivered twice: %q %v", out.String(), err)
	}
	// A Stop hook records the change but never blocks a turn for it.
	box.PlanDigest = planDigestFixture("rev 5")
	if err := emitHook(&out, hookEventStop, box, nil); err != nil || out.Len() != 0 {
		t.Fatalf("plan change blocked Stop: %q %v", out.String(), err)
	}
	if err := emitHook(&out, hookEventPrompt, &mailbox{}, nil); err != nil || !strings.Contains(out.String(), "PLAN/1") {
		t.Fatalf("change recorded at Stop not delivered at the next prompt: %q %v", out.String(), err)
	}
}

func TestKimiSessionStartCompactionDeliversAtTheNextPrompt(t *testing.T) {
	planSession(t, "kimi")
	digest := planDigestFixture("plan")
	planBroker(t, digest)
	native := testKimiID
	var out bytes.Buffer
	if err := reportNativeSession(strings.NewReader(`{"session_id":"`+native+`","source":"compact"}`), &out); err != nil {
		t.Fatal(err)
	}
	if out.Len() != 0 {
		t.Fatalf("Kimi SessionStart printed (its output contract is unverified): %q", out.String())
	}
	// The next UserPromptSubmit carries it on Kimi's plain stdout, although the
	// digest the mailbox reports did not change.
	var stdout, stderr bytes.Buffer
	if err := runKimiPoll(hookEventPrompt, strings.NewReader(`{"session_id":"`+native+`","hook_event_name":"UserPromptSubmit"}`), &stdout, &stderr); err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(stdout.String(), planBriefFixture) || strings.Contains(stdout.String(), "hookSpecificOutput") || stderr.Len() != 0 {
		t.Fatalf("Kimi prompt stdout: %q %q", stdout.String(), stderr.String())
	}
	stdout.Reset()
	if err := runKimiPoll(hookEventPrompt, strings.NewReader(`{"session_id":"`+native+`","hook_event_name":"UserPromptSubmit"}`), &stdout, &stderr); err != nil || strings.Contains(stdout.String(), "PLAN/1") {
		t.Fatalf("Kimi repeated the brief: %q %v", stdout.String(), err)
	}
}

func TestToolResultCarriesTheBriefOnEveryEngine(t *testing.T) {
	for _, engine := range []string{"codex", "claude", "grok", "kimi"} {
		t.Run(engine, func(t *testing.T) {
			planSession(t, engine)
			if err := plannotice.Observe(engine, "plan-session", planDigestFixture(engine), planBriefFixture); err != nil {
				t.Fatal(err)
			}
			result := map[string]any{"content": []map[string]any{{"type": "text", "text": "original"}}}
			response := mcpSuccess(json.RawMessage("3"), result)
			notices := prepareSessionNotices(response, engine, "plan-session", "agent_list")
			if err := notices.Commit(); err != nil {
				t.Fatal(err)
			}
			content := result["content"].([]map[string]any)
			if len(content) != 2 || content[0]["text"] != "original" || !strings.HasSuffix(content[1]["text"].(string), "\n"+planBriefFixture) {
				t.Fatalf("tool result: %+v", content)
			}
			again := map[string]any{"content": []map[string]any{{"type": "text", "text": "original"}}}
			prepareSessionNotices(mcpSuccess(json.RawMessage("4"), again), engine, "plan-session", "agent_list").Commit()
			if len(again["content"].([]map[string]any)) != 1 {
				t.Fatal("brief repeated on the next tool result")
			}
		})
	}
}

func TestGrokSessionStartCountsAsResumeAndRidesTheNextToolResult(t *testing.T) {
	planSession(t, "grok")
	planBroker(t, planDigestFixture("plan"))
	if err := plannotice.Observe("grok", "plan-session", planDigestFixture("plan"), planBriefFixture); err != nil {
		t.Fatal(err)
	}
	if delivery, _ := plannotice.Prepare("grok", "plan-session"); delivery == nil {
		t.Fatal("no pending brief")
	} else if err := delivery.Commit(); err != nil {
		t.Fatal(err)
	}
	// Grok sends no source: the same plan comes back after its SessionStart.
	var out bytes.Buffer
	if err := reportNativeSession(strings.NewReader(`{"sessionId":"native-session"}`), &out); err != nil || out.Len() != 0 {
		t.Fatalf("Grok SessionStart: %q %v", out.String(), err)
	}
	result := map[string]any{"content": []map[string]any{{"type": "text", "text": "original"}}}
	prepareSessionNotices(mcpSuccess(json.RawMessage("5"), result), "grok", "plan-session", "agent_listen").Commit()
	if content := result["content"].([]map[string]any); len(content) != 2 || !strings.Contains(content[1]["text"].(string), planBriefFixture) {
		t.Fatalf("Grok tool result after SessionStart: %+v", content)
	}
}

func TestGrokNeverPrintsEvenWithAClaudeSpelledPayload(t *testing.T) {
	planSession(t, "grok")
	planBroker(t, planDigestFixture("plan"))
	var out bytes.Buffer
	if err := reportNativeSession(strings.NewReader(`{"session_id":"native-session","sessionId":"native-session"}`), &out); err != nil {
		t.Fatal(err)
	}
	if out.Len() != 0 {
		t.Fatalf("Grok SessionStart printed hook output: %q", out.String())
	}
	result := map[string]any{"content": []map[string]any{{"type": "text", "text": "original"}}}
	prepareSessionNotices(mcpSuccess(json.RawMessage("8"), result), "grok", "plan-session", "agent_list").Commit()
	if content := result["content"].([]map[string]any); len(content) != 2 || !strings.Contains(content[1]["text"].(string), planBriefFixture) {
		t.Fatalf("brief not stored for Grok's tool result: %+v", content)
	}
}

func TestAgentSelfAcknowledgesTheBriefItAlreadyShows(t *testing.T) {
	planSession(t, "codex")
	if err := plannotice.Observe("codex", "plan-session", planDigestFixture("plan"), planBriefFixture); err != nil {
		t.Fatal(err)
	}
	self := map[string]any{"content": []map[string]any{{"type": "text", "text": `{"plan":{"brief":"PLAN/1 …"}}`}}}
	if err := prepareSessionNotices(mcpSuccess(json.RawMessage("6"), self), "codex", "plan-session", "agent_self").Commit(); err != nil {
		t.Fatal(err)
	}
	if len(self["content"].([]map[string]any)) != 1 {
		t.Fatal("agent_self carried the brief twice")
	}
	next := map[string]any{"content": []map[string]any{{"type": "text", "text": "original"}}}
	prepareSessionNotices(mcpSuccess(json.RawMessage("7"), next), "codex", "plan-session", "agent_list").Commit()
	if len(next["content"].([]map[string]any)) != 1 {
		t.Fatal("brief shown by agent_self was delivered again")
	}
}

func TestCalledToolNamesOnlyToolCalls(t *testing.T) {
	if got := calledTool(mcpRequest{Method: "tools/call", Params: json.RawMessage(`{"name":"agent_self","arguments":{}}`)}); got != "agent_self" {
		t.Fatal(got)
	}
	if got := calledTool(mcpRequest{Method: "tools/list", Params: json.RawMessage(`{"name":"agent_self"}`)}); got != "" {
		t.Fatal(got)
	}
	if got := calledTool(mcpRequest{Method: "tools/call", Params: json.RawMessage(`not json`)}); got != "" {
		t.Fatal(got)
	}
}
