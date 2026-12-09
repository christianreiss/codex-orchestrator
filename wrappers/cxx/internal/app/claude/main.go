// clx — Codex Orchestrator wrapper, engine=claude.
//
// Subcommands: run (default), resume, status, doctor, exec, auth-upload,
// --version, --update, --uninstall, --cron [install|remove|run], --execute,
// -r/--resume, --continue,
// --dangerously-skip-permissions (per-run only; forwarded to `claude`, never
// persisted to the fleet-managed permissions.defaultMode).
package claudeapp

import (
	"context"
	"errors"
	"fmt"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/clihelp"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/libcselect"
	"io"
	"log/slog"
	"os"
	"strconv"
	"strings"
	"time"

	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/operatorerror"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/terminalui"

	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/authreconcile"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/claude"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/communicator"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/config"
	hostcron "github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/cron"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/fleetconfig"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/launchupdate"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/layout"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/log"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/maintenance"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/nativeprocess"
	enginecron "github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/persona/claude/cron"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/persona/claude/lifecycle"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/persona/claude/orchestrator"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/persona/claude/summary"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/persona/claude/ui"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/persona/claude/uninstall"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/persona/claude/update"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/poolview"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/quotaadvice"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/signing"
)

// maxRestartDepth caps how many times the wrapper may re-exec itself after a
// self-update before bailing out. Each self-update increments
// CLAUDE_WRAPPER_RESTART_DEPTH; >2 strongly implies a feedback loop.
const maxRestartDepth = 2

var (
	Version   = "dev"
	Commit    = "unknown"
	BuildDate = "unknown"
)

// HostSyncAfterUpdate makes `update` re-exec into the host-level `cxx sync`
// (every installed engine) instead of this persona's own `clx sync`. `cxx
// update` authenticates the artifact request through whichever engine config
// exists, but the binary it installs is shared, so the follow-up sync must not
// be narrowed to that one persona. cmd/cxx sets it; nothing else may.
var HostSyncAfterUpdate bool

func postUpdateSyncEngine() string {
	if HostSyncAfterUpdate {
		return ""
	}
	return layout.EngineClaude
}

// postUpdateSyncArgv carries the operator's configuration and presentation
// choices into the second pass. For a persona re-exec --config is not optional:
// without it, `clx update --config /custom.json` would re-exec into a sync that
// loads the default config instead. The host form must not carry it — `cxx sync`
// resolves each installed engine's own config and rejects a single path, which
// could only ever name one of them.
func postUpdateSyncArgv(f flags) []string {
	argv := []string{"sync"}
	if f.configPath != "" && !HostSyncAfterUpdate {
		argv = append(argv, "--config", f.configPath)
	}
	if f.minimal {
		argv = append(argv, "--minimal")
	}
	if f.silent {
		argv = append(argv, "--silent")
	}
	if f.skipBoot {
		argv = append(argv, "--skip-boot")
	}
	return argv
}

// Run executes the Claude-compatible wrapper persona. The multicall dispatcher
// passes argv without the program name so alias and explicit cxx dispatch are
// behaviorally identical.
func Run(args []string, stdout, stderr io.Writer) int {
	return run(args, stdout, stderr)
}

// RunWithChoice returns only after persona auth leases have been released.
func RunWithChoice(args []string, stdout, stderr io.Writer, choice *quotaadvice.Session) int {
	return run(args, stdout, stderr, choice)
}

type flags struct {
	quotaChoiceReset bool

	configPath      string
	silent          bool
	debug           bool
	minimal         bool
	skipBoot        bool
	versionFlag     bool
	updateFlag      bool
	uninstallFlag   bool
	statusFlag      bool
	doctorFlag      bool
	wrapperHelp     bool
	cronArgs        []string
	executePrompt   string
	executeInvalid  bool
	forceIPv4       bool
	allowConc       bool
	helpPassthrough bool
	// Forwarded straight to the upstream Claude CLI through the normal
	// lifecycle. Recognised so parseFlags doesn't reject them.
	continueSession bool
	// resumeFlag records that --resume/-r was given at all; resumeSession holds
	// its optional value. The two are distinct because a bare --resume is a
	// valid request for the upstream session picker, which resumeSession == ""
	// cannot express on its own.
	resumeFlag    bool
	resumeSession string
	// dangerouslySkipPermissions forwards --dangerously-skip-permissions to the
	// upstream claude binary (bypasses all tool-permission prompts for this run
	// only) and lights a boot-screen warning badge; it is never persisted, so
	// the fleet-managed permissions.defaultMode is unaffected.
	dangerouslySkipPermissions bool
}

// reservedClaudeSubcommands lists Claude CLI subcommands whose `--help`
// invocations route straight to the upstream binary.
//
// `resume` stays listed so `clx resume --help` renders upstream help; the
// wrapper-owned `case "resume"` in run() handles every non-help invocation and
// takes precedence over the default passthrough branch. `sessions` is
// deliberately absent: Claude has no such subcommand, so passing it through
// made `clx sessions` hang as a literal prompt. Failing fast with "unknown
// subcommand" is the honest answer.
//
// `accept-program [path]` (new in 2.1.337) edits only Claude Code's own local
// allowlist of moved or newly installed programs; it touches no credentials, so
// it is forwarded verbatim like the other utility subcommands.
//
// Re-synced against `claude --help` on claude-cli 2.1.312, 2026-10-28. Every
// name below is one the upstream binary really parses — `config`, `login` and
// `logout` no longer appear in its Commands list but still resolve and exit 0,
// so they stay for operators who type them.
//
// `install`, `update` and `upgrade` are deliberately NOT here: the orchestrator
// pins the Claude version fleet-wide (the `client_version_lock_claude` setting)
// and clx owns `update` itself. Forwarding them would let a host install an
// arbitrary build straight past that pin.
var reservedClaudeSubcommands = map[string]bool{
	"accept-program": true,
	"auth":           true,
	"login":          true,
	"logout":         true,
	"mcp":            true,
	"config":         true,
	"doctor":         true,
	"resume":         true,
	"help":           true,
	"agents":         true,
	"attach":         true,
	"auto-mode":      true,
	"gateway":        true,
	"import":         true,
	"logs":           true,
	"plugin":         true,
	"plugins":        true,
	"project":        true,
	"purge":          true,
	"respawn":        true,
	"rm":             true,
	"setup-token":    true,
	"stop":           true,
	"kill":           true,
	"ultrareview":    true,
}

var wrapperOwnedSubcommands = map[string]bool{
	"run": true, "resume": true, "status": true, "doctor": true,
	"auth-upload": true, "auth-upload-auto": true,
	"auth-reconcile": true, "auth-sync": true, "update": true, "uninstall": true,
	"cron": true, "execute": true, "exec": true, "sync": true,
	"accounts": true,
}

// resumeArgs builds the upstream argv for a resume request. Claude spells
// resume as a flag with an optional value (`claude -r/--resume [value]`), not a
// subcommand — `claude resume` is swallowed as a prompt and opens a brand-new
// session. Both `clx resume ...` and `clx --resume <id> ...` funnel through
// here, which is what keeps the two spellings from drifting apart again.
//
// A leading "-" in rest needs no guard: --resume's value is optional, so
// `claude --resume --foo` parses as picker + --foo, which is what was meant.
func resumeArgs(rest, passthrough []string) []string {
	out := append([]string{"--resume"}, rest...)
	return append(out, passthrough...)
}

// isHelpPassthrough returns true when argv requests upstream Claude help text.
// Matched forms:
//   - top-level `--help` / `-h` appearing before any positional token
//   - bare `help` as the first positional token
//   - `<reserved-subcommand> ... --help` / `<reserved-subcommand> ... -h`
func isHelpPassthrough(args []string) bool {
	if len(args) == 0 {
		return false
	}
	firstPositional := ""
	helpBeforePositional := false
	for i := 0; i < len(args); i++ {
		a := args[i]
		if a == "--" {
			break
		}
		if end := claude.NativeOptionValueEnd(args, i); end > i {
			i = end
			continue
		}
		if a == "--help" || a == "-h" {
			if firstPositional == "" {
				helpBeforePositional = true
			}
			continue
		}
		switch a {
		case "--execute", "--config":
			if i+1 < len(args) {
				i++
			}
			continue
		case "--resume", "-r", "--cron":
			if i+1 < len(args) && !strings.HasPrefix(args[i+1], "-") {
				i++
			}
			continue
		}
		if strings.HasPrefix(a, "-") {
			continue
		}
		if firstPositional == "" {
			firstPositional = a
		}
	}
	if firstPositional == "help" {
		return true
	}
	if helpBeforePositional {
		return true
	}
	if firstPositional != "" && (reservedClaudeSubcommands[firstPositional] || unsupportedNativeService([]string{firstPositional}) != "") {
		for _, a := range args {
			if a == "--" {
				break
			}
			if a == "--help" || a == "-h" {
				return true
			}
		}
	}
	return false
}

