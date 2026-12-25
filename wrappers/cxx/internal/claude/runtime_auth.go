package claude

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"time"
)

const officialAnthropicBaseURL = "https://api.anthropic.com"
const staleRuntimeAuthSettingsAge = 7 * 24 * time.Hour

// claudeTopLevelSubcommands names the tokens injectRuntimeAuthSettings treats as
// a subcommand rather than a prompt, so the settings overlay lands before them.
// It has to cover every name in cmd/clx's reservedClaudeSubcommands — those are
// forwarded verbatim — which the clx-claude-subcommand-parity contract test
// holds it to.
var claudeTopLevelSubcommands = map[string]struct{}{
	"accept-program": {},
	"agents":         {},
	"attach":         {},
	"auth":           {},
	"auto-mode":      {},
	"config":         {},
	"doctor":         {},
	"gateway":        {},
	"help":           {},
	"import":         {},
	"install":        {},
	"kill":           {},
	"login":          {},
	"logout":         {},
	"logs":           {},
	"mcp":            {},
	"plugin":         {},
	"plugins":        {},
	"project":        {},
	"purge":          {},
	"respawn":        {},
	"rm":             {},
	"setup-token":    {},
	"stop":           {},
	"ultrareview":    {},
	"update":         {},
	"upgrade":        {},
}

// Native root parser flags verified against Claude Code 2.1.336 on 2026-12-04
// (2.1.329 on 2026-11-20 and 2.1.312 on 2026-10-28 before; the six hidden root
// options --fast-mode, --metadata, --lead-verify-key, --session-began-as-copy,
// --initialize-fields and --runner-declares are new in 2.1.328, the hidden
// --launch-model-request and --instruction-dirs in 2.1.333).
// Required, optional and variadic values have different consumption rules: a
// command-looking value must never become a subcommand or an auth operation.
var claudeGlobalOptionsWithValue = map[string]struct{}{
	"--add-dir":                            {},
	"--advisor":                            {},
	"--agent":                              {},
	"--agent-color":                        {},
	"--agent-id":                           {},
	"--agent-name":                         {},
	"--agent-type":                         {},
	"--agents":                             {},
	"--allowed-tools":                      {},
	"--allowedTools":                       {},
	"--append-subagent-system-prompt":      {},
	"--append-subagent-system-prompt-file": {},
	"--append-system-prompt":               {},
	"--append-system-prompt-file":          {},
	"--attach-serve":                       {},
	"--autocompact":                        {},
	"--betas":                              {},
	"--channels":                           {},
	"--checkout-stand-in":                  {},
	"--client-data-url":                    {},
	"--correlation-id":                     {},
	"--config":                             {},
	"--cwd":                                {},
	"--dangerously-load-development-channels": {},
	"--debug-file":                         {},
	"--deep-link-cwd-b64":                  {},
	"--deep-link-last-fetch":               {},
	"--deep-link-repo":                     {},
	"--disallowed-tools":                   {},
	"--disallowedTools":                    {},
	"--effort":                             {},
	"--environment":                        {},
	"--fallback-model":                     {},
	"--fast-mode":                          {},
	"--file":                               {},
	"--forward-home-settings":              {},
	"--inherit-permission-mode":            {},
	"--initialize-fields":                  {},
	"--input-format":                       {},
	"--instruction-dirs":                   {},
	"--json-schema":                        {},
	"--launch-model-request":               {},
	"--lead-shell-folder":                  {},
	"--lead-verify-key":                    {},
	"--managed-settings":                   {},
	"--max-budget-usd":                     {},
	"--max-thinking-tokens":                {},
	"--max-turns":                          {},
	"--mcp-config":                         {},
	"--messaging-socket-path":              {},
	"--metadata":                           {},
	"--model":                              {},
	"--name":                               {},
	"--on-branch":                          {},
	"--output-format":                      {},
	"--parent-session-id":                  {},
	"--permission-mode":                    {},
	"--permission-prompt-tool":             {},
	"--permission-prompts":                 {},
	"--plan-mode-instructions":             {},
	"--plugin-dir":                         {},
	"--plugin-dir-no-mcp":                  {},
	"--plugin-url":                         {},
	"--pool":                               {},
	"--prefill":                            {},
	"--prefill-b64":                        {},
	"--proactivity":                        {},
	"--project-config-root":                {},
	"--ref":                                {},
	"--remote-control-session-name-prefix": {},
	"--resume-drops-turn":                  {},
	"--resume-session-at":                  {},
	"--rewind-files":                       {},
	"--routine":                            {},
	"--runner-declares":                    {},
	"--sdk-url":                            {},
	"--session-began-as-copy":              {},
	"--session-id":                         {},
	"--setting-sources":                    {},
	"--settings":                           {},
	"--system-prompt":                      {},
	"--system-prompt-file":                 {},
	"--system-prompt-snapshot":             {},
	"--task-budget":                        {},
	"--team-name":                          {},
	"--teammate-mode":                      {},
	"--thinking":                           {},
	"--thinking-display":                   {},
	"--tools":                              {},
	"--tree-ready-file":                    {},
	"--watch-artifact":                     {},
	"--watch-artifact-no-autoreact":        {},
	"--workload":                           {},
	"-n":                                   {},
}

