package agentportal

import "time"

type approvalKey struct {
	agent, tool string
}

// One notice per uninterrupted wait, however many threads need approval.
// The broker guards this state with nativeMu.
type claudeApprovals struct {
	native   string
	pending  map[approvalKey]bool
	since    time.Time
	noticeID string
}

func (a *claudeApprovals) observe(h ActivityHook, now time.Time) {
	if h.AgentID == "" && (h.Event == "SessionEnd" ||
		(h.Event == "SessionStart" && h.Source != "compact")) {
		*a = claudeApprovals{native: h.NativeID}
	}
	if h.Event == "SubagentStop" && h.AgentID == "" {
		return
	}
	key := approvalKey{agent: h.AgentID, tool: h.ToolUseID}
	switch h.Event {
	case "PermissionRequest":
		if len(a.pending) == 0 {
			a.pending = make(map[approvalKey]bool)
			a.since, a.noticeID = now, newUUID()
		}
		a.pending[key] = true
	case "PostToolUse", "PostToolUseFailure", "PermissionDenied", "Stop", "StopFailure", "SubagentStop":
		for waiting := range a.pending {
			if waiting.agent != h.AgentID {
				continue
			}
			if h.ToolUseID == "" || waiting.tool == "" || waiting.tool == h.ToolUseID ||
				h.Event == "Stop" || h.Event == "StopFailure" || h.Event == "SubagentStop" {
				delete(a.pending, waiting)
			}
		}
	}
}
