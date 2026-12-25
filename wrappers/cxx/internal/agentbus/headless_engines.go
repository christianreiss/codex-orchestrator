package agentbus

import (
	"bytes"
	"encoding/json"
	"regexp"
	"strings"

	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/config"
)

// promptChannel is how an engine takes the prompt of a headless turn.
type promptChannel int

const (
	promptOnStdin promptChannel = iota
	promptInFile
	promptOnKimiStdin
)

// headlessEngine is everything a headless turn needs to know about one engine.
type headlessEngine struct {
	args   func(upstream, model, effort string) []string
	prompt promptChannel
	parse  func(raw []byte) (reply, sessionID string)
}

var headlessEngines = map[string]headlessEngine{
	config.EngineCodex:  {codexArgs, promptOnStdin, parseCodexOutput},
	config.EngineClaude: {claudeArgs, promptOnStdin, parseClaudeOutput},
	config.EngineGrok:   {grokArgs, promptInFile, parseGrokOutput},
	config.EngineKimi:   {kimiArgs, promptOnKimiStdin, parseKimiOutput},
}

// nativeArgs keeps the wrapper's lifecycle, auth and sync supervision while
// leaving stdout as the native machine-readable response: the boot and footer
// rendering would corrupt it. A session-pinned model (Fleet Advisor) is passed
// on every turn and wins over the host's model override.
func nativeArgs(engine, upstream string, model ...string) []string {
	pinned := ""
	if len(model) > 0 {
		pinned = model[0]
	}
	return nativeArgsWithEffort(engine, upstream, pinned, "")
}

// nativeArgsWithEffort also passes a session-pinned reasoning effort, the way
// each CLI takes one per invocation. Like an explicit --model it wins over the
// host's effort overrides; the fleet model policy still replaces a level the
// signed catalog does not list. Kimi has no effort flag: see headlessEffortEnv.
func nativeArgsWithEffort(engine, upstream, model, effort string) []string {
	adapter, ok := headlessEngines[engine]
	if !ok {
		return nil
	}
	return adapter.args(upstream, strings.TrimSpace(model), headlessEffort(effort))
}

// effortPattern admits a plain level name only. The server sends the values
// the engine's catalog lists; anything else is dropped, never forwarded.
var effortPattern = regexp.MustCompile(`^[a-z][a-z0-9_-]{0,31}$`)

func headlessEffort(effort string) string {
	effort = strings.ToLower(strings.TrimSpace(effort))
	if !effortPattern.MatchString(effort) {
		return ""
	}
	return effort
}

// headlessEffortEnv carries a pinned effort for Kimi Code, whose CLI has no
// effort option: ckx writes CKX_LAUNCH_EFFORT into the launch's private
// runtime config (thinking.effort), as the launchpad does; a host's
// Kimi-specific effort override still wins there. Kimi's runtime refuses every
// level but low, high and max, so any other value is dropped rather than
// failing the turn.
func headlessEffortEnv(engine, effort string) []string {
	effort = headlessEffort(effort)
	if engine != config.EngineKimi || effort != "low" && effort != "high" && effort != "max" {
		return nil
	}
	return []string{"CKX_LAUNCH_EFFORT=" + effort}
}

// option returns the flag with its value, or nothing for an empty value.
func option(flag, value string) []string {
	if value == "" {
		return nil
	}
	return []string{flag, value}
}

func codexArgs(upstream, model, effort string) []string {
	args := append([]string{"codex", "--skip-boot", "run"}, option("--model", model)...)
	if effort != "" {
		// -c, never --config: the wrapper takes --config as its own config
		// path. Root options apply to exec and exec resume alike.
		args = append(args, "-c", "model_reasoning_effort="+effort)
	}
	if upstream != "" {
		return append(args, "exec", "resume", "--json", "--skip-git-repo-check", upstream, "-")
	}
	return append(args, "exec", "--json", "--skip-git-repo-check", "-")
}