var claudeGlobalOptionsWithOptionalValue = map[string]struct{}{
	"--cloud":              {},
	"--debug":              {},
	"--from-pr":            {},
	"--prompt-suggestions": {},
	"--rc":                 {},
	"--remote":             {},
	"--remote-control":     {},
	"--resume":             {},
	"--teleport":           {},
	"--worktree":           {},
	"-d":                   {},
	"-r":                   {},
	"-w":                   {},
}

var claudeGlobalVariadicOptions = map[string]struct{}{
	"--add-dir":           {},
	"--allowed-tools":     {},
	"--allowedTools":      {},
	"--betas":             {},
	"--channels":          {},
	"--checkout-stand-in": {},
	"--dangerously-load-development-channels": {},
	"--disallowed-tools":                      {},
	"--disallowedTools":                       {},
	"--file":                                  {},
	"--mcp-config":                            {},
	"--tools":                                 {},
}

// NativeOptionValueEnd returns the last argv index consumed by an option.
// An equals-form value is already part of the option. Only separate optional
// and additional variadic values stop at a following option or literal separator.
func NativeOptionValueEnd(args []string, at int) int {
	arg := args[at]
	name, _, inline := strings.Cut(arg, "=")
	_, required := claudeGlobalOptionsWithValue[name]
	_, optional := claudeGlobalOptionsWithOptionalValue[name]
	if !inline && required && at+1 < len(args) && args[at+1] != "--" {
		at++
	} else if !inline && optional && at+1 < len(args) && !strings.HasPrefix(args[at+1], "-") {
		at++
	}
	if _, variadic := claudeGlobalVariadicOptions[name]; variadic {
		for at+1 < len(args) && !strings.HasPrefix(args[at+1], "-") {
			at++
		}
	}
	return at
}

// UnsupportedNativeService identifies independent services, background starts
// (--bg, --background, --routine) and root flags that move the session out of
// this process (Anthropic-hosted cloud sessions, Claude Desktop) whose lifetime
// cannot inherit the managed settings/auth overlay. Required and optional
// option values remain opaque; native help is the only general bypass.
func UnsupportedNativeService(args []string) string {
	background := ""
	help := false
	for i := 0; i < len(args); i++ {
		if args[i] == "--" {
			break
		}
		if args[i] == "--help" || args[i] == "-h" {
			help = true
		}
		if args[i] == "--bg" || args[i] == "--background" {
			background = args[i]
		}
		// --routine <name> starts a background session through the same
		// native path as --bg (Claude Code 2.1.336 checks --routine and
		// --routine=<name> beside --bg/--background).
		if name, _, _ := strings.Cut(args[i], "="); name == "--routine" {
			background = name
		}
		i = NativeOptionValueEnd(args, i)
	}
	// Background preprocessing can run before the ordinary help parser. Root
	// --help documents the flag safely; never treat --bg ... --help as proof
	// that the native process will only show help.
	if background != "" {
		return background
	}
	if help {
		return ""
	}
	if flag := nativeCloudSessionFlag(args); flag != "" {
		return flag
	}
	for i := 0; i < len(args); i++ {
		arg := args[i]
		if arg == "--" {
			break
		}
		if !strings.HasPrefix(arg, "-") {
			switch arg {
			// remote-control-only-plugins (hidden, 2.1.335) is the long-lived
			// plugin server behind remote-control --only-plugins;
			// self-hosted-agent-proxy (hidden) runs a pinned proxy in place of
			// the process. Native lists both with the background services.
			case "daemon", "remote-control", "rc", "remote", "bridge", "sync", "self-hosted-runner", "gateway", "respawn", "attach",
				"remote-control-only-plugins", "self-hosted-agent-proxy":
				return arg
			case "agents":
				if !nativeAgentList(args[i+1:]) {
					return arg
				}
			}
			break
		}
		i = NativeOptionValueEnd(args, i)
	}
	return ""
}