// helpExecArgv rewrites the argv used for help passthrough so the upstream
// Claude CLI actually renders help. Unlike `codex help`, `claude help` treats
// `help` as a prompt and opens an interactive session (which hangs a
// non-interactive caller), so a bare leading `help` positional token is
// rewritten to `--help`. Wrapper-only presentation flags are removed before
// exec; tokens after `--` remain untouched.
func helpExecArgv(args []string) []string {
	out := make([]string, 0, len(args))
	for i, a := range args {
		if a == "--" {
			out = append(out, args[i:]...)
			break
		}
		if a == "--minimal" || a == "--minimal-output" {
			continue
		}
		out = append(out, a)
	}
	for i := 0; i < len(out); i++ {
		a := out[i]
		if a == "--" {
			break
		}
		switch a {
		case "--execute", "--config", "--resume", "-r", "--cron":
			if i+1 < len(out) {
				i++
			}
			continue
		}
		if strings.HasPrefix(a, "-") {
			continue
		}
		// First positional token: only a bare `help` needs rewriting.
		if a == "help" {
			out[i] = "--help"
		}
		break
	}
	return out
}

func run(args []string, stdout, stderr io.Writer, choices ...*quotaadvice.Session) int {
	return runMode(args, stdout, stderr, false, choices...)
}

