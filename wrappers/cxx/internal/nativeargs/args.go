// Package nativeargs describes argument boundaries shared by managed native
// dispatch, identity and workspace readers. It does not rewrite or validate argv;
// the native parser remains responsible for syntax and value validation.
package nativeargs

import "strings"

type arity uint8

const (
	required arity = iota + 1
	optional
	variadic
	// optionalPrompt is Kimi's -p [prompt]: it takes the next token, except a
	// dash token beside a 2.11.0 prompt source, which is then an option.
	optionalPrompt
)

type spec struct {
	name  string
	arity arity
}

// Sources: Codex rust-v0.174.0 SharedCliOptions/TuiCli/exec cli.rs (help snapshot re-verified against 0.180.0: testdata/codex-0.180-value-options.json) and Grok Build 1.0.70
// help/PagerArgs (worker options re-checked against 1.0.77; the complete help tree against 1.0.116, testdata/grok-1.0.116-help.json). Comma-delimited vectors take one argv value unless num_args
// explicitly says otherwise. An attached/equal value ends a variadic occurrence.
var codex = map[string]spec{}
var grok = map[string]spec{}

func init() {
	add := func(dst map[string]spec, count arity, names ...string) {
		for _, name := range names {
			dst[name] = spec{names[0], count}
		}
	}
	for _, names := range [][]string{
		{"--config", "-c"},
		{"--model", "-m"},
		{"--profile", "-p"},
		{"--cd", "-C"},
		{"--ask-for-approval", "-a"},
		{"--sandbox", "-s"},
		{"--enable"},
		{"--disable"},
		{"--local-provider"},
		{"--remote"},
		{"--remote-auth-token-env"},
		{"--add-dir"},
		{"--output-schema"},
		{"--output-last-message", "-o"},
		{"--experimental_issuer"},
		{"--experimental_client-id"},
		{"--listen"}, {"--staging-dir"},
		{"--thread-source"}, {"--cyber-access-program"}, {"--color"}, {"--base"}, {"--commit"}, {"--title"},
		// Codex 0.167.0 queue/migrate-rollouts and utility or refused commands.
		// Readers stop interpreting semantics there, but values stay opaque.
		{"--thread"}, {"--message"}, {"--max-mib-per-second"},
		{"--permission-profile", "-P"}, {"--sandbox-state-json"}, {"--sandbox-state-readable-root"},
		{"--env"}, {"--url"}, {"--bearer-token-env-var"}, {"--scopes"},
		{"--oauth-client-id"}, {"--oauth-client-secret"}, {"--oauth-client-registration"}, {"--oauth-resource"},
		{"--startup-client-info"}, {"--cloud-skills-snapshot"}, {"--code-mode-host"},
		{"--ws-auth"}, {"--ws-token-file"}, {"--ws-token-sha256"}, {"--ws-shared-secret-file"}, {"--ws-issuer"}, {"--ws-audience"}, {"--ws-max-clock-skew-seconds"},
		{"--linux-sandbox-pid-namespace"}, {"--concurrent-requests"}, {"--remote-transport"}, {"--environment-id"}, {"--name"},
		{"--aws-profile"}, {"--aws-region"}, {"--aws-service"}, {"--chatgpt-account-id"},
		// Nested 0.169 utility help (including refused service commands).
		// 0.171 `exec-server [forward] --tcp-upstream-proxy <HOST:PORT>`.
		{"--tcp-upstream-proxy"},
		{"--sock"}, {"--ref"}, {"--sparse"}, {"--connect"}, {"--out"}, {"--prettier"},
		{"--attempts"}, {"--attempt"}, {"--branch"}, {"--limit"}, {"--cursor"},
		// `plugin add -m` shares -m (and its required arity) with --model.
		{"--marketplace"},
		// Codex 0.180 exec/review conversation flags and app-server startup.
		{"--effort"}, {"--verbosity"}, {"--reasoning-summary"}, {"--service-tier"}, {"--web-search"}, {"--approvals-reviewer"},
		{"--forced-login-method"}, {"--log-dir"},
	} {
		add(codex, required, names...)
	}
	add(codex, variadic, "--image", "-i")
	add(codex, optional, "--api-key")
	add(grok, 0, "--debug")
	for _, names := range [][]string{
		{"--model", "-m"},
		{"--system-prompt-file"}, // 1.0.91+ <PATH>
		{"--rules", "--append-system-prompt"},
		// 1.0.97 split `--system-prompt <PROMPT_OR_PATH>` (file text or the
		// value itself) from `--system-prompt-override <PROMPT>`; both require
		// one value, so the arity of older hosts is unchanged.
		{"--system-prompt-override"},
		{"--system-prompt"},
		{"--reasoning-effort", "--effort"},
		{"--allow", "--allowedTools", "--allowed-tools"},
		{"--deny", "--disallowedTools"},
		{"--cwd"}, {"--add-dir"},
		{"--debug-file"},
		{"--leader-socket"},
		{"--agent"},
		{"--agents"},
		{"--prompt-file"},
		{"--prompt-json"},
		{"--output-format"},
		{"--json-schema"},
		{"--max-turns"},
		{"--permission-mode"},
		{"--tools"},
		{"--disallowed-tools"},
		{"--session-id", "-s"},
		{"--sandbox"},
		{"--worktree-ref", "--ref"},
		{"--load"},
		{"--compaction-mode"},
		{"--compaction-detail"},
		{"--background-wait-timeout"},
		{"--storage-mode"},
		{"--client-identifier"},
		{"--hunk-tracker-mode"},
		{"--installer"},
		{"--local-workspace-attach"},
		{"--local-workspace-cwd"},
		{"--name"}, {"--worker-dir"}, {"--max-agents"}, {"--pool-name"}, {"--label"}, {"--labels-file"},
		{"--api-key"}, {"--auth-token-file"}, {"--on-session-start"}, {"--on-session-end"}, {"--management-addr"}, {"--idle-release-timeout"},
		{"--cursor-worker-name"}, {"--cursor-worker-dir"}, {"--cursor-worker-max-agents"},
		// Grok Build 1.0.77 `[leader] worker [start|status|stop|controller]`.
		{"--mcp-tool-timeout"}, {"--data-dir"}, {"--warm-idle"},
		{"--pid"}, {"--spawn"}, {"--repository"}, {"--identity-audience"}, {"--endpoint"},
		{"--redirect-dir"}, {"--repo"}, {"--type"}, {"--max-age"}, {"--out"},
		{"--transport", "-t"}, {"--scope"}, {"--env", "-e"}, {"--header", "-H"},
		{"--branch", "-b"}, {"--limit", "-n"}, {"--output", "-o"},
		{"--agent-profile"}, {"--plugin-dir"}, {"--grok-ws-origin"}, {"--grok-ws-url"}, {"--cli-chat-proxy-base-url"}, {"--xai-api-base-url"}, {"--bind"}, {"--secret"}, {"--remote"},
	} {
		add(grok, required, names...)
	}
	// `-p/--single/--print [PROMPT]` is optional-valued from 1.0.91; the stable
	// 1.0.89 declared it required. The two only differ when the next token starts
	// with `-`, which 1.0.89 rejected natively, so this cannot weaken stable
	// behaviour. A bare `-` and non-flag words are still consumed as the prompt.
	add(grok, optional, "--single", "-p", "--print")
	add(grok, optional, "--resume", "-r")
	// 1.0.113+ `--fork [<SESSION_ID_OR_TITLE>]`. Older releases reject the flag
	// before reading a command, so no launch they accept changes meaning.
	add(grok, optional, "--fork")
	add(grok, optional, "--worktree", "-w")
	add(grok, optional, "--local-workspace")
	add(grok, optional, "--pool")
	add(grok, optional, "--wait") // 1.0.77 worker `--wait [<SECONDS>]`
	// Boolean aliases also need canonical names for headless/security readers.
	for _, names := range [][]string{
		{"--continue", "-c"},
		{"--always-approve", "--yolo", "--dangerously-skip-permissions"},
		{"--version", "-v", "-V"},
		{"--help", "-h"},
		// Native sign-in requests (root --force-login hidden, --oauth; agent --reauth).
		{"--force-login"}, {"--oauth"},
		{"--reauth", "----reauthenticate"},
	} {
		add(grok, 0, names...)
	}
	add(codex, 0, "--help", "-h")
	add(codex, 0, "--version", "-V")
}