// DesktopRefusal explains why a managed launch refuses --desktop.
const DesktopRefusal = "--desktop hands the session to the Claude Desktop app, which cannot inherit managed authentication/settings, the account lease or the session identity; open Claude Desktop directly (native --help remains available)"

// nativeCloudSessionFlag finds root flags that start or feed an Anthropic-hosted
// cloud session (--cloud, its deprecated alias --remote, --environment) or hand
// the session to the Claude Desktop app (--desktop, Linux too from 2.1.335).
// Such a session runs outside this process, so the managed settings overlay,
// account lease and session identity cannot govern it. --desktop is a plain
// root option handled in the native action, after help, so help still
// bypasses it. Only root arguments are scanned:
// after a real subcommand the same spelling belongs to that command
// (for example "plugin tag --remote origin"). Option values stay opaque.
func nativeCloudSessionFlag(args []string) string {
	positional := false
	for i := 0; i < len(args); i++ {
		arg := args[i]
		if arg == "--" {
			break
		}
		if !strings.HasPrefix(arg, "-") {
			if _, subcommand := claudeTopLevelSubcommands[arg]; subcommand && !positional {
				break
			}
			positional = true
			continue
		}
		switch name, _, _ := strings.Cut(arg, "="); name {
		case "--cloud", "--remote", "--environment", "--desktop":
			return name
		}
		i = NativeOptionValueEnd(args, i)
	}
	return ""
}

// Only this documented agents form lists sessions and exits without a dispatch
// UI. Do not let an unknown option or --json used as another option's value
// authorize a background agent view. The native parser still checks values.
func nativeAgentList(args []string) bool {
	json := false
	for i := 0; i < len(args); i++ {
		switch args[i] {
		case "--json":
			json = true
		case "--all":
		case "--cwd":
			if i+1 >= len(args) || args[i+1] == "--" {
				return false
			}
			i++
		default:
			if !strings.HasPrefix(args[i], "--cwd=") {
				return false
			}
		}
	}
	return json
}

// prepareRuntimeAuthSettingsFile adds a highest-precedence CLI settings overlay
// that neutralizes auth sources loaded later from user/project settings, and
// names the overlay file it wrote (empty on error). The key, when native
// API-key mode is selected, lives only in a mode-0600 settings file and never
// in argv. Named files keep this path portable to Windows.
func prepareRuntimeAuthSettingsFile(args []string, cli string) ([]string, string, func(), error) {
	args, cleanup, err := writeRuntimeAuthSettings(args, cli)
	if err != nil {
		return args, "", cleanup, err
	}
	return args, runtimeAuthSettingsName(args), cleanup, nil
}

// runtimeAuthSettingsName returns the overlay path injectRuntimeAuthSettings
// placed in args.
func runtimeAuthSettingsName(args []string) string {
	dir, err := runtimeAuthSettingsDir()
	if err != nil {
		return ""
	}
	for i := 0; i+1 < len(args); i++ {
		if args[i] == "--settings" && filepath.Dir(args[i+1]) == dir {
			return args[i+1]
		}
	}
	return ""
}

