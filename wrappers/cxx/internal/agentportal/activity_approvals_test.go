package agentportal

import (
	"encoding/json"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// The hook sequences below are what Claude Code 2.1.347 sent on 2026-12-15 in
// bypassPermissions mode: PermissionRequest carries no tool_use_id, and these
// endings of a wait fire no hook at all, only the transcript's tool result.

type approvalFixture struct {
	t    *testing.T
	b    *Broker
	root string
}

func newApprovalFixture(t *testing.T) *approvalFixture {
	t.Helper()
	dir := t.TempDir()
	root := filepath.Join(dir, "native.jsonl")
	if err := os.WriteFile(root, []byte(`{"type":"user","message":{"content":"go"}}`+"\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	return &approvalFixture{t: t, b: claudeTurnBrokerFixture(t), root: root}
}

func (f *approvalFixture) hook(event, agent, tool string) ActivityObservation {
	f.t.Helper()
	w := httptest.NewRecorder()
	data, _ := json.Marshal(ActivityHook{NativeID: "native", Event: event, AgentID: agent, ToolUseID: tool, Transcript: f.root, Observer: event == ""})
	f.b.activityHook(w, data)
	var a ActivityObservation
	if w.Code != 200 || json.Unmarshal(w.Body.Bytes(), &a) != nil {
		f.t.Fatalf("%v %s", w.Code, w.Body)
	}
	return a
}

func (f *approvalFixture) transcript(agent string) string {
	if agent == "" {
		return f.root
	}
	return filepath.Join(f.root[:len(f.root)-len(".jsonl")], "subagents", "agent-"+agent+".jsonl")
}

// write appends a transcript line the way Claude Code records a tool result.
func (f *approvalFixture) write(agent, line string) {
	f.t.Helper()
	path := f.transcript(agent)
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		f.t.Fatal(err)
	}
	file, err := os.OpenFile(path, os.O_APPEND|os.O_CREATE|os.O_WRONLY, 0o600)
	if err != nil {
		f.t.Fatal(err)
	}
	defer file.Close()
	if _, err := file.WriteString(line + "\n"); err != nil {
		f.t.Fatal(err)
	}
}

// rejected is the line Claude Code 2.1.347 wrote for a subagent stopped at its
// prompt (captured 2026-12-15; only the cwd is shortened).
func rejected(tool string) string {
	return `{"parentUuid":"ad8a3594-7177-4951-8333-380bc2d09d87","isSidechain":true,"promptId":"9be77571-1f10-41c8-a383-3faa807b65b7","agentId":"a6e2a1dd2f475d82f","type":"user","message":{"role":"user","content":[{"type":"tool_result","content":"The user doesn't want to proceed with this tool use. The tool use was rejected (eg. if it was a file edit, the new_string was NOT written to the file). STOP what you are doing and wait for the user to tell you how to proceed.","is_error":true,"tool_use_id":"` + tool + `"}]},"uuid":"e1241cd6-253f-43c8-b433-2cb73c5da35d","timestamp":"2026-12-15T15:29:44.373Z","toolUseResult":"User rejected tool use","toolDenialKind":"user-rejected","toolDenialBeforeRun":true,"toolCallEnded":"stopped_before_run","sourceToolAssistantUUID":"ad8a3594-7177-4951-8333-380bc2d09d87","userType":"external","entrypoint":"cli","cwd":"/work","sessionId":"2544341d-742f-4589-acf5-92211c170bb4","version":"2.1.347","gitBranch":"HEAD","dataFlowOn":true,"toolLimits":{"tools":["*"]}}`
}

func waitsForApproval(a ActivityObservation) bool {
	return a.State == "waiting" && a.WaitReason != nil && *a.WaitReason == "approval" && a.ApprovalID != ""
}

func TestRejectedRootPromptEndsTheWaitWithoutAHook(t *testing.T) {
	f := newApprovalFixture(t)
	f.hook("UserPromptSubmit", "", "")
	f.hook("PreToolUse", "", "toolu_root")
	if a := f.hook("PermissionRequest", "", ""); !waitsForApproval(a) {
		t.Fatal("no approval wait", a)
	}
	if a := f.hook("", "", ""); !waitsForApproval(a) {
		t.Fatal("wait ended before its result", a)
	}
	// Esc or "No": Claude writes the rejection, and no hook follows, not even
	// after a minute idle.
	f.write("", `{"type":"assistant","message":{"content":[{"type":"tool_use","id":"toolu_other"}]}}`)
	if a := f.hook("", "", ""); !waitsForApproval(a) {
		t.Fatal("an unrelated line ended the wait", a)
	}
	f.write("", rejected("toolu_root"))
	a := f.hook("", "", "")
	if a.State != "idle" || a.WaitReason != nil || a.ApprovalID != "" || a.ApprovalNoticeDue {
		t.Fatal("rejected prompt still waits", a)
	}
}

func TestNewRootPromptEndsOnlyTheRootWait(t *testing.T) {
	f := newApprovalFixture(t)
	f.hook("PreToolUse", "", "toolu_root")
	f.hook("PermissionRequest", "", "")
	if a := f.hook("UserPromptSubmit", "", ""); a.State != "working" || a.ApprovalID != "" {
		t.Fatal("a new root prompt kept the root wait", a)
	}
	f.hook("PreToolUse", "sub", "toolu_sub")
	f.hook("PermissionRequest", "sub", "")
	for _, event := range []string{"UserPromptSubmit", "Stop"} {
		if a := f.hook(event, "", ""); !waitsForApproval(a) {
			t.Fatalf("root %s ended a subagent's open prompt: %+v", event, a)
		}
	}
}

func TestStoppedSubagentEndsItsWaitAndTheNotice(t *testing.T) {
	f := newApprovalFixture(t)
	// The root launches a background agent and ends its turn.
	f.hook("UserPromptSubmit", "", "")
	f.hook("PreToolUse", "", "toolu_agent")
	f.hook("PostToolUse", "", "toolu_agent")
	f.hook("Stop", "", "")
	f.write("sub", `{"type":"assistant","message":{"content":[{"type":"tool_use","id":"toolu_rm"}]}}`)
	f.hook("PreToolUse", "sub", "toolu_rm")
	first := f.hook("PermissionRequest", "sub", "")
	if !waitsForApproval(first) {
		t.Fatal("no approval wait", first)
	}
	f.b.approvals.since = time.Now().Add(-3 * time.Minute)
	if a := f.hook("", "", ""); !a.ApprovalNoticeDue || a.ApprovalID != first.ApprovalID {
		t.Fatal("genuine wait raised no notice", a)
	}
	// The operator's portal message and the root's TaskStop: no SubagentStop
	// follows a stopped subagent.
	f.hook("UserPromptSubmit", "", "")
	f.hook("PreToolUse", "", "toolu_stop")
	if a := f.hook("PostToolUse", "", "toolu_stop"); !waitsForApproval(a) {
		t.Fatal("ended before the transcript showed it", a)
	}
	f.write("sub", rejected("toolu_rm"))
	f.write("sub", `{"type":"user","message":{"content":[{"type":"text","text":"[Request interrupted by user for tool use]"}]}}`)
	a := f.hook("", "", "")
	if a.State == "waiting" || a.ApprovalID != "" || a.ApprovalNoticeDue {
		t.Fatal("stopped subagent still waits for approval", a)
	}
	// The next wait is a new one with its own notice ID.
	f.hook("PreToolUse", "sub2", "toolu_rm2")
	if a := f.hook("PermissionRequest", "sub2", ""); !waitsForApproval(a) || a.ApprovalID == first.ApprovalID {
		t.Fatal("new wait reused the old notice", a)
	}
}

func TestApprovalNoticeWaitsPastClaudesOwnBlock(t *testing.T) {
	f := newApprovalFixture(t)
	f.hook("PreToolUse", "", "toolu_root")
	f.hook("PermissionRequest", "", "")
	f.b.approvals.since = time.Now().Add(-2 * time.Minute)
	if a := f.hook("", "", ""); a.ApprovalNoticeDue {
		t.Fatal("notice due at Claude's own two-minute block", a)
	}
	// Claude Code blocks the unattended prompt and goes on without a hook.
	f.write("", rejected("toolu_root"))
	f.b.approvals.since = time.Now().Add(-3 * time.Minute)
	if a := f.hook("", "", ""); a.ApprovalNoticeDue || a.State == "waiting" {
		t.Fatal("blocked prompt raised a notice", a)
	}
}

func TestApprovalTranscriptPaths(t *testing.T) {
	for _, c := range []struct{ root, agent, want string }{
		{"/h/.claude/projects/p/s.jsonl", "", "/h/.claude/projects/p/s.jsonl"},
		{"/h/.claude/projects/p/s.jsonl", "a6e2a1dd2f475d82f", "/h/.claude/projects/p/s/subagents/agent-a6e2a1dd2f475d82f.jsonl"},
		{"/h/.claude/projects/p/s.jsonl", "../../x", ""},
		{"relative/s.jsonl", "", ""},
		{"/h/p/../s.jsonl", "", ""},
		{"/h/p/s.json", "", ""},
		{"", "a", ""},
	} {
		if got := approvalTranscript(c.root, c.agent); got != c.want {
			t.Errorf("approvalTranscript(%q, %q) = %q, want %q", c.root, c.agent, got, c.want)
		}
	}
}

func TestToolResultFoundAcrossReads(t *testing.T) {
	path := filepath.Join(t.TempDir(), "t.jsonl")
	line := rejected("toolu_x")
	if err := os.WriteFile(path, []byte(line), 0o600); err != nil {
		t.Fatal(err)
	}
	split := int64(strings.Index(line, `"tool_use_id":"toolu_x"`) + 10)
	// The first read ends inside the needle; the second still finds it.
	done, offset := toolResultWritten(path+".missing", "toolu_x", 0)
	if done || offset != 0 {
		t.Fatal(done, offset)
	}
	if err := os.Truncate(path, split); err != nil {
		t.Fatal(err)
	}
	done, offset = toolResultWritten(path, "toolu_x", 0)
	if done || offset <= 0 || offset > split {
		t.Fatal(done, offset)
	}
	if err := os.WriteFile(path, []byte(line), 0o600); err != nil {
		t.Fatal(err)
	}
	if done, _ = toolResultWritten(path, "toolu_x", offset); !done {
		t.Fatal("result split across reads not found")
	}
}