func runMode(args []string, stdout, stderr io.Writer, native bool, choices ...*quotaadvice.Session) (code int) {
	if !native && authreconcile.HelpRequested(args) {
		authreconcile.PrintHelp(stdout)
		return 0
	}
	if !native && len(args) > 0 && args[0] == "accounts" && clihelp.Requested(args[1:]) {
		fmt.Fprint(stdout, accountsUsage)
		return 0
	}
	depth, _ := strconv.Atoi(os.Getenv("CLAUDE_WRAPPER_RESTART_DEPTH"))
	if depth > maxRestartDepth {
		ui.Sayf(stderr, "clx", ui.ToneFail, "", "restart depth %d exceeded cap %d - refusing to continue", depth, maxRestartDepth)
		return 70
	}

	snap := make([]string, len(args))
	copy(snap, args)
	update.SnapshottedArgv = snap

	enginecron.WrapperVersion = Version

	ctx, cancel := nativeprocess.NotifyContext(context.Background())
	defer cancel()
	if len(choices) > 0 {
		ctx = quotaadvice.WithSession(ctx, choices[0])
	}

	if native && nativeInstallerCommand(args) {
		ui.Say(stderr, "claude", ui.ToneFail, "update", "Claude installation is fleet-managed; use clx update to install the pinned version")
		return 2
	}
	if command := unsupportedNativeService(args); command != "" && (native || command == "--bg" || command == "--background" || command == "--routine" || command == "--cloud" || command == "--remote" || command == "--environment" || command == "--desktop") {
		message := "this Claude service or cloud session cannot inherit managed authentication/settings; service lifecycle integration is required (cloud sessions run outside the managed account and settings). Native --help remains available"
		if command == "--desktop" {
			message = claude.DesktopRefusal
		}
		ui.Say(stderr, "clx", ui.ToneFail, command, message)
		return 2
	}
	f, positional, passthrough := invocationFlags(args, native)
	terminalui.SetForceMinimal(f.minimal)
	if actions := conflictingActions(f, positional); len(actions) > 1 {
		ui.Say(stderr, "clx", ui.ToneFail, "usage", "conflicting wrapper actions: "+strings.Join(actions, ", "))
		return 2
	}

	if f.wrapperHelp {
		ui.PrintWrapperHelp(stdout, commandCaps(ui.DetectCapsFor(stdout, ""), f.minimal))
		return 0
	}

	// Help passthrough bypasses ordinary lifecycle work: no run lock, sync,
	// update check, boot screen, or footer. It still holds the portable auth
	// safety leases while the native process runs. argv is forwarded as-is except
	// that a bare leading `help` token is rewritten to `--help` (see
	// helpExecArgv) so the upstream Claude CLI renders help instead of opening an
	// interactive session.
	if f.helpPassthrough {
		helpSession, err := claude.StartAuthSession(false)
		if err != nil {
			ui.Say(stderr, "clx", ui.ToneFail, "help", "start auth session: "+fmt.Sprint(err))
			return 1
		}
		defer func() {
			_, cleanupErr := helpSession.CloseAndPurgeIfLast()
			if cleanupErr != nil {
				ui.Say(stderr, "clx", ui.ToneFail, "help", "finalize auth session: "+fmt.Sprint(cleanupErr))
				code = 1
			}
		}()
		cli, err := claude.FindCLI()
		if err != nil {
			ui.Say(stderr, "clx", ui.ToneFail, "help", fmt.Sprint(err))
			return 127
		}
		helpArgs := args
		if !native {
			helpArgs = helpExecArgv(args)
		}
		execArgv := append([]string{cli}, helpArgs...)
		exit, err := claude.RunHelpPassthrough(ctx, cli, execArgv, os.Environ(), os.Stdin, stdout, stderr, helpSession)
		if err != nil {
			ui.Say(stderr, "clx", ui.ToneFail, "help", fmt.Sprint(err))
			if exit == 0 {
				return 1
			}
		}
		return exit
	}

	if f.executeInvalid {
		ui.Say(stderr, "clx", ui.ToneFail, "usage", "--execute requires a non-empty prompt argument")
		return 2
	}

	if f.versionFlag {
		terminalui.PrintVersion(stdout, terminalui.BuildInfo{Name: "clx", Version: Version, Commit: Commit, BuildDate: BuildDate, SigningKey: signing.HasKey()})
		return 0
	}

	// Resolve the operator's intent before touching the signed configuration.
	// Status and doctor have dedicated blocked-state renderers when the config
	// is unavailable; every other command fails concisely without starting any
	// lifecycle work.
	sub, subArgs := resolveCommand(f, positional)
	if !native && sub != "sync" {
		if command := unsupportedNativeService(append([]string{sub}, subArgs...)); command != "" {
			ui.Say(stderr, "clx", ui.ToneFail, command, "this Claude service cannot inherit managed authentication/settings; service lifecycle integration is required. Native --help remains available")
			return 2
		}
	}

	if f.configPath == "" {
		p, err := config.DefaultPathForEngine(config.EngineClaude)
		if err != nil {
			return configLoadFailure(sub, "clx", f.configPath, Version, err, stdout, stderr, f.minimal)
		}
		f.configPath = p
	}
	pubkey, _ := signing.PublicKey()
	// An expired config is recoverable without an operator: LoadOrRecover
	// refetches with the expired config's own (still signature-verified)
	// credentials before giving up.
	cfg, refreshed, err := fleetconfig.LoadOrRecover(ctx, f.configPath, pubkey, config.EngineClaude)
	if err != nil {
		return configLoadFailure(sub, "clx", f.configPath, Version, err, stdout, stderr, f.minimal)
	}
	// Every command, including status and auth workers, must use the verified
	// selected config before constructing clients outside the native lifecycle.
	ctx = communicator.WithSyncConfig(ctx, cfg)
	if refreshed {
		ui.Say(stderr, "clx", ui.ToneOK, "config", "signed config had expired; refreshed it from the orchestrator")
	}

	if cfg.EngineOptions.Silent {
		f.silent = true
	}

	logger := log.Setup(f.silent, f.debug)
	if sub == "auth-reconcile" {
		return authreconcile.Command(ctx, cfg, append(subArgs, passthrough...), stdout, stderr)
	}
	if sub == "auth-upload-auto" {
		return cmdAutomaticAuthUpload(ctx, cfg, logger, stderr)
	}
	if sub == "auth-sync" {
		// Internal worker primitive: no alias reconciliation, CLI startup,
		// managed config sync, or new insecure purge request.
		return cmdSessionAuthSync(ctx, cfg, logger, stderr)
	}
	if sub == "run" || sub == "resume" || sub == "execute" || sub == "exec" {
		var retry func()
		ctx, retry = launchupdate.Prepare(ctx, cfg, claude.GuardFQDN, stderr)
		defer retry()
		if exit := ensureCLIForLaunch(ctx, cfg, f, logger, stderr); exit != 0 {
			return exit
		}
	}
	if exe, exeErr := os.Executable(); exeErr == nil {
		layoutCtx, layoutCancel := context.WithTimeout(ctx, 150*time.Millisecond)
		defer layoutCancel()
		// Startup proves only the selected persona. The signed host engine list
		// may be stale while an admin enable/disable is propagating; authoritative
		// auth/peer reconciliation owns the other alias.
		if _, layoutErr := layout.EnsureAliases(layoutCtx, exe, []string{config.EngineClaude}); layoutErr != nil {
			logger.Debug("cxx layout reconcile skipped", "engine", config.EngineClaude, "err", layoutErr)
		}
		// A legacy transition install keeps the artifact off PATH, where the
		// managed `cxx-agent` MCP command cannot resolve it.
		if link, pathErr := layout.EnsurePathVisible(layoutCtx, exe); pathErr != nil {
			logger.Debug("cxx PATH publish skipped", "err", pathErr)
		} else if link != "" {
			logger.Info("cxx published on PATH", "link", link)
		}
	}

	// Commands that exchange auth own a session so API-authoritative host
	// security can update only that invocation's persisted purge request.
	// Other config-backed commands still participate through this outer lease.
	var commandSession *claude.AuthSession
	if !commandOwnsAuthSession(sub, subArgs) {
		commandSession, err = claude.StartAuthSession(!cfg.Host.Secure)
		if err != nil {
			ui.Say(stderr, "clx", ui.ToneFail, "auth", "start auth session: "+fmt.Sprint(err))
			return 1
		}
		defer func() {
			_, cleanupErr := commandSession.CloseAndPurgeIfLast()
			if cleanupErr != nil {
				ui.Say(stderr, "clx", ui.ToneFail, "auth", "finalize auth session: "+fmt.Sprint(cleanupErr))
				code = 1
			}
		}()
	}

	if native && sub == "native-command" {
		// Native maintenance bypasses interactive identity/session injection.
		exit, err := claude.RunWithAuthSession(ctx, cfg, passthrough, commandSession)
		if err != nil {
			ui.Say(stderr, "clx", ui.ToneFail, "native command", err.Error())
		}
		return exit
	}
	switch sub {
	case "run":
		exit, err := lifecycle.Run(ctx, lifecycle.Options{
			QuotaChoiceReset:           f.quotaChoiceReset,
			Config:                     cfg,
			ExtraArgs:                  append(subArgs, passthrough...),
			Headless:                   native && nativeHeadless(args),
			Resumed:                    native && nativeResumed(args),
			SkipBoot:                   f.skipBoot || f.silent,
			Minimal:                    f.minimal,
			AllowConcurrentSync:        f.allowConc,
			WrapperVersion:             Version,
			Logger:                     logger,
			DangerouslySkipPermissions: f.dangerouslySkipPermissions,
		})
		printLifecycleError(stderr, "clx run", err)
		return exit
	case "resume":
		// Interactive like `run` — resume opens a TTY session picker.
		exit, err := lifecycle.Run(ctx, lifecycle.Options{
			QuotaChoiceReset:           f.quotaChoiceReset,
			Config:                     cfg,
			ExtraArgs:                  resumeArgs(subArgs, passthrough),
			Resumed:                    true,
			SkipBoot:                   f.skipBoot || f.silent,
			Minimal:                    f.minimal,
			AllowConcurrentSync:        f.allowConc,
			WrapperVersion:             Version,
			Logger:                     logger,
			DangerouslySkipPermissions: f.dangerouslySkipPermissions,
		})
		printLifecycleError(stderr, "clx resume", err)
		return exit
	case "exec":
		if err := maintenance.Request(config.EngineClaude, cfg.SourcePath()); err != nil {
			logger.Debug("background maintenance request skipped", "err", err)
		}
		exit, err := claude.RunWithAuthSession(ctx, cfg, append(subArgs, passthrough...), commandSession)
		if err != nil {
			ui.Say(stderr, "clx", ui.ToneFail, "exec", err.Error())
		}
		return exit
	case "execute":
		argv := append([]string{"-p", f.executePrompt}, append(subArgs, passthrough...)...)
		opts := executeLifecycleOptions(f)
		opts.Config = cfg
		opts.ExtraArgs = argv
		opts.WrapperVersion = Version
		opts.Logger = logger
		exit, err := lifecycle.Run(ctx, opts)
		printLifecycleError(stderr, "clx execute", err)
		return exit
	case "sync":
		return cmdSync(ctx, cfg, f, logger, stderr)
	case "status":
		return cmdStatus(ctx, cfg, Version, stdout, stderr, f.minimal)
	case "doctor":
		if err := claude.Doctor(ctx, cfg, stdout, Version, f.minimal); err != nil {
			return 1
		}
		return 0
	case "auth-upload":
		return cmdAuthUpload(ctx, cfg, stdout, stderr)
	case "update":
		return cmdWrapperUpdate(ctx, cfg, f, logger, stdout, stderr)
	case "uninstall":
		if err := uninstall.Run(ctx, cfg, stdout, stderr); err != nil {
			ui.Say(stderr, "clx", ui.ToneFail, "uninstall", fmt.Sprint(err))
			return 1
		}
		return 0
	case "cron":
		return cmdCron(ctx, cfg, subArgs, stdout, stderr, f.minimal)
	case "accounts":
		return cmdAccounts(ctx, cfg, append(subArgs, passthrough...), stdout, stderr)
	default:
		// Reserved upstream subcommands (login, logout, mcp, …) passthrough to
		// the real claude binary with the token preserved. The wrapper-owned
		// subcommands above win first — `resume` is reserved but never lands
		// here, since its own case claims it; isHelpPassthrough has already
		// caught `--help` variants.
		if reservedClaudeSubcommands[sub] {
			execArgs := append([]string{sub}, append(subArgs, passthrough...)...)
			if native {
				execArgs = args
			}
			if authMutationKind(execArgs) != "" {
				return runClaudeAuthMutation(ctx, cfg, execArgs, stdout, stderr, native)
			}
			exit, err := claude.RunWithAuthSession(ctx, cfg, execArgs, commandSession)
			if err != nil {
				ui.Say(stderr, "clx", ui.ToneFail, sub, err.Error())
			}
			return exit
		}
		ui.Say(stderr, "clx", ui.ToneFail, "usage", "unknown subcommand: "+fmt.Sprint(sub))
		fmt.Fprintln(stderr, "subcommands: run | resume [<session>] | emergency | sync | status | doctor | auth-upload | accounts [list|add|use] | exec -- <cmd...>")
		fmt.Fprintln(stderr, "flags: --wrapper-help | --version | --status | --doctor | --update | --uninstall | -r/--resume[=<session>] | --continue | --execute <prompt> | --cron [install|remove|run] | --silent | --debug | --minimal | --skip-boot | --dangerously-skip-permissions")
		return 2
	}
}

func commandOwnsAuthSession(sub string, subArgs []string) bool {
	// A maintenance tick first confirms pending native credentials without a
	// new purge obligation. Its managed sync owns the eventual auth session.
	if sub == "cron" && (len(subArgs) == 0 || subArgs[0] == "run") {
		return true
	}
	switch sub {
	// sync enters lifecycle.Run, which starts its own session; an outer lease
	// here would only fight it over purge-on-last-exit.
	case "run", "resume", "sync", "execute", "status", "auth-upload", "uninstall", "update":
		return true
	}
	if reservedClaudeSubcommands[sub] {
		args := append([]string{sub}, subArgs...)
		return authMutationKind(args) != ""
	}
	return false
}

func authMutationKind(args []string) string {
	at, ok := claude.NativeSubcommandIndex(args)
	if !ok {
		return ""
	}
	args = args[at:]
	if len(args) == 0 {
		return ""
	}
	if args[0] == "login" || args[0] == "logout" {
		return args[0]
	}
	if args[0] == "auth" && len(args) > 1 && (args[1] == "login" || args[1] == "logout") {
		return args[1]
	}
	return ""
}

func normalizeClaudeAuthMutationArgs(args []string) []string {
	if len(args) == 0 || (args[0] != "login" && args[0] != "logout") {
		return args
	}
	out := make([]string, 0, len(args)+1)
	out = append(out, "auth", args[0])
	out = append(out, args[1:]...)
	return out
}

var errClaudeCanonicalWon = errors.New("server verified canonical Claude credentials won upload arbitration")