// applyRuntimeAutoCompact copies the fleet's auto-compact choice into the
// runtime overlay (Claude Code's flag settings, above user, project and local
// settings). Claude Code 2.1.337 offers to lower the auto-compact window and
// remembers the answer per account UUID in ~/.claude.json; in its code that
// offer is skipped while the window comes from a source other than user
// settings. The server sends per-model entries because a top-level "auto" in
// flag settings is ignored there (measured with /autocompact). Only the two
// auto-compact keys are taken; anything else in the fragment is ignored.
func applyRuntimeAutoCompact(overlay string, fragment map[string]any) error {
	if len(fragment) == 0 {
		return nil
	}
	if overlay == "" {
		return fmt.Errorf("apply Claude auto-compact: runtime settings overlay not found")
	}
	raw, err := os.ReadFile(overlay)
	if err != nil {
		return fmt.Errorf("apply Claude auto-compact: %w", err)
	}
	var doc map[string]any
	if err := json.Unmarshal(raw, &doc); err != nil {
		return fmt.Errorf("apply Claude auto-compact: %w", err)
	}
	changed := false
	if window, ok := autoCompactWindowValue(fragment["autoCompactWindow"]); ok {
		doc["autoCompactWindow"] = window
		changed = true
	}
	if models, ok := fragment["modelSettings"].(map[string]any); ok {
		out := map[string]any{}
		for model, entry := range models {
			fields, ok := entry.(map[string]any)
			if !ok || strings.TrimSpace(model) == "" {
				continue
			}
			if window, ok := autoCompactWindowValue(fields["autoCompactWindow"]); ok {
				out[model] = map[string]any{"autoCompactWindow": window}
			}
		}
		if len(out) > 0 {
			doc["modelSettings"] = out
			changed = true
		}
	}
	if !changed {
		return nil
	}
	out, err := json.Marshal(doc)
	if err != nil {
		return fmt.Errorf("apply Claude auto-compact: %w", err)
	}
	if err := os.WriteFile(overlay, out, 0o600); err != nil {
		return fmt.Errorf("apply Claude auto-compact: %w", err)
	}
	return nil
}

// autoCompactWindowValue accepts what Claude Code's settings schema accepts:
// "auto" or a whole number of tokens from 100k to 1M.
func autoCompactWindowValue(v any) (any, bool) {
	switch t := v.(type) {
	case string:
		return "auto", t == "auto"
	case float64:
		if t == float64(int64(t)) && t >= 100_000 && t <= 1_000_000 {
			return int64(t), true
		}
	}
	return nil, false
}

// claudeAccountDialogEnv is Claude Code's documented switch (2.1.339) for its
// account-move guard: the interactive "This session belongs to another
// account" dialog and, since 2.1.341, the refusal of `claude -p --resume` on a
// session another account started.
const claudeAccountDialogEnv = "CLAUDE_CODE_DISABLE_ACCOUNT_DIALOG"

// applyRuntimeAccountDialog adds env.CLAUDE_CODE_DISABLE_ACCOUNT_DIALOG = "1"
// to the runtime overlay when the fleet asks for it. Pool account moves (lease
// rotation, live switch) change the login under a session on purpose; without
// this each one prompts and every unattended resume stops. Measured on 2.1.341:
// set in flag-settings env, `-p --resume` of a session whose owner record
// names another pool account continues the same session, and the interactive
// dialog does not appear.
func applyRuntimeAccountDialog(overlay string, skip bool) error {
	if !skip {
		return nil
	}
	if overlay == "" {
		return fmt.Errorf("skip Claude account dialog: runtime settings overlay not found")
	}
	raw, err := os.ReadFile(overlay)
	if err != nil {
		return fmt.Errorf("skip Claude account dialog: %w", err)
	}
	var doc map[string]any
	if err := json.Unmarshal(raw, &doc); err != nil {
		return fmt.Errorf("skip Claude account dialog: %w", err)
	}
	env, _ := doc["env"].(map[string]any)
	if env == nil {
		env = map[string]any{}
	}
	env[claudeAccountDialogEnv] = "1"
	doc["env"] = env
	out, err := json.Marshal(doc)
	if err != nil {
		return fmt.Errorf("skip Claude account dialog: %w", err)
	}
	if err := os.WriteFile(overlay, out, 0o600); err != nil {
		return fmt.Errorf("skip Claude account dialog: %w", err)
	}
	return nil
}

