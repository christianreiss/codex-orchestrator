package agentportal

import (
	"context"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/accountgate"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/claude"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/config"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/layout"
)

// selfExecutable is os.Executable; tests replace it to model a persona alias.
var selfExecutable = os.Executable

// PluginName is the directory and manifest name of the per-launch plugin the
// wrapper hands Claude. It is load-bearing twice over: Claude Code derives the
// plugin's source id from the directory basename (`<basename>@inline`), and it
// keys the plugin's MCP server as `plugin:<plugin>:<server>`, which becomes the
// `mcp__plugin_cxx-receiver_cxx-agent__<tool>` identifier permissions match on.
// Renaming it renames every messaging tool; keep it in step with
// CLAUDE_AGENT_MESSAGING_SERVER in api/src/services/agent-messaging-tool-names.ts.
const PluginName = "cxx-receiver"

// ChannelEntry is the plugin channel Claude is asked to register. `inline` is
// the sentinel marketplace Claude Code gives a --plugin-dir plugin.
//
// It must stay a `plugin:` entry. Claude Code resolves the alternative
// `server:<name>` form against the enterprise, managed, user, project and
// local MCP scopes only -- a server handed to it on the command line via
// --mcp-config is invisible to that check, and the channel is skipped with
// "no MCP server configured with that name" whatever else is passed. The
// fleet no longer writes a user-scope `mcpServers.cxx-agent` entry, so
// `server:cxx-agent` is now unresolvable by construction.
const ChannelEntry = "plugin:" + PluginName + "@inline"

// Claude preserves its native TUI and user hooks. A temporary plugin reports
// the actual SessionStart identity, including continue, resume pickers and
// /clear, and carries the `cxx-agent` MCP server itself.
//
// The server rides in the plugin rather than in a --mcp-config override because
// only a plugin-provided server can be registered as a channel from the
// approved-channels allowlist. A bare `server:` entry has no allowlist path at
// all in Claude Code and always demands the interactive
// --dangerously-load-development-channels confirmation. Managed settings then
// approve this plugin (see ensureChannelPolicy), so the confirmation never
// appears; without that policy the wrapper keeps the old prompting shape rather
// than registering a channel that would be silently skipped.
//
// The broker owns this directory and removes it when the wrapper exits.
func ClaudeReceiverArgs(args []string) ([]string, error) {
	return claudePluginArgs(args, true)
}

// ClaudeAgentArgs attaches the same plugin without the receiver: the `cxx-agent`
// tools and lifecycle failure hooks. Headless and piped launches take this path, because
// the fleet no longer renders a user-scope `cxx-agent` entry for Claude — the
// plugin is now the only thing that carries the server, so a session that skips
// it would have no messaging tools at all.
func ClaudeAgentArgs(args []string) ([]string, error) {
	return claudePluginArgs(args, false)
}

// AccountGateEvents are the Claude Code hook events the account gate listens
// to: the ones that precede a model request (held while a pause is active)
// and the ones that tell what a thread is doing.
var AccountGateEvents = []string{"SessionStart", "UserPromptSubmit", "PreToolUse", "PostToolBatch", "PreCompact", "SubagentStart", "SubagentStop", "Stop", "StopFailure", "SessionEnd"}

// ModelSwitchEvent tells the account gate the model a session switched to
// (/model, the picker, an automatic fallback), so the lease reports it: a
// Mythos session may only run on a CVP-verified account.
const ModelSwitchEvent = "PostModelSwitch"

// ModelSwitchMinCLI is the oldest Claude Code known to have PostModelSwitch.
// Older ones validate the hook keys of a plugin's hooks.json against their
// own event list and drop the whole file on an unknown key (2.1.220: every
// gate, watchdog and receiver hook of the launch), so the event is registered
// only for a CLI that is at least this version. 2.1.220 lacks the event and
// 2.1.263 has it; the first version in between is not known, so the floor is
// the first one seen with it.
const ModelSwitchMinCLI = "2.1.263"

// modelSwitchHookSupported reports that the native CLI is known to accept a
// PostModelSwitch hook. An unknown version is not.
var modelSwitchHookSupported = func() bool {
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	return nativeVersionHasModelSwitch(claude.Version(ctx))
}

func nativeVersionHasModelSwitch(version string) bool {
	return config.NativeVersionAtLeast(version, ModelSwitchMinCLI)
}

// accountGateEvents is AccountGateEvents plus PostModelSwitch where the
// native CLI has it.
func accountGateEvents() []string {
	events := append([]string(nil), AccountGateEvents...)
	if modelSwitchHookSupported() {
		events = append(events, ModelSwitchEvent)
	}
	return events
}

