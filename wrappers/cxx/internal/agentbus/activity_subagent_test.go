package agentbus

import (
	"io"
	"strings"
	"testing"
)

// Events unrelated to writer ownership and approvals can be dropped entirely.
func TestSubagentHooksAreNotRootTurnActivity(t *testing.T) {
	t.Setenv(envSocket, "")
	t.Setenv(envSessionID, "")
	sub := `{"session_id":"s","hook_event_name":"SessionStart","agent_id":"a1","agent_type":"general-purpose"}`
	if err := reportActivityHook(nil, strings.NewReader(sub), io.Discard); err != nil {
		t.Fatalf("subagent hook must be dropped before any broker call: %v", err)
	}
	root := `{"session_id":"s","hook_event_name":"PostToolUse","tool_name":"Bash"}`
	if err := reportActivityHook(nil, strings.NewReader(root), io.Discard); err == nil {
		t.Fatal("root hook should have tried the (absent) broker")
	}
}