func runClaudeAuthMutation(ctx context.Context, cfg *config.Config, args []string, stdout, stderr io.Writer, native ...bool) (code int) {
	kind := authMutationKind(args)
	if len(native) == 0 || !native[0] {
		args = normalizeClaudeAuthMutationArgs(args)
	}
	var (
		session     *claude.AuthSession
		logoutPeers bool
		err         error
	)
	if kind == "logout" {
		session, logoutPeers, err = claude.StartExplicitLogoutSession(!cfg.Host.Secure)
	} else {
		session, err = claude.StartAuthSession(!cfg.Host.Secure)
	}
	if err != nil {
		ui.Say(stderr, "clx", ui.ToneFail, kind, "start auth session: "+fmt.Sprint(err))
		return 1
	}
	defer func() {
		_, err := session.CloseAndPurgeIfLast()
		if err != nil {
			ui.Say(stderr, "clx", ui.ToneFail, kind, "finalize auth session: "+fmt.Sprint(err))
			code = 1
		}
	}()
	beforeSnap := claude.AuthSnapshot{}
	if snap, err := claude.ReadAuthSnapshot(false); err == nil {
		beforeSnap = snap
	} else if !errors.Is(err, os.ErrNotExist) {
		ui.Say(stderr, "clx", ui.ToneFail, kind, fmt.Sprint(err))
		return 1
	}
	before := beforeSnap.Generation
	beforeIntent, err := claude.CurrentLogoutIntentGeneration()
	if err != nil {
		ui.Say(stderr, "clx", ui.ToneFail, kind, "inspect logout intent: "+fmt.Sprint(err))
		return 1
	}

	if kind == "logout" {
		if logoutPeers {
			marked, err := claude.RecordDeferredExplicitLogout(before)
			if err != nil {
				ui.Say(stderr, "clx", ui.ToneFail, "logout", fmt.Sprint(err))
				return 1
			}
			if marked {
				ui.Say(stdout, "clx", ui.ToneWarn, "logout", "local logout recorded; native removal deferred until active CLX sessions exit")
			}
			return 0
		}
		exit, marked, deferred, err := claude.RunExplicitLogout(ctx, cfg, args, before, session)
		if err != nil {
			ui.Say(stderr, "clx", ui.ToneFail, "logout", fmt.Sprint(err))
			if exit == 0 {
				return 1
			}
			return exit
		}
		if exit != 0 {
			return exit
		}
		if marked {
			if deferred {
				ui.Say(stdout, "clx", ui.ToneWarn, "logout", "local logout recorded; native removal deferred until active Claude exits")
			} else {
				ui.Say(stdout, "clx", ui.ToneOK, "logout", "local logout recorded")
			}
		}
		return 0
	}

	exit, err := claude.RunWithAuthSession(ctx, cfg, args, session)
	if err != nil {
		ui.Say(stderr, "clx", ui.ToneFail, kind, fmt.Sprint(err))
		if exit == 0 {
			return 1
		}
		return exit
	}
	if exit != 0 {
		return exit
	}
	keptNewer, err := uploadCurrentClaudeAuth(ctx, cfg, session)
	if err != nil {
		if errors.Is(err, errClaudeCanonicalWon) {
			ui.Say(stdout, "clx", ui.ToneWarn, "login", "submitted login lost arbitration; restored the server's verified Claude credentials")
			return 0
		}
		if isRetryableExplicitAuthSyncFailure(err) {
			after, readErr := claude.ReadAuthSnapshot(false)
			if readErr == nil &&
				after.Usable &&
				explicitLocalAuthFresh(after.Path, cfg.Host.Secure) &&
				after.Generation != beforeSnap.Generation &&
				(!beforeSnap.Usable || !claude.SameCredentialPair(after.Raw, beforeSnap.Raw)) {
				acknowledged, clearErr := claude.ClearLogoutIntentIfUnchanged(after.Generation, beforeIntent)
				if clearErr != nil {
					ui.Say(stderr, "clx", ui.ToneFail, "login", "acknowledge deferred login: "+fmt.Sprint(clearErr))
					return 1
				}
				if acknowledged && explicitLocalAuthFresh(after.Path, cfg.Host.Secure) {
					ui.Say(stdout, "clx", ui.ToneWarn, "login", "local credentials ready; server upload deferred until the next sync")
					return 0
				}
			}
		}
		ui.Say(stderr, "clx", ui.ToneFail, "login", "upload: "+fmt.Sprint(err))
		return 1
	}
	if keptNewer {
		ui.Say(stdout, "clx", ui.ToneWarn, "login", "uploaded; newer concurrent local credentials kept")
	} else {
		ui.Say(stdout, "clx", ui.ToneOK, "login", "credentials uploaded")
	}
	return 0
}

func isRetryableExplicitAuthSyncFailure(err error) bool {
	if err == nil || errors.Is(err, context.Canceled) {
		return false
	}
	if errors.Is(err, context.DeadlineExceeded) {
		return true
	}
	var httpErr *orchestrator.HTTPError
	if errors.As(err, &httpErr) {
		switch strings.ToLower(strings.TrimSpace(httpErr.Code)) {
		case "api_disabled",
			"engine_disabled",
			"invalid_api_key",
			"installation_id_mismatch",
			"ip_mismatch",
			"reverse_dns_mismatch",
			"insecure_pending",
			"insecure_denied",
			"runner_updated_auth_invalid":
			return false
		}
		return httpErr.StatusCode == 408 || httpErr.StatusCode == 429 || httpErr.StatusCode >= 500
	}
	return true
}

func explicitLocalAuthFresh(path string, secure bool) bool {
	if fresh, err := claude.IsFresh(path, claude.MaxAge24h); err == nil && fresh {
		return true
	}
	if secure {
		fresh, err := claude.IsFresh(path, claude.MaxAge7d)
		return err == nil && fresh
	}
	return false
}

func withInsecureAuthSession(cfg *config.Config, stderr io.Writer, fn func() int) (code int) {
	if cfg.Host.Secure {
		return fn()
	}
	session, err := claude.StartAuthSession(true)
	if err != nil {
		ui.Say(stderr, "clx", ui.ToneFail, "auth", "start insecure auth session: "+fmt.Sprint(err))
		return 1
	}
	defer func() {
		_, cleanupErr := session.CloseAndPurgeIfLast()
		if cleanupErr != nil {
			ui.Say(stderr, "clx", ui.ToneFail, "auth", "purge insecure credentials: "+fmt.Sprint(cleanupErr))
			code = 1
		}
	}()
	return fn()
}

func uploadCurrentClaudeAuth(ctx context.Context, cfg *config.Config, session *claude.AuthSession) (bool, error) {
	client, err := orchestrator.New(orchestrator.Options{
		BaseURL:       cfg.Orchestrator.BaseURL,
		APIKey:        cfg.Orchestrator.APIKey,
		CABundlePath:  caBundlePath(cfg),
		AllowInsecure: cfg.Orchestrator.AllowInsecure,
	})
	if err != nil {
		return false, err
	}
	snap, intent, releaseUpload, err := claude.BeginAuthUploadState()
	if err != nil {
		return false, err
	}
	defer releaseUpload()
	uploadCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 15*time.Second)
	defer cancel()
	resp, err := client.AuthStore(uploadCtx, snap.Upload)
	releaseUpload()
	if err != nil {
		return false, err
	}
	if err := updateCommandAuthSessionSecurity(session, resp); err != nil {
		return false, fmt.Errorf("persist API host security state: %w", err)
	}
	if resp != nil && strings.EqualFold(strings.TrimSpace(resp.VerificationState), "failed") {
		return false, errors.New("server returned canonical Claude credentials that failed live verification")
	}
	if !resp.AuthCandidateAccepted() {
		// `outdated` is authoritative arbitration, not acknowledgement of the
		// uploaded login. Converge to a different verified canonical even when
		// a prior logout marker exists; the writer rejects the exact logged-out
		// generation and clears intent only after a different credential commits.
		if resp != nil && len(resp.Auth) > 0 && claude.ServerAuthMayReplace(
			snap,
			resp.Auth,
			resp.CanonicalLastRefresh,
			resp.VerificationState,
			resp.CandidateRejectedDefinitive,
		) {
			applied, writeErr := claude.WriteVerifiedServerAuthIfCurrentWithDigest(
				resp.Auth,
				resp.CanonicalDigest,
				resp.VerificationState,
				snap.Generation,
			)
			if writeErr != nil {
				return false, fmt.Errorf("apply authoritative Claude credentials after rejected upload: %w", writeErr)
			}
			if !applied {
				if blockedErr := claude.BlockedCanonicalWriteError(snap, resp.Auth, resp.CandidateRejectedDefinitive); blockedErr != nil {
					return false, fmt.Errorf("apply authoritative Claude credentials after rejected upload: %w", blockedErr)
				}
			}
			if applied {
				return false, errClaudeCanonicalWon
			}
		}
		status := ""
		if resp != nil {
			status = resp.Status
		}
		return false, fmt.Errorf("server did not accept the uploaded Claude credential generation (status %q)", status)
	}
	unchanged, err := claude.ClearLogoutIntentIfUnchanged(snap.Generation, intent)
	if err != nil {
		return false, err
	}
	if !unchanged {
		return true, nil
	}
	if resp == nil || len(resp.Auth) == 0 {
		return false, nil
	}
	if !claude.ServerAuthMayReplace(snap, resp.Auth, resp.CanonicalLastRefresh, resp.VerificationState, resp.CandidateRejectedDefinitive) {
		return true, nil
	}
	applied, err := claude.WriteVerifiedServerAuthIfCurrentWithDigest(
		resp.Auth,
		resp.CanonicalDigest,
		resp.VerificationState,
		snap.Generation,
	)
	if err != nil {
		return false, err
	}
	if !applied {
		if blockedErr := claude.BlockedCanonicalWriteError(snap, resp.Auth, resp.CandidateRejectedDefinitive); blockedErr != nil {
			return false, blockedErr
		}
	}
	return !applied, nil
}

