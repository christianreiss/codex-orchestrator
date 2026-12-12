package agentbus

import (
	"bytes"
	"encoding/json"
	"strings"

	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/config"
)

// promptChannel is how an engine takes the prompt of a headless turn.
type promptChannel int

const (
	promptOnStdin promptChannel = iota
	promptInFile
	promptAsArgument
)

// headlessEngine is everything a headless turn needs to know about one engine.
type headlessEngine struct {
	args   func(upstream, model string) []string
	prompt promptChannel
	parse  func(raw []byte) (reply, sessionID string)
}

var headlessEngines = map[string]headlessEngine{
	config.EngineCodex:  {codexArgs, promptOnStdin, parseCodexOutput},
	config.EngineClaude: {claudeArgs, promptOnStdin, parseClaudeOutput},
	config.EngineGrok:   {grokArgs, promptInFile, parseGrokOutput},
	config.EngineKimi:   {kimiArgs, promptAsArgument, parseKimiOutput},
}

// nativeArgs keeps the wrapper's lifecycle, auth and sync supervision while
// leaving stdout as the native machine-readable response: the boot and footer
// rendering would corrupt it. A session-pinned model (Fleet Advisor) is passed
// on every turn and wins over the host's model override.
func nativeArgs(engine, upstream string, model ...string) []string {
	adapter, ok := headlessEngines[engine]
	if !ok {
		return nil
	}
	pinned := ""
	if len(model) > 0 {
		pinned = strings.TrimSpace(model[0])
	}
	return adapter.args(upstream, pinned)
}

// option returns the flag with its value, or nothing for an empty value.
func option(flag, value string) []string {
	if value == "" {
		return nil
	}
	return []string{flag, value}
}

func codexArgs(upstream, model string) []string {
	args := append([]string{"codex", "--skip-boot", "run"}, option("--model", model)...)
	if upstream != "" {
		return append(args, "exec", "resume", "--json", "--skip-git-repo-check", upstream, "-")
	}
	return append(args, "exec", "--json", "--skip-git-repo-check", "-")
}

func claudeArgs(upstream, model string) []string {
	// Use the wrapper's resume subcommand. Passing --resume after `run` would be
	// consumed as a wrapper-owned flag and turn the preceding `run` token into
	// native prompt text.
	args := []string{"claude", "--skip-boot", "run"}
	if upstream != "" {
		args = []string{"claude", "--skip-boot", "resume", upstream}
	}
	return append(append(args, "-p", "--output-format", "json"), option("--model", model)...)
}

func grokArgs(upstream, model string) []string {
	args := append([]string{"grok", "--skip-boot", "run", "--no-leader", "--output-format", "json"}, option("--model", model)...)
	return append(args, option("--resume", upstream)...)
}

func kimiArgs(upstream, model string) []string {
	args := append([]string{"kimi", "--skip-boot", "run", "--output-format", "stream-json"}, option("-m", model)...)
	return append(args, option("-S", upstream)...)
}

// daemonPermissionModeVersion is the hello capability: this wrapper passes a
// daemon session's permission mode on every turn (server gates plan on it).
const daemonPermissionModeVersion = 1

// nativeArgsWithPermissionMode adds a session-pinned native permission mode.
// Only "plan" emits a flag, for engines whose CLI accepts it per invocation
// (Claude, Grok); "default" relies on the host's posture-clamped settings, and
// Codex has no per-invocation plan mode, so it never gets the flag.
func nativeArgsWithPermissionMode(engine, upstream, model, mode string) []string {
	args := nativeArgs(engine, upstream, model)
	if strings.TrimSpace(mode) != "plan" || (engine != config.EngineClaude && engine != config.EngineGrok) {
		return args
	}
	return append(args, "--permission-mode", "plan")
}

// parseNativeOutput returns the final answer and the native session of a
// finished turn, or no answer if the engine did not complete the turn.
func parseNativeOutput(engine string, raw []byte) (reply, sessionID string) {
	adapter, ok := headlessEngines[engine]
	if !ok {
		return "", ""
	}
	return adapter.parse(raw)
}

func parseGrokOutput(raw []byte) (reply, sessionID string) {
	var result struct {
		Text       string `json:"text"`
		SessionID  string `json:"sessionId"`
		Type       string `json:"type"`
		StopReason string `json:"stopReason"`
	}
	if json.Unmarshal(bytes.TrimSpace(raw), &result) == nil && result.Type != "error" && (result.StopReason == "end_turn" || result.StopReason == "refusal") {
		return result.Text, result.SessionID
	}
	return "", ""
}

func parseClaudeOutput(raw []byte) (reply, sessionID string) {
	var result struct {
		Result    string `json:"result"`
		SessionID string `json:"session_id"`
		IsError   bool   `json:"is_error"`
		Subtype   string `json:"subtype"`
	}
	if json.Unmarshal(bytes.TrimSpace(raw), &result) == nil && !result.IsError && (result.Subtype == "" || result.Subtype == "success") {
		return result.Result, result.SessionID
	}
	return "", ""
}

func parseCodexOutput(raw []byte) (reply, sessionID string) {
	failed := false
	for _, line := range bytes.Split(raw, []byte("\n")) {
		var event map[string]any
		if json.Unmarshal(line, &event) != nil {
			continue
		}
		if event["type"] == "thread.started" {
			sessionID = stringArg(event, "thread_id")
		}
		if event["type"] == "turn.failed" {
			failed = true
		}
		item, _ := event["item"].(map[string]any)
		if event["type"] == "item.completed" && stringArg(item, "type") == "agent_message" {
			reply = stringArg(item, "text")
		}
	}
	if failed {
		reply = ""
	}
	return reply, sessionID
}
