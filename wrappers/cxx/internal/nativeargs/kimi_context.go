package nativeargs

import (
	"maps"
	"strings"
)

// Generated from the checked-in Kimi Code 2.11.0 help snapshot and versioned commands.ts. Scope matters:
// -y is --yolo at the root and --yes under export/fork/update; --host is
// optional for web/server/remote but required for vis. `server` and
// `install-app` are hidden commands (absent from root help) in 2.7.x. 2.9.0
// added the hidden root options -w/--worktree [name] and --worktree-base <ref>.
// 2.11.0 added --stdin and --file, the prompt sources of a bare -p, and made
// the value of -p optional. The table keeps it required: older releases take
// any next token as the prompt.
var kimiCommands = strings.Fields("export fork provider session acp web server rc remote login doctor vis install-desktop install-app app migrate import-sessions upgrade update help exec-server __plugin_run_node __update_download")
var kimiScopedOptions = map[string]map[string]spec{
	"": {
		"-V":                {"--version", 0},
		"--version":         {"--version", 0},
		"-S":                {"--session", optional},
		"--session":         {"--session", optional},
		"-r":                {"--session", optional},
		"--resume":          {"--session", optional},
		"-c":                {"--continue", 0},
		"--continue":        {"--continue", 0},
		"-C":                {"--continue", 0},
		"-y":                {"--yolo", 0},
		"--yolo":            {"--yolo", 0},
		"--yes":             {"--yolo", 0},
		"--auto-approve":    {"--yolo", 0},
		"--auto":            {"--auto", 0},
		"-m":                {"--model", required},
		"--model":           {"--model", required},
		"-p":                {"--prompt", optionalPrompt},
		"--prompt":          {"--prompt", optionalPrompt},
		"--stdin":           {"--stdin", 0},
		"--file":            {"--file", required},
		"--output-format":   {"--output-format", required},
		"--skills-dir":      {"--skills-dir", required},
		"--agent":           {"--agent", required},
		"--agent-file":      {"--agent-file", required},
		"--add-dir":         {"--add-dir", required},
		"--plan":            {"--plan", 0},
		"--environment":     {"--environment", required},
		"--environment-cwd": {"--environment-cwd", required},
		"-w":                {"--worktree", optional},
		"--worktree":        {"--worktree", optional},
		"--worktree-base":   {"--worktree-base", required},
		"-h":                {"--help", 0},
		"--help":            {"--help", 0},
	},
	"export": {
		"-o":                      {"--output", required},
		"--output":                {"--output", required},
		"-y":                      {"--yes", 0},
		"--yes":                   {"--yes", 0},
		"--no-include-global-log": {"--no-include-global-log", 0},
		"-h":                      {"--help", 0},
		"--help":                  {"--help", 0},
	},
	"fork": {
		"--cwd":  {"--cwd", required},
		"-y":     {"--yes", 0},
		"--yes":  {"--yes", 0},
		"-h":     {"--help", 0},
		"--help": {"--help", 0},
	},
	"provider": {
		"-h":     {"--help", 0},
		"--help": {"--help", 0},
	},
	"session": {
		"-h":     {"--help", 0},
		"--help": {"--help", 0},
	},
	"acp": {
		"--login":  {"--login", 0},
		"--region": {"--region", required},
		"-h":       {"--help", 0},
		"--help":   {"--help", 0},
	},
	"web": {
		"--port":                  {"--port", required},
		"--host":                  {"--host", optional},
		"--allowed-host":          {"--allowed-host", variadic},
		"--insecure-no-tls":       {"--insecure-no-tls", 0},
		"--allow-remote-shutdown": {"--allow-remote-shutdown", 0},
		"--dangerous-bypass-auth": {"--dangerous-bypass-auth", 0},
		"--log-level":             {"--log-level", required},
		"--web-title":             {"--web-title", required},
		"--rc":                    {"--rc", 0},
		"--remote-control":        {"--rc", 0},
		"--no-open":               {"--no-open", 0},
		"--json":                  {"--json", 0},
		"-h":                      {"--help", 0},
		"--help":                  {"--help", 0},
	},
	"server": {
		"--port":                  {"--port", required},
		"--host":                  {"--host", optional},
		"--allowed-host":          {"--allowed-host", variadic},
		"--insecure-no-tls":       {"--insecure-no-tls", 0},
		"--allow-remote-shutdown": {"--allow-remote-shutdown", 0},
		"--dangerous-bypass-auth": {"--dangerous-bypass-auth", 0},
		"--log-level":             {"--log-level", required},
		"--web-title":             {"--web-title", required},
		"--rc":                    {"--rc", 0},
		"--remote-control":        {"--rc", 0},
		"--open":                  {"--open", 0},
		"--json":                  {"--json", 0},
		"-h":                      {"--help", 0},
		"--help":                  {"--help", 0},
	},
	"rc": {
		"--port":                  {"--port", required},
		"--host":                  {"--host", optional},
		"--allowed-host":          {"--allowed-host", variadic},
		"--insecure-no-tls":       {"--insecure-no-tls", 0},
		"--allow-remote-shutdown": {"--allow-remote-shutdown", 0},
		"--dangerous-bypass-auth": {"--dangerous-bypass-auth", 0},
		"--log-level":             {"--log-level", required},
		"--web-title":             {"--web-title", required},
		"--no-open":               {"--no-open", 0},
		"-h":                      {"--help", 0},
		"--help":                  {"--help", 0},
	},
	"login": {
		"--region": {"--region", required},
		"-h":       {"--help", 0},
		"--help":   {"--help", 0},
	},
	"doctor": {
		"-h":     {"--help", 0},
		"--help": {"--help", 0},
	},
	"vis": {
		"--port":    {"--port", required},
		"--host":    {"--host", required},
		"--no-open": {"--no-open", 0},
		"-h":        {"--help", 0},
		"--help":    {"--help", 0},
	},
	"app": {
		"-h":     {"--help", 0},
		"--help": {"--help", 0},
	},
	"migrate": {
		"--run":         {"--run", 0},
		"--config-only": {"--config-only", 0},
		"-h":            {"--help", 0},
		"--help":        {"--help", 0},
	},
	"upgrade": {
		"-y":     {"--yes", 0},
		"--yes":  {"--yes", 0},
		"-h":     {"--help", 0},
		"--help": {"--help", 0},
	},
	"provider list": {
		"--json": {"--json", 0},
		"-h":     {"--help", 0},
		"--help": {"--help", 0},
	},
	"provider add": {
		"--api-key": {"--api-key", required},
		"-h":        {"--help", 0},
		"--help":    {"--help", 0},
	},
	"provider remove": {
		"-h":     {"--help", 0},
		"--help": {"--help", 0},
	},
	"session list": {
		"--cwd":      {"--cwd", required},
		"--all":      {"--all", 0},
		"--archived": {"--archived", 0},
		"--limit":    {"--limit", required},
		"--json":     {"--json", 0},
		"-h":         {"--help", 0},
		"--help":     {"--help", 0},
	},
	"provider catalog": {
		"-h":     {"--help", 0},
		"--help": {"--help", 0},
	},

	"provider catalog list": {
		"--filter": {"--filter", required},
		"--url":    {"--url", required},
		"--json":   {"--json", 0},
		"-h":       {"--help", 0},
		"--help":   {"--help", 0},
	},
	"provider catalog add": {
		"--api-key":       {"--api-key", required},
		"--default-model": {"--default-model", required},
		"--base-url":      {"--base-url", required},
		"--url":           {"--url", required},
		"-h":              {"--help", 0},
		"--help":          {"--help", 0},
	},
	"exec-server": {
		"--listen": {"--listen", required},
		"-h":       {"--help", 0},
		"--help":   {"--help", 0},
	},
	"__update_download": {
		"--manual":         {"--manual", 0},
		"--switch-channel": {"--switch-channel", 0},
		"--channel":        {"--channel", required},
		"-h":               {"--help", 0},
		"--help":           {"--help", 0},
	},

	"doctor config": {
		"-h":     {"--help", 0},
		"--help": {"--help", 0},
	},

	"doctor path": {
		"--fix":  {"--fix", 0},
		"-h":     {"--help", 0},
		"--help": {"--help", 0},
	},

	"doctor tui": {
		"-h":     {"--help", 0},
		"--help": {"--help", 0},
	},

	"web rotate-token": {
		"-h":     {"--help", 0},
		"--help": {"--help", 0},
	},

	"server kill": {
		"-h":     {"--help", 0},
		"--help": {"--help", 0},
	},

	"server rotate-token": {
		"-h":     {"--help", 0},
		"--help": {"--help", 0},
	},

	// Hidden 2.7.x internal stdio bridge; --probe is a boolean.
	"server ensure-daemon": {
		"--probe": {"--probe", 0},
		"-h":      {"--help", 0},
		"--help":  {"--help", 0},
	},

	"install-app": {
		"-h":     {"--help", 0},
		"--help": {"--help", 0},
	},
}
var kimi = kimiScopedOptions[""]
var kimiChildren = map[string]string{"provider": "add remove list catalog help", "provider catalog": "list add help", "session": "list help", "web": "rotate-token", "server": "rotate-token kill ensure-daemon", "doctor": "path config tui"}

// kimiPromptSource reports 2.11.0's --stdin or --file. Without one, 2.11.0
// cannot run a bare -p followed by an option (help and version aside), so such
// argv keeps the older reading in which that token is the prompt.
func kimiPromptSource(args []string) bool {
	for _, arg := range args {
		if arg == "--" {
			break
		}
		if flag, _, _ := strings.Cut(arg, "="); flag == "--stdin" || flag == "--file" {
			return true
		}
	}
	return false
}

func kimiTable(path string) map[string]spec {
	table := maps.Clone(kimi)
	if path == "remote" {
		path = "rc"
	}
	if path == "update" {
		path = "upgrade"
	}
	maps.Copy(table, kimiScopedOptions[path])
	return table
}
func kimiOptionTable(args []string, at int) map[string]spec {
	path := ""
	for i := 0; i < at && args[i] != "--"; i++ {
		if strings.HasPrefix(args[i], "-") {
			_, _, i = optionFromTable("kimi", args, i, kimiTable(path))
			continue
		}
		if path == "" {
			if containsWord(kimiCommands, args[i]) {
				path = args[i]
			}
		} else if containsWord(strings.Fields(kimiChildren[path]), args[i]) {
			path += " " + args[i]
		}
	}
	return kimiTable(path)
}