func updateCommandAuthSessionSecurity(session *claude.AuthSession, resp *orchestrator.AuthRetrieveResponse) error {
	if resp != nil && resp.Engine != "" && !strings.EqualFold(strings.TrimSpace(resp.Engine), "claude") {
		return errors.New("auth response belongs to another engine")
	}
	secure, known := resp.HostSecurity()
	if !known || session == nil {
		return nil
	}
	return session.SetPurgeOnLastExit(!secure)
}

func executeLifecycleOptions(f flags) lifecycle.Options {
	return lifecycle.Options{
		SkipBoot:                   true,
		Headless:                   true,
		Minimal:                    f.minimal,
		AllowConcurrentSync:        f.allowConc,
		DangerouslySkipPermissions: f.dangerouslySkipPermissions,
	}
}

// cmdSync writes fleet-managed content without launching Claude: the same
// bootstrap, settings merge, MCP merge, collections, and native skills an
// interactive run performs, stopped before the portal session and the launch.
// Always headless — a maintenance command must fail closed with a reason rather
// than open a login flow.
func cmdSync(ctx context.Context, cfg *config.Config, f flags, logger *slog.Logger, stderr io.Writer) int {
	exit, err := lifecycle.Run(ctx, lifecycle.Options{
		Config:              cfg,
		SyncOnly:            true,
		Headless:            true,
		SkipBoot:            f.skipBoot || f.silent,
		Minimal:             f.minimal,
		AllowConcurrentSync: f.allowConc,
		Logger:              logger,
		WrapperVersion:      Version,
	})
	printLifecycleError(stderr, "clx sync", err)
	if engineExit := ensureEngineForSync(ctx, cfg, f.minimal, logger, stderr); engineExit != 0 && exit == 0 {
		exit = engineExit
	}
	return exit
}

// ensureCLIForLaunch installs the orchestrator's pinned Claude CLI in the
// foreground when a launch finds none (a fresh host whose first cron tick has
// not run yet), then looks again. Interactive or not, the answer comes from
// the same probe the cron tick uses, so a server that disables automatic
// installs is honoured. Only when no CLI can be found afterwards does the
// launch fail with exit 127.
func ensureCLIForLaunch(ctx context.Context, cfg *config.Config, f flags, logger *slog.Logger, stderr io.Writer) int {
	if _, err := claude.FindCLI(); err == nil {
		return 0
	}
	var progress *ui.Progress
	if !f.skipBoot && !f.silent && !f.minimal && !f.debug {
		theme := ""
		if cfg.EngineOptions.AdminThemeHint != nil {
			theme = *cfg.EngineOptions.AdminThemeHint
		}
		progress = ui.StartProgress(stderr, ui.DetectCapsFor(stderr, theme), "clx", ui.TopicUpdate, "Claude CLI not found; installing the fleet version")
	}
	defer progress.Clear()
	installCtx, cancel := context.WithTimeout(ctx, 5*time.Minute)
	res, installErr := enginecron.EnsureEngineCurrent(installCtx, cfg, logger)
	cancel()
	_, findErr := claude.FindCLI()
	if findErr != nil {
		// The install probe is a host route: a switched-off engine answers it
		// with the same engine_disabled refusal a launch would get.
		if scope, disabled := orchestrator.EngineDisabledScope(installErr); disabled {
			progress.Clear()
			ui.Say(stderr, "clx", ui.ToneFail, "launch", config.EngineDisabledMessage(config.EngineClaude, scope))
			return 1
		}
	}
	if findErr == nil {
		progress.Done("Claude CLI " + res.CodexVersion + " installed")
		return 0
	}
	progress.Clear()
	details := []string{claude.MissingCLIHint()}
	switch {
	case installErr != nil:
		terminalui.Failure(stderr, "clx", "update", operatorerror.InStep("Automatic Claude installation", installErr))
	case res.CodexAction == "disable":
		details = append([]string{"automatic CLI installs are disabled by the orchestrator"}, details...)
	}
	ui.Say(stderr, "clx", ui.ToneFail, ui.TopicUpdate, "Claude CLI unavailable: "+findErr.Error(), details...)
	return 127
}

// ensureEngineForSync brings the Claude CLI itself up to date as part of
// `clx sync`. It exists so `clx update` — which self-updates the wrapper,
// then re-execs into `clx sync` to converge managed content — also converges
// the engine: without this the interactive update path only ever replaced
// the wrapper binary, and the Claude CLI itself stayed on its old version
// until the next cron tick. Best-effort: a failure here is reported but
// never blocks `clx sync` from having done its own job.
func ensureEngineForSync(ctx context.Context, cfg *config.Config, minimal bool, logger *slog.Logger, stderr io.Writer) int {
	res, err := enginecron.EnsureEngineCurrent(ctx, cfg, logger)
	if err != nil {
		// The sync above already printed the engine_disabled refusal; a raw
		// 403 from the same decision would only repeat it less clearly.
		if _, disabled := orchestrator.EngineDisabledScope(err); disabled {
			return 1
		}
		terminalui.PrintFailure(stderr, commandCaps(ui.DetectCapsFor(stderr, ""), minimal), "clx", "sync", operatorerror.InStep("Claude engine update", err))
		return 1
	}
	if res.CodexAction == "updated" {
		arrow := "→"
		if minimal {
			arrow = "->"
		}
		ui.Sayf(stderr, "clx", ui.ToneOK, ui.TopicSync, "Claude updated %s %s %s", res.CodexBefore, arrow, res.CodexVersion)
	}
	return 0
}

func printLifecycleError(w io.Writer, prefix string, err error) {
	if err == nil || lifecycle.ErrorWasPresented(err) {
		return
	}
	engine, topic, _ := strings.Cut(prefix, " ")
	terminalui.Failure(w, engine, topic, err)
}

// commandCaps applies explicit --minimal after terminal detection. Keeping the
// override at dispatch means help, doctor, and update cannot accidentally grow
// a separate interpretation of "minimal".
func commandCaps(caps ui.Caps, minimal bool) ui.Caps {
	if minimal {
		return ui.MinimalCaps(caps)
	}
	return caps
}

func configLoadFailure(sub, engine, path, wrapperVersion string, loadErr error, stdout, stderr io.Writer, minimal bool) int {
	detail := boundedPlain(loadErrString(loadErr), 240)
	reason, advice := operatorerror.Describe(loadErr, engine)
	if reason != "" {
		detail = reason
	}
	configPath := boundedPlain(path, 160)
	if configPath == "" {
		configPath = "the configured path"
	}

	switch sub {
	case "status":
		state := ui.ScreenInput{
			WrapperVersion: wrapperVersion,
			WrapperTone:    ui.ToneOK,
			ClaudeVersion:  "unknown",
			ClaudeTone:     ui.ToneWarn,
			Dots: []ui.HealthDot{
				{Name: "config", Tone: ui.ToneFail},
			},
			ResultLabel: fmt.Sprintf("config=unreadable. Reinstall or repair the signed wrapper config, then run `%s status` again. Path: %s. Cause: %s.", engine, configPath, detail),
			ResultTone:  ui.ToneFail,
		}
		if minimal {
			ui.PrintMinimalScreen(stdout, state)
		} else {
			ui.PrintBootScreen(stdout, state)
		}
		return 1
	case "doctor":
		report := ui.DoctorReport{
			Engine: engine,
			When:   time.Now(),
			Rows: []ui.DoctorRow{
				{Label: "Config", Tone: ui.ToneFail, Value: "signed wrapper configuration unavailable: " + detail},
			},
			Hints:  append(advice, fmt.Sprintf("Run `%s doctor` again after fixing the reported cause.", engine)),
			Result: ui.DoctorRow{Label: "Result", Tone: ui.ToneFail, Value: "diagnostics blocked until the wrapper configuration is repaired"},
		}
		caps := commandCaps(ui.DetectCapsFor(stdout, ""), minimal)
		ui.PrintDoctor(stdout, caps, report)
		return 1
	default:
		terminalui.PrintFailure(stderr, commandCaps(ui.DetectCapsFor(stderr, ""), minimal), engine, "config", loadErr)
		return 2
	}
}