// Option returns canonical name, first value (if any), and the last consumed
// index. Required values are kept opaque even when malformed/flag-shaped, so
// auxiliary readers never reinterpret them as managed control instructions.
func Option(engine string, args []string, at int) (name, value string, end int) {
	end = at
	if at < 0 || at >= len(args) || args[at] == "--" {
		return "", "", end
	}
	return optionFromTable(engine, args, at, optionTable(engine, args, at))
}

// optionFromTable reads one token using an already selected command scope.
// Grok prefix discovery calls this directly, avoiding recursive Option scans.
func optionFromTable(engine string, args []string, at int, table map[string]spec) (name, value string, end int) {
	end = at
	raw := args[at]
	flag, inline, equal := strings.Cut(raw, "=")
	s, ok := table[flag]
	attached := false
	if !ok && strings.HasPrefix(raw, "-") && !strings.HasPrefix(raw, "--") && len(raw) > 2 {
		// Short booleans may be grouped before an option with a value (-cptext).
		for offset := 1; offset < len(raw); offset++ {
			next, found := table["-"+raw[offset:offset+1]]
			if !found {
				ok = false
				break
			}
			s, ok = next, true
			if next.arity != 0 {
				if offset+1 < len(raw) {
					inline = strings.TrimPrefix(raw[offset+1:], "=")
					attached = true
				}
				break
			}
		}
	}

	if !ok {
		return raw, "", end
	}
	name = s.name
	if equal || attached {
		return name, inline, end
	}
	if s.arity == required && at+1 < len(args) && args[at+1] != "--" {
		return name, args[at+1], at + 1
	}
	if s.arity == optional && at+1 < len(args) && (args[at+1] == "-" || !strings.HasPrefix(args[at+1], "-")) {
		return name, args[at+1], at + 1
	}
	if s.arity == optionalPrompt && at+1 < len(args) && args[at+1] != "--" &&
		(args[at+1] == "-" || !strings.HasPrefix(args[at+1], "-") || !kimiPromptSource(args)) {
		return name, args[at+1], at + 1
	}
	if s.arity == variadic && engine != "grok" && s.name == "--image" && codexNestedSessionAt(args, at) {
		// Codex exec resume|fork declare -i/--image with num_args = 1.
		if at+1 < len(args) && args[at+1] != "--" {
			return name, args[at+1], at + 1
		}
		return
	}
	if s.arity == variadic {
		for end+1 < len(args) && (args[end+1] == "-" || !strings.HasPrefix(args[end+1], "-")) {
			end++
		}
		if end > at {
			value = args[at+1]
		}
	}
	return
}