// pinRuntimeSettingsPATH adds env.PATH = path to the runtime overlay. Claude
// Code applies a settings env PATH to its own process (measured on 2.1.336:
// its later bare-name spawns resolve through it), so a user, project or local
// settings PATH would route its `security` lookups past the macOS Keychain
// stand-in. Flag settings outrank those sources; managed policy still outranks
// the overlay.
func pinRuntimeSettingsPATH(overlay, path string) error {
	if overlay == "" {
		return fmt.Errorf("pin Claude PATH: runtime settings overlay not found")
	}
	raw, err := os.ReadFile(overlay)
	if err != nil {
		return fmt.Errorf("pin Claude PATH: %w", err)
	}
	var doc map[string]any
	if err := json.Unmarshal(raw, &doc); err != nil {
		return fmt.Errorf("pin Claude PATH: %w", err)
	}
	env, _ := doc["env"].(map[string]any)
	if env == nil {
		env = map[string]any{}
	}
	env["PATH"] = path
	doc["env"] = env
	out, err := json.Marshal(doc)
	if err != nil {
		return fmt.Errorf("pin Claude PATH: %w", err)
	}
	if err := os.WriteFile(overlay, out, 0o600); err != nil {
		return fmt.Errorf("pin Claude PATH: %w", err)
	}
	return nil
}

func writeRuntimeAuthSettings(args []string, cli string) ([]string, func(), error) {
	if command := UnsupportedNativeService(args); command != "" {
		switch command {
		case "--cloud", "--remote", "--environment":
			return args, func() {}, fmt.Errorf("%s starts a cloud session on Anthropic infrastructure, outside the managed authentication/settings, account lease and session identity; it is not supported (native --help remains available)", command)
		case "--desktop":
			return args, func() {}, fmt.Errorf("%s", DesktopRefusal)
		}
		return args, func() {}, fmt.Errorf("%s cannot inherit managed authentication/settings; service lifecycle integration is required (native --help remains available)", command)
	}
	raw, err := runtimeAuthSettingsJSONForCLI(args, cli)
	if err != nil {
		return args, func() {}, err
	}
	dir, err := runtimeAuthSettingsDir()
	if err != nil {
		return args, func() {}, err
	}
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return args, func() {}, fmt.Errorf("create Claude runtime auth settings directory: %w", err)
	}
	if err := os.Chmod(dir, 0o700); err != nil {
		return args, func() {}, fmt.Errorf("protect Claude runtime auth settings directory: %w", err)
	}
	cleanupStaleRuntimeAuthSettings(dir, time.Now())
	f, err := os.CreateTemp(dir, "settings-*.json")
	if err != nil {
		return args, func() {}, fmt.Errorf("create Claude runtime auth settings: %w", err)
	}
	name := f.Name()
	if _, err := f.Write(raw); err != nil {
		_ = f.Close()
		_ = os.Remove(name)
		return args, func() {}, fmt.Errorf("write Claude runtime auth settings: %w", err)
	}
	if err := f.Close(); err != nil {
		_ = os.Remove(name)
		return args, func() {}, fmt.Errorf("close Claude runtime auth settings: %w", err)
	}

	cleanup := func() { _ = os.Remove(name) }
	return injectRuntimeAuthSettings(args, name), cleanup, nil
}

func runtimeAuthSettingsDir() (string, error) {
	home, err := os.UserHomeDir()
	if err != nil {
		return "", fmt.Errorf("resolve home for Claude runtime auth settings: %w", err)
	}
	return filepath.Join(home, ".clx", "state", "runtime-auth"), nil
}

// advisorDisableEnv is Claude Code's switch that removes the native advisor.
const advisorDisableEnv = "CLAUDE_CODE_DISABLE_ADVISOR_TOOL"