func printBoundedPlain(w io.Writer, value string, minimal bool) {
	caps := commandCaps(ui.DetectCapsFor(w, ""), minimal)
	if !caps.IsTTY {
		caps = ui.MinimalCaps(caps)
	}
	width := caps.Columns
	if width <= 0 {
		width = 80
	}
	fmt.Fprintln(w, ui.TruncateText(ui.PlainInline(value), width, caps))
}

func loadErrString(err error) string {
	if err == nil {
		return "unknown configuration error"
	}
	return err.Error()
}

func boundedPlain(value string, width int) string {
	return ui.TruncateText(ui.PlainInline(value), width, ui.Caps{Dumb: true})
}

type wrapperUpdateArtifact struct {
	liveTarget bool
	Version    string
	URL        string
	SHA256     string
	HostSecure *bool
}

func resolveWrapperUpdateArtifact(ctx context.Context, cfg *config.Config, current string, session *claude.AuthSession) (wrapperUpdateArtifact, error) {
	if cfg == nil {
		return wrapperUpdateArtifact{}, fmt.Errorf("wrapper config unavailable")
	}
	var hostSecure *bool
	client, err := orchestrator.New(orchestrator.Options{
		BaseURL:       cfg.Orchestrator.BaseURL,
		APIKey:        cfg.Orchestrator.APIKey,
		CABundlePath:  caBundlePath(cfg),
		AllowInsecure: cfg.Orchestrator.AllowInsecure,
	})
	if err == nil {
		if resp, rerr := client.AuthRetrieve(ctx, ""); rerr == nil && resp != nil {
			if securityErr := updateCommandAuthSessionSecurity(session, resp); securityErr != nil {
				return wrapperUpdateArtifact{}, fmt.Errorf("persist API host security state: %w", securityErr)
			}
			if secure, known := resp.HostSecurity(); known {
				hostSecure = &secure
			}
			if artifact, ok := artifactFromVersionSummary(resp.Versions); ok {
				if secure, known := resp.HostSecurity(); known {
					artifact.HostSecure = &secure
				}
				return validateWrapperUpdateArtifact(artifact, current)
			}
			switch strings.ToLower(strings.TrimSpace(resp.Status)) {
			case "insecure":
				return wrapperUpdateArtifact{}, fmt.Errorf("insecure host approval pending; open the host window first")
			case "insecure-denied":
				return wrapperUpdateArtifact{}, fmt.Errorf("insecure host approval denied")
			}
		}
	}
	return validateWrapperUpdateArtifact(wrapperUpdateArtifact{
		Version:    cfg.Wrapper.Version,
		URL:        cfg.Wrapper.BinaryURL,
		SHA256:     cfg.Wrapper.BinarySHA256,
		HostSecure: hostSecure,
	}, current)
}

func artifactFromVersionSummary(v *orchestrator.VersionSummary) (wrapperUpdateArtifact, bool) {
	if v == nil || !v.AutoUpdateEnabled || v.WrapperVersion == nil || v.WrapperURL == nil || v.WrapperSHA256 == nil {
		return wrapperUpdateArtifact{}, false
	}
	artifact := wrapperUpdateArtifact{
		liveTarget: true,
		Version:    strings.TrimSpace(*v.WrapperVersion),
		URL:        strings.TrimSpace(*v.WrapperURL),
		SHA256:     strings.TrimSpace(*v.WrapperSHA256),
	}
	if artifact.Version == "" || artifact.URL == "" || artifact.SHA256 == "" {
		return wrapperUpdateArtifact{}, false
	}
	return artifact, true
}

func validateWrapperUpdateArtifact(artifact wrapperUpdateArtifact, current string) (wrapperUpdateArtifact, error) {
	if artifact.Version == "" || artifact.URL == "" || artifact.SHA256 == "" {
		return wrapperUpdateArtifact{}, fmt.Errorf("wrapper update metadata incomplete")
	}
	if cmp, ok := compareSemver(artifact.Version, current); ok && cmp < 0 {
		return wrapperUpdateArtifact{}, fmt.Errorf("refusing to downgrade wrapper from %s to %s", current, artifact.Version)
	}
	return artifact, nil
}

func compareSemver(a, b string) (int, bool) {
	av, okA := parseSemverTriple(a)
	bv, okB := parseSemverTriple(b)
	if !okA || !okB {
		return 0, false
	}
	for i := 0; i < 3; i++ {
		if av[i] < bv[i] {
			return -1, true
		}
		if av[i] > bv[i] {
			return 1, true
		}
	}
	return 0, true
}

func parseSemverTriple(v string) ([3]int, bool) {
	var out [3]int
	base := strings.TrimPrefix(strings.TrimSpace(v), "v")
	if idx := strings.IndexAny(base, "+-"); idx >= 0 {
		base = base[:idx]
	}
	parts := strings.Split(base, ".")
	if len(parts) != 3 {
		return out, false
	}
	for i, part := range parts {
		n, err := strconv.Atoi(part)
		if err != nil || n < 0 {
			return out, false
		}
		out[i] = n
	}
	return out, true
}

// parseFlags pulls flags + positional args out of argv, honouring "--" as
// passthrough sentinel.
//
// Help passthrough is detected first so reserved Claude subcommands like
// `clx mcp --help` route straight to the upstream binary without the wrapper
// rejecting any unknown flags.
func parseFlags(args []string) (flags, []string, []string) {
	var f flags
	wrapperHelp := wrapperHelpRequested(args)
	if !wrapperHelp && isHelpPassthrough(args) {
		f.helpPassthrough = true
		return f, nil, nil
	}
	var positional, passthrough []string
	consumedDash := false
	for i := 0; i < len(args); i++ {
		a := args[i]
		if consumedDash {
			passthrough = append(passthrough, a)
			continue
		}
		switch {
		case a == "--":
			consumedDash = true
		case a == "--help" || a == "-h":
			if wrapperHelp {
				continue
			}
			f.helpPassthrough = true
			return f, nil, nil
		case a == "--version" || a == "-V" || a == "--wrapper-version" || a == "-W":
			f.versionFlag = true
		case a == "--wrapper-help":
			f.wrapperHelp = true
		case a == "--update" || a == "-U":
			f.updateFlag = true
		case a == "--uninstall":
			f.uninstallFlag = true
		case a == "--status":
			f.statusFlag = true
		case a == "--doctor":
			f.doctorFlag = true
		case a == "--silent":
			f.silent = true
		case a == "--debug" || a == "--verbose":
			f.debug = true
			_ = os.Setenv("CLAUDE_DEBUG", "1")
		case a == "--minimal" || a == "--minimal-output":
			f.minimal = true
		case a == "--quota-choice-reset":
			f.quotaChoiceReset = true
		case a == "--skip-boot" || a == "--no-banner":
			f.skipBoot = true
		case a == "-4" || a == "--ipv4":
			f.forceIPv4 = true
			_ = os.Setenv("CLAUDE_FORCE_IPV4", "1")
		case a == "--allow-concurrent-sync":
			f.allowConc = true
		case a == "--cron":
			f.cronArgs = []string{}
			if i+1 < len(args) {
				next := args[i+1]
				if !strings.HasPrefix(next, "-") {
					f.cronArgs = []string{next}
					i++
				}
			}
		case a == "--execute":
			if i+1 < len(args) && strings.TrimSpace(args[i+1]) != "" {
				f.executePrompt = args[i+1]
				i++
			} else {
				f.executeInvalid = true
				if i+1 < len(args) {
					i++
				}
			}
		case a == "--continue" || a == "-c":
			// Forwarded straight to the upstream `claude` CLI through the
			// normal lifecycle.
			f.continueSession = true
			passthrough = append(passthrough, "--continue")
		case a == "--dangerously-skip-permissions":
			f.dangerouslySkipPermissions = true
			passthrough = append(passthrough, a)
		// Normalised onto the wrapper's `resume` subcommand rather than pushed
		// to passthrough, so `clx resume`, `clx --resume` and `clx -r` all
		// resolve to the same upstream argv. See resumeArgs.
		case a == "--resume" || a == "-r":
			f.resumeFlag = true
			f.resumeSession = ""
			if i+1 < len(args) && !strings.HasPrefix(args[i+1], "-") {
				f.resumeSession = args[i+1]
				i++
			}
		case strings.HasPrefix(a, "--resume="):
			f.resumeFlag = true
			f.resumeSession = strings.TrimPrefix(a, "--resume=")
		case a == "--config" && i+1 < len(args):
			f.configPath = args[i+1]
			i++
		case strings.HasPrefix(a, "--config="):
			f.configPath = strings.TrimPrefix(a, "--config=")
		default:
			positional = append(positional, a)
		}
	}
	return f, positional, passthrough
}

