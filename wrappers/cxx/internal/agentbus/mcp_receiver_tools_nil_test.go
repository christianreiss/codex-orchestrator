package agentbus

import (
	"context"
	"testing"
)

// Without a channel tracker (a plain MCP server, no automatic receiver) both
// receiver tools answer "automatic receiver unavailable" instead of panicking.
func TestReceiverToolsWithoutTracker(t *testing.T) {
	for _, name := range []string{"agent_receiver_status", "agent_receiver_reply"} {
		_, err := callMCPTool(context.Background(), &sessionClient{id: "fixture"}, nil, name, map[string]any{"status": "working"})
		if err == nil || err.Error() != "automatic receiver unavailable" {
			t.Errorf("%s: got %v", name, err)
		}
	}
}
