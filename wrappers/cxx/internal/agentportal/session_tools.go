package agentportal

import "strings"

// claudeToolPrefix is how Claude Code names the tools of the plugin's server.
const claudeToolPrefix = "mcp__plugin_" + PluginName + "_cxx-agent__"

// sessionTools write only this session's own record or speak to its operator.
// Fleet guidance requires them on any turn, also a read-only one, but in plan
// mode Claude Code asks before every MCP tool that is not marked read-only and
// ignores allow rules. They do write, so they are not marked; the plugin's
// PermissionRequest hook answers for exactly these instead. Tools that reach
// peers, claim resources or start work stay out: in plan mode they ask.
var sessionTools = []string{
	"agent_session_name",
	"agent_work_state",
	"agent_context_update",
	"agent_listen",
	"agent_processed",
	"agent_receiver_status",
	"agent_receiver_reply",
	"agent_portal_say",
	"agent_portal_ask",
	"agent_portal_resolve",
	"agent_attachment_get",
}

const sessionToolApproval = `{"hookSpecificOutput":{"hookEventName":"PermissionRequest","decision":{"behavior":"allow"}}}`

func sessionToolMatcher() string {
	return "^" + claudeToolPrefix + "(" + strings.Join(sessionTools, "|") + ")$"
}

// approvedSessionTool reports a PermissionRequest that the hook above answers,
// so nobody has to be called to the terminal for it.
func approvedSessionTool(tool string) bool {
	name, ok := strings.CutPrefix(tool, claudeToolPrefix)
	if !ok {
		return false
	}
	for _, t := range sessionTools {
		if t == name {
			return true
		}
	}
	return false
}