func wrapperHelpRequested(args []string) bool {
	for i := 0; i < len(args); i++ {
		a := args[i]
		if a == "--" {
			return false
		}
		if a == "--wrapper-help" {
			return true
		}
		switch a {
		case "--execute", "--config":
			if i+1 < len(args) {
				i++
			}
		case "--resume", "-r", "--cron":
			if i+1 < len(args) && !strings.HasPrefix(args[i+1], "-") {
				i++
			}
		}
	}
	return false
}

// resolveCommand normalises wrapper flags and positional subcommands onto one
// dispatch shape. Keeping this pure makes aliases testable without loading a
// signed config or invoking the networked lifecycle.
func resolveCommand(f flags, positional []string) (string, []string) {
	sub := "run"
	subArgs := positional
	if len(positional) > 0 {
		sub = positional[0]
		subArgs = positional[1:]
	}

	switch {
	case f.updateFlag:
		sub = "update"
	case f.uninstallFlag:
		sub = "uninstall"
	case f.statusFlag:
		sub = "status"
	case f.doctorFlag:
		sub = "doctor"
	case f.cronArgs != nil:
		sub = "cron"
		subArgs = f.cronArgs
	case f.executePrompt != "":
		sub = "execute"
		subArgs = positional
	case f.resumeFlag:
		// Resume intent came from a flag, so positional contains only real
		// resume arguments and must not lose its first element as a subcommand.
		sub = "resume"
		subArgs = positional
		if f.resumeSession != "" {
			subArgs = append([]string{f.resumeSession}, subArgs...)
		}
	}

	return sub, subArgs
}

func conflictingActions(f flags, positional []string) []string {
	actions := []string{}
	seen := map[string]bool{}
	add := func(enabled bool, key, label string) {
		if enabled && !seen[key] {
			seen[key] = true
			actions = append(actions, label)
		}
	}
	add(f.wrapperHelp, "help", "--wrapper-help")
	add(f.versionFlag, "version", "--version")
	add(f.updateFlag, "update", "--update")
	add(f.uninstallFlag, "uninstall", "--uninstall")
	add(f.statusFlag, "status", "--status")
	add(f.doctorFlag, "doctor", "--doctor")
	add(f.cronArgs != nil, "cron", "--cron")
	add(f.executePrompt != "" || f.executeInvalid, "execute", "--execute")
	add(f.resumeFlag, "resume", "--resume")
	add(f.continueSession, "run", "--continue")
	if !f.resumeFlag && f.executePrompt == "" && !f.executeInvalid && len(positional) > 0 && wrapperOwnedSubcommands[positional[0]] {
		add(true, positional[0], positional[0])
	}
	return actions
}

func cmdStatus(ctx context.Context, cfg *config.Config, wrapperVersion string, stdout, stderr io.Writer, minimal bool) (code int) {
	session, err := claude.StartAuthSession(!cfg.Host.Secure)
	if err != nil {
		ui.Say(stderr, "clx", ui.ToneFail, "status", "start auth session: "+fmt.Sprint(err))
		return 1
	}
	defer func() {
		_, cleanupErr := session.CloseAndPurgeIfLast()
		if cleanupErr != nil {
			ui.Say(stderr, "clx", ui.ToneFail, "status", "finalize auth session: "+fmt.Sprint(cleanupErr))
			code = 1
		}
	}()
	logoutHold, logoutErr := claude.LogoutIntentActive()
	if logoutErr != nil {
		ui.Say(stderr, "clx", ui.ToneFail, "status", "inspect logout intent: "+fmt.Sprint(logoutErr))
		return 1
	}
	client, err := orchestrator.New(orchestrator.Options{
		BaseURL:       cfg.Orchestrator.BaseURL,
		APIKey:        cfg.Orchestrator.APIKey,
		CABundlePath:  caBundlePath(cfg),
		AllowInsecure: cfg.Orchestrator.AllowInsecure,
	})
	if err != nil {
		terminalui.Failure(stderr, "clx", "status", err)
		return 1
	}
	requestGeneration := claude.AuthGeneration{}
	requestSnapshot := claude.AuthSnapshot{}
	digest := ""
	if snap, snapErr := claude.ReadAuthForRetrieveSnapshot(); snapErr == nil {
		requestSnapshot = snap
		requestGeneration = snap.Generation
		if !logoutHold {
			digest = snap.DigestForServer()
		}
	} else if !errors.Is(snapErr, os.ErrNotExist) {
		ui.Say(stderr, "clx", ui.ToneFail, "status", fmt.Sprint(snapErr))
		return 1
	}
	resp, authErr := client.AuthRetrieve(ctx, digest)
	if securityErr := updateCommandAuthSessionSecurity(session, resp); securityErr != nil {
		authErr = errors.Join(authErr, fmt.Errorf("persist API host security state: %w", securityErr))
	}
	authSynced := false

	// Seed credentials on a fresh install: if the server returns auth and the
	// local status is outdated/missing/updated, write it now so the first
	// `clx run` doesn't hit Claude's interactive login screen.
	if authErr == nil && !logoutHold && resp != nil && len(resp.Auth) > 0 {
		switch strings.ToLower(strings.TrimSpace(resp.Status)) {
		case "outdated", "updated", "missing":
			authPath, _ := claude.AuthPath()
			if !claude.ServerAuthMayReplace(requestSnapshot, resp.Auth, resp.CanonicalLastRefresh, resp.VerificationState, resp.CandidateRejectedDefinitive) {
				break
			}
			if claude.AuthMatchesCanonical(authPath, resp.Auth) {
				// The server compares the fleet envelope digest, while Claude's
				// native file omits last_refresh. Treat equivalent credentials as
				// current without rewriting or claiming an update.
				resp.Status = "valid"
				break
			}
			applied, err := claude.WriteVerifiedServerAuthIfCurrentWithDigest(
				resp.Auth,
				resp.CanonicalDigest,
				resp.VerificationState,
				requestGeneration,
			)
			if err != nil {
				authErr = fmt.Errorf("apply canonical auth: %w", err)
			} else if applied {
				authSynced = true
			} else if blockedErr := claude.BlockedCanonicalWriteError(requestSnapshot, resp.Auth, resp.CandidateRejectedDefinitive); blockedErr != nil {
				authErr = blockedErr
			} else if claude.HasLogoutIntent() {
				resp.Status = "missing"
				resp.Auth = nil
				resp.Message = "Local Claude logout is authoritative; re-authentication is required."
			}
		}
	}
	if !logoutHold {
		finalLogout, finalLogoutErr := claude.LogoutIntentActive()
		if finalLogoutErr != nil {
			authErr = errors.Join(authErr, fmt.Errorf("inspect logout intent after status request: %w", finalLogoutErr))
		} else {
			logoutHold = finalLogout
		}
	}
	if logoutHold && resp != nil {
		resp.Status = "missing"
		resp.Auth = nil
		resp.VerificationState = ""
		resp.Message = "Explicitly logged out locally; run `clx auth login` to authenticate again."
	}

	state := summary.Build(ctx, summary.Inputs{
		Config:         cfg,
		WrapperVersion: wrapperVersion,
		Auth:           resp,
		AuthErr:        authErr,
		AuthSynced:     authSynced,
		StatusOnly:     true,
		Pool:           statusPool(ctx, client, resp),
		LoginAccount:   lifecycle.SignInHint(client, resp),
	})
	if logoutHold {
		state.ResultLabel = "Explicitly logged out locally; run `clx auth login` to authenticate again."
		state.ResultTone = ui.ToneFail
	}
	if minimal {
		ui.PrintMinimalScreen(stdout, state)
	} else {
		ui.PrintBootScreen(stdout, state)
		if line := libcselect.Description("claude"); line != "" {
			fmt.Fprintln(stdout, line)
		}
	}
	if state.ResultTone == ui.ToneFail {
		return 1
	}
	return 0
}