func claudeArgs(upstream, model, effort string) []string {
	// Use the wrapper's resume subcommand. Passing --resume after `run` would be
	// consumed as a wrapper-owned flag and turn the preceding `run` token into
	// native prompt text.
	args := []string{"claude", "--skip-boot", "run"}
	if upstream != "" {
		args = []string{"claude", "--skip-boot", "resume", upstream}
	}
	// Everything native goes behind "--": the clx parser reserves --verbose
	// (and --debug, -c, --resume, --config) for the wrapper before it, so a
	// bare --verbose never reached Claude, whose `-p --output-format
	// stream-json` then exited 1 at once (feedback 1f49125e). Behind "--" the
	// whole tail is passed through unchanged; nativeArgsWithPermissionMode
	// appends after it as well.
	// stream-json (which needs --verbose) instead of json: only it prints the
	// run's rate_limit_event lines, the one usage signal a headless run has.
	args = append(append(args, "--", "-p", "--output-format", "stream-json", "--verbose"), option("--model", model)...)
	return append(args, option("--effort", effort)...)
}

func grokArgs(upstream, model, effort string) []string {
	args := append([]string{"grok", "--skip-boot", "run", "--no-leader", "--output-format", "json"}, option("--model", model)...)
	args = append(args, option("--reasoning-effort", effort)...)
	return append(args, option("--resume", upstream)...)
}

func kimiArgs(upstream, model, _ string) []string {
	args := append([]string{"kimi", "--skip-boot", "run", "--output-format", "stream-json"}, option("-m", model)...)
	return append(args, option("-S", upstream)...)
}

// HeadlessArgs is the argv a headless turn passes to the cxx persona (after
// the executable). It is exported so the wrapper packages can prove their own
// flag grammar passes it to the native CLI intact.
func HeadlessArgs(engine, upstream, model, mode, effort string) []string {
	return nativeArgsWithPermissionMode(engine, upstream, model, mode, effort)
}

// daemonPermissionModeVersion is the hello capability: this wrapper passes a
// daemon session's permission mode on every turn (server gates plan on it).
const daemonPermissionModeVersion = 1

// daemonEffortVersion is the hello capability (effort_version): this wrapper
// passes a daemon session's pinned effort on every turn (server pins on it).
const daemonEffortVersion = 1

// nativeArgsWithPermissionMode adds a session-pinned native permission mode.
// Only "plan" emits a flag, for engines whose CLI accepts it per invocation
// (Claude, Grok); "default" relies on the host's posture-clamped settings, and
// Codex has no per-invocation plan mode, so it never gets the flag. An optional
// pinned effort is passed as nativeArgsWithEffort does.
func nativeArgsWithPermissionMode(engine, upstream, model, mode string, effort ...string) []string {
	pinned := ""
	if len(effort) > 0 {
		pinned = effort[0]
	}
	args := nativeArgsWithEffort(engine, upstream, model, pinned)
	if strings.TrimSpace(mode) != "plan" || (engine != config.EngineClaude && engine != config.EngineGrok) {
		return args
	}
	return append(args, "--permission-mode", "plan")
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
	type claudeResult struct {
		Type      string `json:"type"`
		Result    string `json:"result"`
		SessionID string `json:"session_id"`
		IsError   bool   `json:"is_error"`
		Subtype   string `json:"subtype"`
	}
	accept := func(r claudeResult) bool { return !r.IsError && (r.Subtype == "" || r.Subtype == "success") }
	var result claudeResult
	// One json object (older runs), else the stream-json lines: the last
	// result event ends the turn.
	if json.Unmarshal(bytes.TrimSpace(raw), &result) == nil {
		if accept(result) {
			return result.Result, result.SessionID
		}
		return "", ""
	}
	found := false
	for _, line := range bytes.Split(raw, []byte("\n")) {
		var event claudeResult
		if json.Unmarshal(bytes.TrimSpace(line), &event) == nil && event.Type == "result" {
			result, found = event, true
		}
	}
	if found && accept(result) {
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