// codexNestedSessionAt reports whether args[at] belongs to a nested
// `exec|e resume|fork` command. Only the strict prefix is classified, so an
// image list before the nested command keeps its shared 1.. cardinality and the
// recursion through Command/Option always works on a shorter slice.
func codexNestedSessionAt(args []string, at int) bool {
	prefix := args[:at]
	command, index := Command("codex", prefix)
	if command != "exec" && command != "e" {
		return false
	}
	nested, _ := Command("codex", prefix[index+1:])
	return nested == "resume" || nested == "fork"
}

func ValueEnd(engine string, args []string, at int) int {
	_, _, end := Option(engine, args, at)
	return end
}
func Value(engine string, args []string, names ...string) string {
	value := ""
	for i := 0; i < len(args) && args[i] != "--"; i++ {
		name, v, end := Option(engine, args, i)
		for _, want := range names {
			if name == want {
				value = v
			}
		}
		i = end
	}
	return value
}
func Has(engine string, args []string, names ...string) bool {
	for i := 0; i < len(args) && args[i] != "--"; i++ {
		name, _, end := Option(engine, args, i)
		table := optionTable(engine, args, i)
		candidates := []string{name}
		raw := args[i]
		if strings.HasPrefix(raw, "-") && !strings.HasPrefix(raw, "--") && len(raw) > 2 {
			for offset := 1; offset < len(raw); offset++ {
				s, ok := table["-"+raw[offset:offset+1]]
				if !ok {
					break
				}
				candidates = append(candidates, s.name)
				if s.arity != 0 {
					break
				}
			}
		}
		for _, want := range names {
			canonical := want
			if s, ok := table[want]; ok {
				canonical = s.name
			}
			for _, candidate := range candidates {
				if candidate == canonical {
					return true
				}
			}
		}

		i = end
	}
	return false
}

var codexCommands = strings.Fields("exec e review login logout mcp app-server completion sandbox debug apply a resume fork cloud features help agents archive unarchive delete queue plugin remote-control exec-server migrate-rollouts migrate-nfs-db update doctor")

// IsCodexCommand reports a native Codex subcommand name (as opposed to a
// prompt or profile positional).
func IsCodexCommand(name string) bool {
	for _, cmd := range codexCommands {
		if cmd == name {
			return true
		}
	}
	return false
}

var grokCommands = strings.Fields("agent clone completions cursor-worker worker dashboard doctor du disk-usage export help inspect leader login logout mcp memory models plugin sessions setup trace update usage version v worktree wrap install upgrade")