func claudePluginArgs(args []string, receiver bool) ([]string, error) {
	socket := os.Getenv(envSocket)
	if socket == "" {
		return args, fmt.Errorf("private broker unavailable")
	}
	// Every command below is spawned by Claude with argv[0] = binary, so it
	// must name the common cxx dispatcher, never the clx persona alias.
	binary, err := selfExecutable()
	if err != nil {
		return args, err
	}
	binary, err = layout.CommonExecutable(binary)
	if err != nil {
		return args, err
	}
	plugin := filepath.Join(filepath.Dir(socket), PluginName)
	for _, dir := range []string{".claude-plugin", "hooks"} {
		if err := os.MkdirAll(filepath.Join(plugin, dir), 0700); err != nil {
			return args, err
		}
	}
	quote := func(s string) string { return "'" + strings.ReplaceAll(s, "'", "'\"'\"'") + "'" }
	// Failure/exit evidence belongs to every managed launch. Only receiver
	// launches publish the native identity needed for channel registration.
	watchdogHook := map[string]any{"type": "command", "command": quote(binary) + " agent watchdog-event", "timeout": 5}
	hooks := map[string]any{
		"StopFailure": []any{map[string]any{"hooks": []any{watchdogHook}}},
		"SessionEnd":  []any{map[string]any{"hooks": []any{watchdogHook}}},
	}
	// The account gate holds a session at the hooks that precede a model
	// request while the server switches the scope's account. Headless launches
	// share the credentials file too, so every launch gets it. The hook does
	// nothing without a gate directory in its environment.
	gateHook := map[string]any{"type": "command", "command": quote(binary) + " agent account-gate", "timeout": accountgate.HookTimeoutSeconds}
	for _, event := range accountGateEvents() {
		prior, _ := hooks[event].([]any)
		hooks[event] = append(prior, map[string]any{"hooks": []any{gateHook}})
	}
	hooks["PermissionRequest"] = []any{map[string]any{
		"matcher": sessionToolMatcher(),
		"hooks":   []any{map[string]any{"type": "command", "command": "printf %s " + quote(sessionToolApproval), "timeout": 5}},
	}}
	if receiver {
		command := quote(binary) + " agent native-session"
		hook := map[string]any{"type": "command", "command": command, "timeout": 5}
		// The native identity comes first; the gate's SessionStart stays
		// (it records the session's model and its idle phase).
		gated, _ := hooks["SessionStart"].([]any)
		hooks["SessionStart"] = append([]any{map[string]any{"hooks": []any{hook}}}, gated...)
		for _, event := range []string{"SessionStart", "UserPromptSubmit", "PreToolUse", "PostToolUse", "PostToolUseFailure", "PermissionRequest", "PermissionDenied", "SubagentStop", "Elicitation", "ElicitationResult", "Stop", "StopFailure", "SessionEnd"} {
			activityCommand := quote(binary) + " agent activity-event"
			timeout := 1
			if ClaudeWriterHook(event) {
				activityCommand += " " + event
				timeout = 6 // Outlast the five-second local decision.
			}
			entry := map[string]any{"hooks": []any{map[string]any{"type": "command", "command": activityCommand, "timeout": timeout}}}
			prior, _ := hooks[event].([]any)
			hooks[event] = append(prior, entry)
		}
		// An approved native plan: put the server's sentence about recording it
		// as an orchestrator plan in front of the model (card #2).
		approval := map[string]any{"matcher": "ExitPlanMode", "hooks": []any{map[string]any{"type": "command", "command": quote(binary) + " agent plan-approved", "timeout": 5}}}
		prior, _ := hooks["PostToolUse"].([]any)
		hooks["PostToolUse"] = append(prior, approval)
	}
	hooksBody, _ := json.Marshal(map[string]any{"hooks": hooks})
	if err := os.WriteFile(filepath.Join(plugin, "hooks", "hooks.json"), hooksBody, 0600); err != nil {
		return args, err
	}
	approved := receiver && ensureChannelPolicy()
	manifest := map[string]any{"name": PluginName, "version": "1.0.0"}
	serverArgs := []string{"agent", "mcp"}
	if receiver {
		manifest["channels"] = []any{map[string]any{"server": "cxx-agent"}}
		// An MCP pong does not prove that Claude admits channel notifications.
		// Keep tools usable during policy fallback, but leave automatic work queued.
		if approved {
			serverArgs = append(serverArgs, "--auto")
		}
	}
	body, _ := json.Marshal(manifest)
	if err := os.WriteFile(filepath.Join(plugin, ".claude-plugin", "plugin.json"), body, 0600); err != nil {
		return args, err
	}
	env := map[string]string{envSocket: socket, envSessionID: os.Getenv(envSessionID), envEngine: "claude"}
	mcp, _ := json.Marshal(map[string]any{"mcpServers": map[string]any{"cxx-agent": map[string]any{"command": binary, "args": serverArgs, "env": env}}})
	if err := os.WriteFile(filepath.Join(plugin, ".mcp.json"), mcp, 0600); err != nil {
		return args, err
	}
	out := append(append([]string{}, args...), "--plugin-dir", plugin)
	if !receiver {
		return out, nil
	}
	ensureInlinePluginRecord()
	if approved {
		recordChannelPolicy(plugin, "approved")
		return append(out, "--channels", ChannelEntry), nil
	}
	recordChannelPolicy(plugin, "fallback")
	return append(out, "--dangerously-load-development-channels", ChannelEntry), nil
}

// ChannelPolicyMarker distinguishes approved push delivery from development
// fallback. Fallback retains manual MCP tools but never starts automatic work
// admission; the receiver checks the marker again before registering readiness.
const ChannelPolicyMarker = "channel-policy"

// recordChannelPolicy is best-effort: a write failure here must never fail
// the launch it is only annotating.
func recordChannelPolicy(plugin, status string) {
	_ = os.WriteFile(filepath.Join(plugin, ChannelPolicyMarker), []byte(status), 0600)
}