// statusPool reads the scope's full pool view for the status card; nil keeps
// the auth answer's own quota_pool. AuthRetrieve bound client.Pool to this
// scope's binding file.
func statusPool(ctx context.Context, client *orchestrator.Client, resp *orchestrator.AuthRetrieveResponse) *poolview.State {
	if resp == nil || resp.QuotaUnlimited {
		return nil
	}
	return poolview.ForStatus(ctx, client, client.Pool, "claude", resp.QuotaPool, resp.AccountID)
}

func cmdAuthUpload(ctx context.Context, cfg *config.Config, stdout, stderr io.Writer) (code int) {
	session, err := claude.StartAuthSession(!cfg.Host.Secure)
	if err != nil {
		ui.Say(stderr, "clx", ui.ToneFail, "auth-upload", "start auth session: "+fmt.Sprint(err))
		return 1
	}
	defer func() {
		_, cleanupErr := session.CloseAndPurgeIfLast()
		if cleanupErr != nil {
			ui.Say(stderr, "clx", ui.ToneFail, "auth-upload", "finalize auth session: "+fmt.Sprint(cleanupErr))
			code = 1
		}
	}()
	keptNewer, err := uploadCurrentClaudeAuth(ctx, cfg, session)
	if err != nil {
		if errors.Is(err, errClaudeCanonicalWon) {
			ui.Say(stdout, "clx", ui.ToneWarn, "auth-upload", "submitted credentials lost arbitration; restored the server's verified Claude credentials")
			return 0
		}
		ui.Say(stderr, "clx", ui.ToneFail, "auth-upload", fmt.Sprint(err))
		return 1
	}
	if keptNewer {
		ui.Say(stdout, "clx", ui.ToneWarn, "auth-upload", "accepted; newer local credentials or logout intent kept")
		return 0
	}
	ui.Say(stdout, "clx", ui.ToneOK, "auth-upload", "ok")
	return 0
}

func cmdSessionAuthSync(ctx context.Context, cfg *config.Config, logger *slog.Logger, stderr io.Writer) (code int) {
	active, err := claude.HasActiveAuthChild()
	if err != nil {
		ui.Say(stderr, "clx", ui.ToneFail, "auth-sync", "inspect active Claude child: "+fmt.Sprint(err))
		return 1
	}
	if !active {
		return 0
	}
	ctx, cancel := context.WithTimeout(ctx, 15*time.Second)
	defer cancel()
	session, err := claude.StartAuthSessionContext(ctx, false)
	if err != nil {
		ui.Say(stderr, "clx", ui.ToneFail, "auth-sync", "start auth session: "+fmt.Sprint(err))
		return 1
	}
	defer func() {
		cleanupCtx, cleanupCancel := context.WithTimeout(context.Background(), time.Second)
		defer cleanupCancel()
		if _, err := session.CloseAndPurgeIfLastContext(cleanupCtx); err != nil {
			ui.Say(stderr, "clx", ui.ToneFail, "auth-sync", "finalize auth session: "+fmt.Sprint(err))
			code = 1
		}
	}()
	active, err = claude.HasActiveAuthChild()
	if err != nil || !active {
		if err != nil {
			ui.Say(stderr, "clx", ui.ToneFail, "auth-sync", "inspect active Claude child: "+fmt.Sprint(err))
			return 1
		}
		return 0
	}
	opts := orchestrator.Options{BaseURL: cfg.Orchestrator.BaseURL, APIKey: cfg.Orchestrator.APIKey, AllowInsecure: cfg.Orchestrator.AllowInsecure, Logger: logger}
	if cfg.Orchestrator.CABundlePath != nil {
		opts.CABundlePath = *cfg.Orchestrator.CABundlePath
	}
	client, err := orchestrator.New(opts)
	if err != nil {
		ui.Say(stderr, "clx", ui.ToneFail, "auth-sync", fmt.Sprint(err))
		return 1
	}
	syncCtx, cancel := context.WithTimeout(ctx, 15*time.Second)
	defer cancel()
	result, err := lifecycle.SyncSessionAuth(syncCtx, client, logger)
	if result.HostSecure != nil {
		err = errors.Join(err, session.SetPurgeOnLastExitContext(syncCtx, !*result.HostSecure))
	}
	if err != nil {
		ui.Say(stderr, "clx", ui.ToneFail, "auth-sync", err.Error())
		return 1
	}
	return 0
}

func cmdCron(ctx context.Context, cfg *config.Config, args []string, stdout, stderr io.Writer, minimal bool) int {
	action := "run"
	if len(args) > 0 {
		action = args[0]
	}
	switch action {
	case "install":
		if err := hostcron.Install(ctx, cfg); err != nil {
			terminalui.Failure(stderr, "clx", "cron install", err)
			return 1
		}
		ui.Say(stdout, "clx", ui.ToneOK, "cron", "installed")
		return 0
	case "remove":
		if err := hostcron.Remove(ctx); err != nil {
			terminalui.Failure(stderr, "clx", "cron remove", err)
			return 1
		}
		ui.Say(stdout, "clx", ui.ToneOK, "cron", "removed")
		return 0
	case "run":
		if !hostcron.IsEngineOnly() {
			if err := hostcron.Run(ctx, cfg, minimal, stdout, stderr); err != nil {
				terminalui.Failure(stderr, "clx", "cron", err)
				return 1
			}
			return 0
		}
		// The coordinator already skips a suspended engine; this keeps any
		// other caller of the engine-only tick from updating or syncing it.
		if cfg.EngineSuspended(config.EngineClaude) {
			printBoundedPlain(stdout, "cron: claude suspended fleet-wide; skipping maintenance tick", minimal)
			return 0
		}
		res, err := enginecron.TickWithOptions(ctx, cfg, minimal)
		if err != nil {
			terminalui.Failure(stderr, "clx", "cron", err)
			return 1
		}
		printBoundedPlain(stdout, formatCronResult(res, minimal), minimal)
		return 0
	default:
		printBoundedPlain(stderr, "clx cron: unknown action: "+action, minimal)
		fmt.Fprintln(stderr, "usage: clx cron [install|remove|run]")
		return 2
	}
}

// formatCronResult renders a one-line summary of a cron Tick for human
// consumption — same shape as the cdx side. Keeps `clx --cron` from being
// silent on the common no-op path.
func formatCronResult(r enginecron.Result, minimal bool) string {
	arrow := "→"
	if minimal {
		arrow = "->"
	}
	// Appended only on failure: a healthy tick keeps its existing wording, and a
	// silent content-sync failure would otherwise read as "cron: ok".
	suffix := ""
	if r.SyncAction == "failed" {
		suffix = " sync=failed"
	}
	switch {
	case r.WrapperAction == "disable":
		return fmt.Sprintf("cron: binary updates disabled; managed sync retained (reported=%t)%s", r.Reported, suffix)
	case r.WrapperAction == "updated":
		return fmt.Sprintf("cron: wrapper updated %s %s %s (re-exec)", r.WrapperVersion, arrow, r.WrapperTarget)
	case r.CodexAction == "updated":
		return fmt.Sprintf("cron: claude updated %s %s %s (wrapper %s, reported=%t)%s", r.CodexBefore, arrow, r.CodexVersion, r.WrapperVersion, r.Reported, suffix)
	case r.CodexAction == "skipped_override":
		return fmt.Sprintf("cron: Claude update skipped (CLX_CLAUDE_BIN override, reported=%t)%s", r.Reported, suffix)
	case r.CodexAction == "skipped_external":
		return fmt.Sprintf("cron: Claude update skipped (no Claude Code build for this platform; operator-provided CLI, claude %s, reported=%t)%s", r.CodexVersion, r.Reported, suffix)
	default:
		return fmt.Sprintf("cron: ok (wrapper %s, claude %s, no updates, reported=%t)%s", r.WrapperVersion, r.CodexVersion, r.Reported, suffix)
	}
}

func caBundlePath(cfg *config.Config) string {
	if cfg == nil || cfg.Orchestrator.CABundlePath == nil {
		return ""
	}
	return *cfg.Orchestrator.CABundlePath
}