// Command returns an unconsumed native command. Grok uses the current variadic
// prompt grammar; the dispatch boundary adapts earlier installed versions. Unknown Codex positionals retain their
// old fallback so wrapper profile/command classification remains separate.
func Command(engine string, args []string) (string, int) {
	commands := codexCommands
	if engine == "kimi" {
		commands = kimiCommands
	}
	if engine == "grok" {
		root := grokRoot(args, true)
		return root.command, root.at
	}
	first := -1
	for i := 0; i < len(args) && args[i] != "--"; i++ {
		raw := args[i]
		if raw != "-" && strings.HasPrefix(raw, "-") {
			i = ValueEnd(engine, args, i)
			continue
		}
		for _, cmd := range commands {
			if cmd == raw {
				return raw, i
			}
		}
		if first >= 0 {
			break
		}
		first = i
	}
	if engine == "codex" && first >= 0 {
		return args[first], first
	}
	return "", -1
}

// UnsupportedService names public entry points whose independent process cannot
// inherit this launch's private auth broker, receiver and teardown lifecycle.
// Wrapper-internal app-server/leader starts occur after these public checks.
func UnsupportedService(engine string, args []string) string {
	command, at := Command(engine, args)
	if engine == "kimi" {
		switch command {
		case "web", "server", "rc", "remote", "app", "vis", "acp", "exec-server", "__plugin_run_node", "__update_download":
			return command
		}
		for _, flag := range []string{"--environment", "--environment-cwd"} {
			if Has(engine, args, flag) {
				return flag
			}
		}
	}
	if engine == "codex" {
		switch command {
		case "app-server", "exec-server", "remote-control", "agents", "migrate-nfs-db", "queue", "archive", "unarchive", "delete":
			return command
		}
		if Has(engine, args, "--remote") {
			return "--remote"
		}
		// Codex 0.174 Cloud chats (root, resume, fork) run on a Cloud target
		// that refuses the wrapper's -c overrides and its private --remote
		// app-server, and would bypass the receiver and broker anyway. --env
		// is not a key here: `mcp add --env` shares the spelling, and native
		// already rejects --env without --cloud.
		if Has(engine, args, "--cloud") {
			return "--cloud"
		}
	} else if engine == "grok" {
		if command == "agent" {
			mode := ""
			for i := at + 1; i < len(args) && args[i] != "--"; i++ {
				if strings.HasPrefix(args[i], "-") {
					i = ValueEnd(engine, args, i)
					continue
				}
				mode = args[i]
				break
			}
			// Grok defaults an absent AgentCmd to Headless. Only an explicit
			// stdio mode selects the stdin/stdout session lifecycle; an opaque
			// option value named stdio must not authorize the headless default.
			if mode == "" {
				return "agent (default headless)"
			}
			if mode == "serve" || mode == "leader" || mode == "headless" {
				return "agent " + mode
			}
		}
		if command == "cursor-worker" || command == "worker" {
			return command
		}
		// Grok Build 1.0.70 `leader worker` runs the same commands as `worker`.
		if command == "leader" && firstPositional(engine, args, at+1) == "worker" {
			return "leader worker"
		}
		if Has(engine, args, "--leader-socket") {
			return "--leader-socket"
		}
	}
	return ""
}

// firstPositional returns the first argument at or after from that is not an
// option or an option value, stopping at `--`.
func firstPositional(engine string, args []string, from int) string {
	for i := from; i < len(args) && args[i] != "--"; i++ {
		if args[i] != "-" && strings.HasPrefix(args[i], "-") {
			i = ValueEnd(engine, args, i)
			continue
		}
		return args[i]
	}
	return ""
}

// CodexSessionCommand also reads an exec/e nested command after its shared
// options. An image value named resume is consumed before this classification.
func CodexSessionCommand(args []string) (string, int) {
	command, at := Command("codex", args)
	if command == "exec" || command == "e" {
		nested, index := Command("codex", args[at+1:])
		if nested == "resume" || nested == "fork" || nested == "review" {
			return nested, at + 1 + index
		}
	}
	return command, at
}

func Resumed(engine string, args []string) bool {
	if engine == "kimi" {
		command, _ := Command(engine, args)
		return command == "" && Has(engine, args, "--session", "--continue")
	}
	if engine == "grok" {
		return Has(engine, args, "--resume", "--continue", "--load")
	}
	command, _ := CodexSessionCommand(args)
	return command == "resume"
}
