package agentportal

import (
	"encoding/json"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"testing"
)

// In plan mode Claude Code asks before every MCP tool that is not read-only and
// ignores allow rules; the plugin answers for bookkeeping and conversation, never
// for handing out work.
func TestClaudePluginApprovesOnlySessionTools(t *testing.T) {
	for name, attach := range map[string]func([]string) ([]string, error){"receiver": ClaudeReceiverArgs, "headless": ClaudeAgentArgs} {
		t.Run(name, func(t *testing.T) {
			dir := t.TempDir()
			t.Setenv(envSocket, filepath.Join(dir, "portal.sock"))
			t.Setenv(envSessionID, "session")
			t.Setenv(channelPolicyDirEnv, filepath.Join(dir, "managed"))
			if _, err := attach(nil); err != nil {
				t.Fatal(err)
			}
			raw, err := os.ReadFile(filepath.Join(dir, PluginName, "hooks", "hooks.json"))
			if err != nil {
				t.Fatal(err)
			}
			var file struct {
				Hooks map[string][]struct {
					Matcher string `json:"matcher"`
					Hooks   []struct {
						Command string `json:"command"`
					} `json:"hooks"`
				} `json:"hooks"`
			}
			if err := json.Unmarshal(raw, &file); err != nil {
				t.Fatal(err)
			}
			entries := file.Hooks["PermissionRequest"]
			if len(entries) == 0 || entries[0].Matcher == "" {
				t.Fatalf("no scoped approval: %s", raw)
			}
			match := regexp.MustCompile(entries[0].Matcher)
			for tool, want := range map[string]bool{
				"mcp__plugin_cxx-receiver_cxx-agent__agent_session_name":     true,
				"mcp__plugin_cxx-receiver_cxx-agent__agent_portal_ask":       true,
				"mcp__plugin_cxx-receiver_cxx-agent__agent_send":             true,
				"mcp__plugin_cxx-receiver_cxx-agent__agent_reply":            true,
				"mcp__plugin_cxx-receiver_cxx-agent__agent_request":          false,
				"mcp__plugin_cxx-receiver_cxx-agent__agent_conf_dispatch":    false,
				"mcp__plugin_cxx-receiver_cxx-agent__agent_spawn":            false,
				"mcp__plugin_cxx-receiver_cxx-agent__agent_session_name_x":   false,
				"mcp__plugin_cxx-receiver_cxx-agent__resource_claim_acquire": false,
				"mcp__other__agent_session_name":                             false,
				"Bash":                                                       false,
			} {
				if match.MatchString(tool) != want || approvedSessionTool(tool) != want {
					t.Errorf("%s: matcher %v, activity %v, want %v", tool, match.MatchString(tool), approvedSessionTool(tool), want)
				}
			}
			out, err := exec.Command("sh", "-c", entries[0].Hooks[0].Command).Output()
			if err != nil || string(out) != sessionToolApproval || !json.Valid(out) {
				t.Fatalf("approval answer %q: %v", out, err)
			}
		})
	}
}

func TestApprovedSessionToolIsNoWait(t *testing.T) {
	b := claudeTurnBrokerFixture(t)
	send := func(event, tool string) ActivityObservation {
		w := httptest.NewRecorder()
		data, _ := json.Marshal(ActivityHook{NativeID: "native", Event: event, Tool: tool})
		b.activityHook(w, data)
		var a ActivityObservation
		if w.Code != 200 || json.Unmarshal(w.Body.Bytes(), &a) != nil {
			t.Fatalf("%v %s", w.Code, w.Body)
		}
		return a
	}
	if a := send("PermissionRequest", claudeToolPrefix+"agent_session_name"); a.State != "working" || a.ApprovalID != "" {
		t.Fatal("an answered request shows as waiting", a)
	}
	if a := send("PermissionRequest", claudeToolPrefix+"agent_request"); !waitsForApproval(a) {
		t.Fatal("a real request is hidden", a)
	}
}