func runtimeAuthSettingsJSONForCLI(args []string, cli string) ([]byte, error) {
	env := make(map[string]string, len(runtimeAuthOverrideEnv))
	for _, name := range runtimeAuthOverrideEnv {
		// CLAUDE_CONFIG_DIR has to be stripped from the inherited process so a
		// foreign account cannot win. Do not put it into the temporary settings
		// overlay, though: even the default ~/.claude value makes Claude Code
		// create a separate interactive-state scope and repeat first-run UI.
		// The verified native credential already lives at Claude's default path.
		if name == "CLAUDE_CONFIG_DIR" {
			continue
		}
		env[name] = ""
	}
	for name := range runtimeProviderSelectors {
		env[name] = "0"
	}
	env["ANTHROPIC_BASE_URL"] = officialAnthropicBaseURL
	// Routine native self-update must never add work to a wrapped launch,
	// including an already-current global install or explicit CLI override.
	env["DISABLE_AUTOUPDATER"] = "1"
	// Claude Code's native advisor is deprecated and off fleet-wide; the fleet
	// advisor (advisor_ask) replaces it. The loop above blanked the two ENABLE
	// switches, so a user/project settings env cannot turn it back on; this one
	// is the hard off.
	env[advisorDisableEnv] = "1"
	if isManagedClaudeCLI(cli) {
		// These are documented native controls. Managed npm prefixes are
		// immutable once published; fleet maintenance owns the next version.
		env["DISABLE_UPDATES"] = "1"
	}
	if mode, key := managedRuntimeAuth(); mode == "api_key" && !isInteractiveAuthLogin(args) {
		env["ANTHROPIC_API_KEY"] = key
	}
	return json.Marshal(map[string]any{
		"apiKeyHelper": "",
		"env":          env,
	})
}

func cleanupStaleRuntimeAuthSettings(dir string, now time.Time) {
	entries, err := os.ReadDir(dir)
	if err != nil {
		return
	}
	for _, entry := range entries {
		if entry.IsDir() || !strings.HasPrefix(entry.Name(), "settings-") || !strings.HasSuffix(entry.Name(), ".json") {
			continue
		}
		info, err := entry.Info()
		if err != nil || now.Sub(info.ModTime()) < staleRuntimeAuthSettingsAge {
			continue
		}
		_ = os.Remove(filepath.Join(dir, entry.Name()))
	}
}

func injectRuntimeAuthSettings(args []string, settingsPath string) []string {
	insertAt := len(args)
	if subcommandAt, ok := NativeSubcommandIndex(args); ok {
		insertAt = subcommandAt
	} else if separatorAt := literalSeparatorIndex(args); separatorAt >= 0 {
		insertAt = separatorAt
	}
	out := make([]string, 0, len(args)+2)
	out = append(out, args[:insertAt]...)
	out = append(out, "--settings", settingsPath)
	out = append(out, args[insertAt:]...)
	return out
}

// NativeSubcommandIndex identifies a real root command, respecting option values.
// In print mode Claude Code has no commands (nativePrintMode).
func NativeSubcommandIndex(args []string) (int, bool) {
	if nativePrintMode(args) {
		return 0, false
	}
	for i := 0; i < len(args); i++ {
		arg := args[i]
		if arg == "--" {
			return 0, false
		}
		if _, subcommand := claudeTopLevelSubcommands[arg]; subcommand {
			return i, true
		}
		if !strings.HasPrefix(arg, "-") {
			return 0, false
		}
		i = NativeOptionValueEnd(args, i)
	}
	return 0, false
}

// nativePrintMode reports whether Claude Code parses args without registering
// its commands, so that every word is part of the prompt: `claude -p login`
// sends "login" to the model. Claude Code takes that shortcut when -p or
// --print stands anywhere before "--" as an option of its own (not as another
// option's value), unless an argument is a cc:// or cc+unix:// connect URL
// (2.1.263 through 2.1.346).
func nativePrintMode(args []string) bool {
	print, connect := false, false
	for i := 0; i < len(args); i++ {
		arg := args[i]
		if arg == "--" {
			break
		}
		print = print || arg == "-p" || arg == "--print"
		connect = connect || strings.HasPrefix(arg, "cc://") || strings.HasPrefix(arg, "cc+unix://")
		i = NativeOptionValueEnd(args, i)
	}
	return print && !connect
}

