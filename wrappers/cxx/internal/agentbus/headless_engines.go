package agentbus

import (
	"bytes"
	"encoding/json"
	"strings"

	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/config"
)

func nativeArgs(engine, upstream string, model ...string) []string {
	// Keep wrapper lifecycle/auth/sync supervision while leaving stdout as the
	// native machine-readable response. Boot/footer rendering would corrupt the
	// single JSON document returned by Claude's print mode.
	args := []string{engine, "--skip-boot", "run"}
	// A session-pinned model (Fleet Advisor) is passed on every turn, first and
	// resumed. An explicit flag also wins over the host's model override.
	pinned := ""
	if len(model) > 0 {
		pinned = strings.TrimSpace(model[0])
	}
	if engine == config.EngineCodex {
		if pinned != "" {
			args = append(args, "--model", pinned)
		}
		args = append(args, "exec")
		if upstream != "" {
			return append(args, "resume", "--json", "--skip-git-repo-check", upstream, "-")
		}
		return append(args, "--json", "--skip-git-repo-check", "-")
	}
	if engine == config.EngineKimi {
		args = append(args, "--output-format", "stream-json")
		if pinned != "" {
			args = append(args, "-m", pinned)
		}
		if upstream != "" {
			args = append(args, "-S", upstream)
		}
		return args
	}
	if engine == config.EngineGrok {
		args = append(args, "--no-leader", "--output-format", "json")
		if pinned != "" {
			args = append(args, "--model", pinned)
		}
		if upstream != "" {
			args = append(args, "--resume", upstream)
		}
		return args
	}
	if engine != config.EngineClaude {
		return nil
	}
	if upstream != "" {
		// Use the wrapper's resume subcommand. Passing --resume after `run`
		// would be consumed as a wrapper-owned flag and turn the preceding `run`
		// token into native prompt text.
		args = append(args[:2], "resume", upstream, "-p", "--output-format", "json")
	} else {
		args = append(args, "-p", "--output-format", "json")
	}
	if pinned != "" {
		args = append(args, "--model", pinned)
	}
	return args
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

func parseNativeOutput(engine string, raw []byte) (reply, sessionID string) {
	if engine == config.EngineKimi {
		return parseKimiOutput(raw)
	}
	if engine == config.EngineGrok {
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
	if engine == config.EngineClaude {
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
	if engine != config.EngineCodex {
		return "", ""
	}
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