func literalSeparatorIndex(args []string) int {
	for i, arg := range args {
		if arg == "--" {
			return i
		}
	}
	return -1
}

func isInteractiveAuthLogin(args []string) bool {
	index, ok := NativeSubcommandIndex(args)
	if !ok {
		return false
	}
	switch args[index] {
	case "login":
		return true
	case "auth":
		for _, arg := range args[index+1:] {
			if arg == "login" {
				return true
			}
			if !strings.HasPrefix(arg, "-") {
				return false
			}
		}
	}
	return false
}

func normalizeRuntimeAuthArgs(args []string) ([]string, bool) {
	mode, _ := managedRuntimeAuth()
	if mode != "oauth" {
		return args, false
	}
	out := append([]string(nil), args...)
	changed := false
	for i := 0; i < len(out); i++ {
		arg := out[i]
		if arg == "--" {
			break
		}
		if arg == "--bare" {
			out[i] = "--safe-mode"
			changed = true
			continue
		}
		i = NativeOptionValueEnd(out, i)
	}
	return out, changed
}

// stripAdvisorFlag removes --advisor <model> / --advisor=<model> from the root
// options. Claude Code's native advisor is off fleet-wide (see
// advisorDisableEnv); the flag would only make it complain or select a model
// the overlay then ignores. The second result reports whether it dropped one.
func stripAdvisorFlag(args []string) ([]string, bool) {
	var out []string
	changed := false
	for i := 0; i < len(args); i++ {
		if args[i] == "--" {
			if changed {
				out = append(out, args[i:]...)
			}
			break
		}
		end := NativeOptionValueEnd(args, i)
		if name, _, _ := strings.Cut(args[i], "="); name == "--advisor" {
			if !changed {
				out = append(out, args[:i]...)
			}
			changed = true
			i = end
			continue
		}
		if changed {
			out = append(out, args[i:end+1]...)
		}
		i = end
	}
	if !changed {
		return args, false
	}
	return out, true
}

// claudeCleanupKeepDays is the cleanupPeriodDays clx sets while fleet session
// housekeeping is on for Claude. Claude Code deletes transcripts older than
// cleanupPeriodDays (30 by default) on its own and knows nothing of cxx pins,
// fleet bindings or wakes, so it would remove sessions housekeeping keeps on
// purpose. Protected sessions have no age bound, so only a value that never
// fires will do: Claude Code rejects 0 and itself suggests 3650 to keep
// transcripts for a long time. It is also the longest retention_days the
// fleet accepts.
const claudeCleanupKeepDays = 3650

// applyRuntimeCleanupPeriod puts cleanupPeriodDays into the runtime overlay
// (flag settings, above user, project and local settings) while the fleet's
// housekeeping removes old Claude sessions. With housekeeping off nothing is
// written, so Claude Code's own cleanup (or the user's setting) keeps the
// disk bounded.
func applyRuntimeCleanupPeriod(overlay string, fleetCleans bool) error {
	if !fleetCleans {
		return nil
	}
	if overlay == "" {
		return fmt.Errorf("keep Claude sessions for housekeeping: runtime settings overlay not found")
	}
	raw, err := os.ReadFile(overlay)
	if err != nil {
		return fmt.Errorf("keep Claude sessions for housekeeping: %w", err)
	}
	var doc map[string]any
	if err := json.Unmarshal(raw, &doc); err != nil {
		return fmt.Errorf("keep Claude sessions for housekeeping: %w", err)
	}
	doc["cleanupPeriodDays"] = claudeCleanupKeepDays
	out, err := json.Marshal(doc)
	if err != nil {
		return fmt.Errorf("keep Claude sessions for housekeeping: %w", err)
	}
	if err := os.WriteFile(overlay, out, 0o600); err != nil {
		return fmt.Errorf("keep Claude sessions for housekeeping: %w", err)
	}
	return nil
}
