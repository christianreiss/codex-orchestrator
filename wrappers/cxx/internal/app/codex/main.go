// cdx — Codex Orchestrator wrapper, engine=codex.
//
// Subcommands: run (default), resume, status, doctor, lane, profile, exec,
// auth-upload, --version, --update, --cron [install|remove|run], --uninstall,
// --execute, --resume.
package codexapp

import (
	"context"
	"errors"
	"fmt"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/libcselect"
	"io"
	"log/slog"
	"os"
	"os/exec"
	"strconv"
	"strings"
	"time"

	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/operatorerror"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/terminalui"

	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/accountscli"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/authreconcile"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/clihelp"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/codex"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/communicator"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/config"
	hostcron "github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/cron"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/fleetconfig"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/ipc"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/launchupdate"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/layout"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/log"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/maintenance"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/nativeargs"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/nativeprocess"
	enginecron "github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/persona/codex/cron"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/persona/codex/lifecycle"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/persona/codex/orchestrator"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/persona/codex/summary"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/persona/codex/ui"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/persona/codex/uninstall"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/persona/codex/update"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/poolview"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/quotaadvice"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/sessionguard"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/signing"
)

// maxRestartDepth caps how many times the wrapper may re-exec itself after a
// self-update before it bails out. Each self-update increments
// CODEX_WRAPPER_RESTART_DEPTH; >2 means the new binary is also asking for
// another update, which is almost certainly a feedback loop.
const maxRestartDepth = 2

var (
	Version   = "dev"
	Commit    = "unknown"
	BuildDate = "unknown"
)

// HostSyncAfterUpdate makes `update` re-exec into the host-level `cxx sync`
// (every installed engine) instead of this persona's own `cdx sync`. `cxx
// update` authenticates the artifact request through whichever engine config
// exists, but the binary it installs is shared, so the follow-up sync must not
// be narrowed to that one persona. cmd/cxx sets it; nothing else may.
var HostSyncAfterUpdate bool

func postUpdateSyncEngine() string {
	if HostSyncAfterUpdate {
		return ""
	}
	return layout.EngineCodex
}

// postUpdateSyncArgv carries the operator's configuration and presentation
// choices into the second pass. For a persona re-exec --config is not optional:
// without it, `cdx update --config /custom.json` would re-exec into a sync that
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

// Run executes the Codex-compatible wrapper persona. The multicall dispatcher
// passes argv without the program name so alias and explicit cxx dispatch are
// behaviorally identical.
func Run(args []string, stdout, stderr io.Writer) int {
	return run(args, stdout, stderr)
}

// RunWithChoice returns only after persona auth leases have been released.
func RunWithChoice(args []string, stdout, stderr io.Writer, choice *quotaadvice.Session) int {
	return run(args, stdout, stderr, choice)
}

// RunNative supervises a native Codex invocation without interpreting wrapper
// flags, commands or profile shorthand. Managed auth and messaging still apply.
func RunNative(args []string, stdout, stderr io.Writer) int {
	return runMode(args, stdout, stderr, true)
}

func RunNativeWithChoice(args []string, stdout, stderr io.Writer, choice *quotaadvice.Session) int {
	return runMode(args, stdout, stderr, true, choice)
}

func nativeSubcommand(args []string) string {
	command, _ := nativeargs.Command("codex", args)
	return command
}

func nativeHeadless(args []string) bool {
	command := nativeSubcommand(args)
	return command == "exec" || command == "e" || command == "review"
}

// sessionCommandArgs preserves the wrapper's raw `exec -- <args...>` grammar,
// while routing every native conversation command through managed registration.
func sessionCommandArgs(sub string, args, passthrough []string) ([]string, bool) {
	var prefix []string
	switch sub {
	case "run":
		// A native `codex mcp add …` arrives here as `run` with the whole argv.
		// Utilities take the same raw path as `cdx mcp …` and `cdx exec -- mcp …`
		// (and clx's native commands): no managed sync into CODEX_HOME, no banner.
		if raw := append(append([]string{}, args...), passthrough...); !conversationArgs(raw) {
			return raw, false
		}
	case "exec":
		raw := append(append([]string{}, args...), passthrough...)
		if nativeargs.Has("codex", raw, "--help", "--version") {
			return raw, false
		}
		return raw, conversationArgs(raw)
	case "e", "review", "fork":
		prefix = []string{sub}
	default:
		return nil, false
	}
	return append(append(prefix, args...), passthrough...), true
}

// conversationArgs reports whether native argv starts a Codex conversation.
// Raw diagnostics, auth and utilities keep their existing native path. An
// unrecognized positional is the native TUI's initial prompt.
func conversationArgs(raw []string) bool {
	command := nativeSubcommand(raw)
	return command == "" || !reservedCodexSubcommands[command] || command == "exec" || command == "e" || command == "review" || command == "resume" || command == "fork"
}

func cmdSession(ctx context.Context, cfg *config.Config, f flags, logger *slog.Logger, args []string) (int, error) {
	return lifecycle.Run(ctx, lifecycle.Options{
		QuotaChoiceReset:    f.quotaChoiceReset,
		Config:              cfg,
		ExtraArgs:           args,
		Headless:            nativeHeadless(args),
		Resumed:             nativeargs.Resumed("codex", args),
		SkipBoot:            f.skipBoot || f.silent,
		Minimal:             f.minimal,
		AllowConcurrentSync: f.allowConc,
		Logger:              logger,
		WrapperVersion:      Version,
	})
}

func invocationFlags(args []string, native bool) (flags, []string, []string) {
	if native {
		f := flags{helpPassthrough: nativeargs.Has("codex", args, "--help", "--version") || nativeSubcommand(args) == "help"}
		command := nativeSubcommand(args)
		if command == "login" || command == "logout" {
			// Route auth through its existing journal/upload boundary; retain the
			// entire argv separately so native global options stay in place.
			return f, []string{command}, append([]string(nil), args...)
		}
		return f, nil, append([]string(nil), args...)
	}
	return parseFlags(args)
}

// Parsed flags shared across subcommands.
type flags struct {
	quotaChoiceReset bool

	configPath     string
	silent         bool
	debug          bool
	minimal        bool
	skipBoot       bool
	versionFlag    bool
	updateFlag     bool
	uninstallFlag  bool
	statusFlag     bool
	doctorFlag     bool
	wrapperHelp    bool
	cronArgs       []string
	executePrompt  string
	executeInvalid bool
	// resumeFlag records that --resume was given at all; resumeSession holds
	// its optional value. The two are distinct because a bare --resume is a
	// valid request for the upstream session picker, which resumeSession ==
	// "" cannot express on its own.
	resumeFlag      bool
	resumeSession   string
	forceIPv4       bool
	allowConc       bool
	helpPassthrough bool
}

// wrapperOwnedSubcommands are subcommand tokens owned by the wrapper itself —
// these must never be re-routed as profile shorthand even if a matching profile
// (`<NAME>.config.toml`, or a legacy [profiles.NAME] section) exists.
var wrapperOwnedSubcommands = map[string]bool{
	"run":              true,
	"status":           true,
	"doctor":           true,
	"auth-upload":      true,
	"auth-reconcile":   true,
	"auth-sync":        true, // internal active-session convergence, not CLI launch
	"auth-upload-auto": true, // internal upload, never an explicit login
	"lane":             true,
	"accounts":         true,
	"profile":          true,
	"update":           true,
	"uninstall":        true,
	"cron":             true,
	"execute":          true,
	"sync":             true,
	"ls":               true,
	"resume":           true,
}

// resumeArgs builds the upstream argv for a resume request. Codex spells resume
// as a subcommand (`codex resume [SESSION_ID] [PROMPT]`), so the token leads and
// any session id / trailing prompt follows positionally. Both `cdx resume ...`
// and `cdx --resume <id> ...` funnel through here, which is what keeps the two
// spellings from drifting apart again.
func resumeArgs(rest, passthrough []string) []string {
	out := append([]string{"resume"}, rest...)
	return append(out, passthrough...)
}

// isProfileShorthand reports whether `sub` is a candidate for the legacy
// `cdx <profile-name>` shorthand: not empty, not a wrapper-owned subcommand,
// and not one of the reserved Codex subcommand names. The caller still has
// to confirm the profile actually exists in config.toml.
func isProfileShorthand(sub string) bool {
	if sub == "" {
		return false
	}
	if wrapperOwnedSubcommands[sub] {
		return false
	}
	if reservedCodexSubcommands[sub] {
		return false
	}
	return true
}

// reservedCodexSubcommands lists the Codex subcommands the wrapper must never
// interpret as profile shorthand and whose `--help` invocations are passed
// straight through to the upstream codex CLI.
//
// Re-synced against `codex --help` on codex-cli 0.167.0, 2026-11-06. `update`
// and `doctor` are absent on purpose: both are wrapperOwnedSubcommands above,
// because the fleet pins the Codex version and cdx runs its own doctor.
//
// Re-synced against Codex 0.175.0, 2026-12-09: native 0.175 removed `apply`
// (alias `a`) and `cloud`; they stay reserved on purpose, as this set is a
// version-agnostic superset and older hosts still have those commands.
var reservedCodexSubcommands = map[string]bool{
	"exec":             true,
	"e":                true,
	"review":           true,
	"login":            true,
	"logout":           true,
	"mcp":              true,
	"app-server":       true,
	"completion":       true,
	"sandbox":          true,
	"debug":            true,
	"apply":            true,
	"a":                true,
	"resume":           true,
	"fork":             true,
	"cloud":            true,
	"features":         true,
	"help":             true,
	"agents":           true,
	"archive":          true,
	"unarchive":        true,
	"delete":           true,
	"queue":            true,
	"plugin":           true,
	"remote-control":   true,
	"exec-server":      true,
	"migrate-rollouts": true,
	"migrate-nfs-db":   true,
}

// isHelpPassthrough returns true when argv requests upstream Codex help text.
// Matched forms (per legacy fe70ac3:docs/interface-cdx.md):
//   - top-level `--help` / `-h` appearing before any positional token
//   - bare `help` as the first positional token
//   - `<reserved-subcommand> ... --help` / `<reserved-subcommand> ... -h`
//
// The wrapper must not perform any side effects (lock, sync, boot screen) in
// these cases — argv is execed straight into the real codex binary.
func isHelpPassthrough(args []string) bool {
	first := ""
	for i := 0; i < len(args); i++ {
		arg := args[i]
		if arg == "--" {
			break
		}
		if nativeargs.Has("codex", []string{arg}, "--help") {
			return first == "" || reservedCodexSubcommands[first]
		}
		// Legacy wrapper-only value options are not part of native Codex grammar.
		if arg == "--resume" || arg == "--execute" || arg == "--cron" {
			i++
			continue
		}
		if strings.HasPrefix(arg, "-") {
			i = nativeargs.ValueEnd("codex", args, i)
			continue
		}
		if first == "" {
			first = arg
		}
	}
	return first == "help"
}

// helpExecArgv removes wrapper-only presentation flags before handing a help
// request to the upstream CLI. Tokens after `--` belong to Codex and are left
// untouched.
func helpExecArgv(args []string) []string {
	out := make([]string, 0, len(args))
	for i, arg := range args {
		if arg == "--" {
			out = append(out, args[i:]...)
			break
		}
		if arg == "--minimal" || arg == "--minimal-output" {
			continue
		}
		out = append(out, arg)
	}
	return out
}

func run(args []string, stdout, stderr io.Writer, choices ...*quotaadvice.Session) int {
	return runMode(args, stdout, stderr, false, choices...)
}

func runMode(args []string, stdout, stderr io.Writer, native bool, choices ...*quotaadvice.Session) (exitCode int) {
	if !native && authreconcile.HelpRequested(args) {
		authreconcile.PrintHelp(stdout)
		return 0
	}
	if !native && len(args) > 0 && args[0] == "accounts" && clihelp.Requested(args[1:]) {
		fmt.Fprint(stdout, accountscli.Usage("cdx", "Codex"))
		return 0
	}
	// A self-update exec hands its durable purge IDs and one inherited shared
	// lease to the new wrapper. Adopt that handoff before even the restart-depth
	// or config checks so every exit path services an insecure purge request.
	handoffSession, handoffErr := codex.ResumeAuthSessionReexecHandoff()
	if handoffErr != nil {
		ui.Say(stderr, "cdx", ui.ToneFail, "auth", "resume auth session after update: "+fmt.Sprint(handoffErr))
		return 1
	}
	if handoffSession != nil {
		defer func() {
			removed, _, finishErr := codex.FinishAuthSession(handoffSession)
			if finishErr != nil {
				ui.Say(stderr, "cdx", ui.ToneFail, "auth", "auth session cleanup after update: "+fmt.Sprint(finishErr))
				exitCode = 1
			} else if removed {
				ui.Say(stderr, "cdx", ui.ToneDim, "auth", "insecure-host credentials purged")
			}
		}()
	}

	// Restart-loop guard: each successful self-update increments
	// CODEX_WRAPPER_RESTART_DEPTH and re-execs us. Cap that at maxRestartDepth
	// so a misbehaving server (or a corrupt local binary that keeps reporting
	// itself out-of-date) cannot fork-bomb our way out of the host.
	depth, _ := strconv.Atoi(os.Getenv("CODEX_WRAPPER_RESTART_DEPTH"))
	if depth > maxRestartDepth {
		ui.Sayf(stderr, "cdx", ui.ToneFail, "", "restart depth %d exceeded cap %d - refusing to continue", depth, maxRestartDepth)
		return 70
	}

	// Snapshot argv before any flag parsing so the update path can re-exec
	// the freshly installed binary with the exact same command the operator
	// originally typed.
	snap := make([]string, len(args))
	copy(snap, args)
	if native {
		snap = append([]string{"native", config.EngineCodex, "--"}, snap...)
	}
	update.SnapshottedArgv = snap

	// Propagate the build-time wrapper version into the cron package so its
	// /cron/check + /cron/report payloads carry the right wrapper_version.
	enginecron.WrapperVersion = Version

	ctx, cancel := nativeprocess.NotifyContext(context.Background())
	defer cancel()
	if len(choices) > 0 {
		ctx = quotaadvice.WithSession(ctx, choices[0])
	}

	f, positional, passthrough := invocationFlags(args, native)
	terminalui.SetForceMinimal(f.minimal)
	if actions := conflictingActions(f, positional); len(actions) > 1 {
		ui.Say(stderr, "cdx", ui.ToneFail, "usage", "conflicting wrapper actions: "+strings.Join(actions, ", "))
		return 2
	}

	if f.wrapperHelp {
		ui.PrintWrapperHelp(stdout, commandCaps(ui.DetectCapsFor(stdout, ""), f.minimal))
		return 0
	}

	// Help passthrough bypasses config, sync, update checks, boot screen, and
	// footer. The wrapper supervises the native child while holding home-keyed
	// session + active-child leases, then performs last-session purge cleanup.
	// Wrapper-only presentation flags are removed before launch.
	if f.helpPassthrough {
		cli, err := codex.FindCLI()
		if err != nil {
			ui.Say(stderr, "cdx", ui.ToneFail, "help", fmt.Sprint(err))
			return 127
		}
		execArgs := helpExecArgv(args)
		if native {
			execArgs = append([]string(nil), args...)
		}
		exit, removed, runErr := runHelpChild(ctx, cli, execArgs, stdout, stderr)
		if removed {
			ui.Say(stderr, "cdx", ui.ToneDim, "auth", "insecure-host credentials purged")
		}
		if runErr != nil {
			ui.Say(stderr, "cdx", ui.ToneFail, "help", fmt.Sprint(runErr))
		}
		return exit
	}

	serviceArgs := args
	if !native {
		serviceCommand, rest := resolveCommand(f, positional)
		switch serviceCommand {
		case "run", "exec", "e", "review", "fork":
			serviceArgs, _ = sessionCommandArgs(serviceCommand, rest, passthrough)
		case "resume":
			serviceArgs = resumeArgs(rest, passthrough)
		case "profile":
			serviceArgs = nil
			if len(rest) > 0 {
				serviceArgs = append([]string{"--profile", rest[0]}, append(rest[1:], passthrough...)...)
			}
		default:
			if wrapperOwnedSubcommands[serviceCommand] {
				serviceArgs = nil
			} else {
				serviceArgs = append(append([]string{}, positional...), passthrough...)
			}
		}
	}
	if native && nativeSubcommand(serviceArgs) == "update" {
		fmt.Fprintln(stderr, "codex: installation is fleet-managed; use cdx update to install the pinned version")
		return 2
	}
	if err := nativeargs.ValidateAuth("codex", serviceArgs); err != nil {
		fmt.Fprintln(stderr, "codex:", err)
		return 2
	}
	if service := nativeargs.UnsupportedService("codex", serviceArgs); service != "" {
		if service == "queue" || service == "archive" || service == "unarchive" || service == "delete" {
			fmt.Fprintf(stderr, "cdx: %s uses a native shared daemon and requires a separate managed auth/session lifecycle adapter; it is not supported; native --help remains available\n", service)
			return 2
		}
		if service == "--cloud" {
			fmt.Fprintln(stderr, "cdx: --cloud (Codex Cloud chats) is not supported under cdx: a Cloud session runs outside the managed auth/session lifecycle and refuses the wrapper's configuration overrides. Use the Codex app or an unmanaged codex; native --help remains available")
			return 2
		}
		if service == "migrate-nfs-db" {
			fmt.Fprintln(stderr, "cdx: migrate-nfs-db replaces SQLite databases and requires all clients on every host to remain stopped through cutover; coordinated maintenance is not integrated. Native --help remains available")
			return 2
		}
		fmt.Fprintf(stderr, "cdx: %s requires a separate managed auth/session lifecycle and is not supported; native --help remains available\n", service)
		return 2
	}

	if f.executeInvalid {
		ui.Say(stderr, "cdx", ui.ToneFail, "usage", "--execute requires a non-empty prompt argument")
		return 2
	}

	if f.versionFlag {
		terminalui.PrintVersion(stdout, terminalui.BuildInfo{Name: "cdx", Version: Version, Commit: Commit, BuildDate: BuildDate, SigningKey: signing.HasKey()})
		return 0
	}

	// Resolve the operator's intent before touching the signed configuration.
	// Status and doctor have dedicated blocked-state renderers when the config
	// is unavailable; every other command fails concisely without starting any
	// lifecycle work.
	sub, subArgs := resolveCommand(f, positional)
	if sub == "auth-sync" {
		active, probeErr := codex.HasActiveAuthChild()
		if probeErr != nil {
			ui.Say(stderr, "cdx", ui.ToneFail, "auth-sync", "active session probe: "+fmt.Sprint(probeErr))
			return 1
		}
		if !active {
			return 0
		}
	}

	if f.configPath == "" {
		f.configPath = config.DefaultPath()
	}
	pubkey, _ := signing.PublicKey()
	// An expired config is recoverable without an operator: LoadOrRecover
	// refetches with the expired config's own (still signature-verified)
	// credentials before giving up.
	cfg, refreshed, err := fleetconfig.LoadOrRecover(ctx, f.configPath, pubkey, config.EngineCodex)
	if err != nil {
		return configLoadFailure(sub, "cdx", f.configPath, Version, err, stdout, stderr, f.minimal)
	}
	// Every command, including status and auth workers, must use the verified
	// selected config before constructing clients outside the native lifecycle.
	ctx = communicator.WithSyncConfig(ctx, cfg)
	if refreshed {
		ui.Say(stderr, "cdx", ui.ToneOK, "config", "signed config had expired; refreshed it from the orchestrator")
	}

	// Honour silent flag baked into config too.
	if cfg.EngineOptions.Silent {
		f.silent = true
	}

	logger := log.Setup(f.silent, f.debug)
	if sub == "auth-reconcile" {
		return authreconcile.Command(ctx, cfg, append(subArgs, passthrough...), stdout, stderr)
	}
	if sub == "auth-sync" {
		return cmdAuthSync(ctx, cfg, stdout, stderr)
	}
	if sub == "auth-upload-auto" {
		return cmdAuthUploadAuto(ctx, cfg, stdout, stderr)
	}
	_, sessionCommand := sessionCommandArgs(sub, nil, nil)
	profileLaunch := sub == "profile" || (isProfileShorthand(sub) && codex.HasProfile(sub))
	utility := sub == "run" && !conversationArgs(append(append([]string{}, subArgs...), passthrough...))
	if handoffSession == nil && ((sessionCommand && !utility) || sub == "exec" || sub == "resume" || sub == "execute" || profileLaunch) {
		var retry func()
		ctx, retry = launchupdate.Prepare(ctx, cfg, codex.GuardFQDN, stderr)
		defer retry()
	}
	if sessionCommand || sub == "exec" || sub == "resume" || sub == "execute" || profileLaunch {
		if exit := ensureCLIForLaunch(ctx, cfg, f, logger, stderr); exit != 0 {
			return exit
		}
		modelArgs := serviceArgs
		if sub == "execute" {
			modelArgs = append(append([]string{}, subArgs...), passthrough...)
		}
		if !native && isProfileShorthand(sub) && codex.HasProfile(sub) {
			modelArgs = append([]string{"--profile", sub}, append(subArgs, passthrough...)...)
		}
		if err := codex.CheckModelSupport(ctx, cfg, modelArgs); err != nil {
			ui.Say(stderr, "cdx", ui.ToneFail, "model", err.Error())
			return 2
		}
	}
	if exe, exeErr := os.Executable(); exeErr == nil {
		layoutCtx, layoutCancel := context.WithTimeout(ctx, 150*time.Millisecond)
		defer layoutCancel()
		// Startup proves only the selected persona. The signed host engine list
		// may be stale while an admin enable/disable is propagating; authoritative
		// auth/peer reconciliation owns the other alias.
		if _, layoutErr := layout.EnsureAliases(layoutCtx, exe, []string{config.EngineCodex}); layoutErr != nil {
			logger.Debug("cxx layout reconcile skipped", "engine", config.EngineCodex, "err", layoutErr)
		}
		// A legacy transition install keeps the artifact off PATH, where the
		// managed `cxx-agent` MCP command cannot resolve it.
		if link, pathErr := layout.EnsurePathVisible(layoutCtx, exe); pathErr != nil {
			logger.Debug("cxx PATH publish skipped", "err", pathErr)
		} else if link != "" {
			logger.Info("cxx published on PATH", "link", link)
		}
	}

	// Config-backed invocations participate in the same Codex-home keyed
	// session set, including doctor/cron/lane and reserved passthroughs.
	// Nested lifecycle/exec/auth calls may take additional shared leases; the
	// durable purge request makes the outermost process the final arbiter.
	// Explicit update only uploads existing pending auth. Its replacement sync
	// owns the next auth session; maintenance failure must not add a purge request.
	maintenanceCron := sub == "cron" && (len(subArgs) == 0 || subArgs[0] == "run")
	if sub != "uninstall" && sub != "logout" && sub != "update" && !maintenanceCron {
		outerSession, leaseErr := codex.StartAuthSession(!cfg.Host.Secure)
		if leaseErr != nil {
			ui.Say(stderr, "cdx", ui.ToneFail, "auth", "acquire auth session lease: "+fmt.Sprint(leaseErr))
			return 1
		}
		defer func() {
			removed, _, finishErr := codex.FinishAuthSession(outerSession)
			if finishErr != nil {
				ui.Say(stderr, "cdx", ui.ToneFail, "auth", "auth session cleanup: "+fmt.Sprint(finishErr))
				exitCode = 1
			} else if removed {
				ui.Say(stderr, "cdx", ui.ToneDim, "auth", "insecure-host credentials purged")
			}
		}()
		// A native utility under `run` (`codex mcp add …`) launches no session, so
		// it must not start the detached cron sync into its CODEX_HOME either.
		if (sessionCommand && !utility) || sub == "exec" || sub == "resume" || sub == "execute" || sub == "profile" {
			if err := maintenance.Request(config.EngineCodex, f.configPath); err != nil {
				logger.Debug("background maintenance request deferred", "err", err)
			}
		}
	}

	// Legacy shorthand: `cdx ls` was `cdx lane spark`. The lane is retired, so the
	// token stays recognised and says so instead of falling through to codex.
	if sub == "ls" {
		ui.Say(stderr, "cdx", ui.ToneWarn, "lane", sparkLaneRetired)
		return 2
	}

	// Legacy shorthand: `cdx <profile-name>` dispatches to
	// `codex --profile <name>` when the Codex home defines that profile (a
	// `<name>.config.toml`, or a legacy `[profiles.<name>]` section of
	// config.toml) and the token is not one of our internal
	// subcommands. Mirrors fe70ac3:bin/cdx.d/05-main-46-entry.sh.
	if !native && isProfileShorthand(sub) && codex.HasProfile(sub) {
		if err := maintenance.Request(config.EngineCodex, f.configPath); err != nil {
			logger.Debug("background maintenance request deferred", "err", err)
		}
		profileArgs := append([]string{sub}, append(subArgs, passthrough...)...)
		return cmdProfile(ctx, cfg, profileArgs, stderr)
	}

	switch sub {
	case "run", "exec", "e", "review", "fork":
		if launchArgs, ok := sessionCommandArgs(sub, subArgs, passthrough); ok {
			exit, err := cmdSession(ctx, cfg, f, logger, launchArgs)
			printLifecycleError(stderr, "cdx "+sub, err)
			return exit
		}
		// Raw non-conversation commands do not acquire a launch identity.
		exit, err := codex.Run(ctx, cfg, append(subArgs, passthrough...))
		if err != nil {
			ui.Say(stderr, "cdx", ui.ToneFail, "exec", err.Error())
		}
		return exit
	case "resume":
		// Interactive like `run`, never Headless like `execute` — resume opens
		// a TTY session picker and a headless run would fail it closed.
		exit, err := lifecycle.Run(ctx, lifecycle.Options{
			QuotaChoiceReset:    f.quotaChoiceReset,
			Config:              cfg,
			ExtraArgs:           resumeArgs(subArgs, passthrough),
			Resumed:             true,
			SkipBoot:            f.skipBoot || f.silent,
			Minimal:             f.minimal,
			AllowConcurrentSync: f.allowConc,
			Logger:              logger,
			WrapperVersion:      Version,
		})
		printLifecycleError(stderr, "cdx resume", err)
		return exit
	case "execute":
		// Headless one-shot via upstream codex exec.
		//
		// The sandbox is deliberately NOT forced here: it comes from the
		// fleet-baked config.toml, which the orchestrator owns centrally
		// (`sandbox_mode`). Pinning `--sandbox read-only -a untrusted` locally
		// used to override that. The only approval override is the one
		// `codex exec` itself applied through 0.173 (`approval_policy =
		// "never"` unless the reviewer is `auto_review`); 0.174 stopped
		// applying it, so the lifecycle adds it for this one-shot
		// (ExecuteOneShot, executeApprovalOverride). An MCP tool without
		// read-only or non-destructive annotations still needs an approval a
		// headless run cannot give, under either policy.
		argv := []string{"exec", "--skip-git-repo-check", f.executePrompt}
		argv = append(argv, append(subArgs, passthrough...)...)
		opts := executeLifecycleOptions(f)
		opts.Config = cfg
		opts.ExtraArgs = argv
		opts.Logger = logger
		opts.WrapperVersion = Version
		exit, err := lifecycle.Run(ctx, opts)
		printLifecycleError(stderr, "cdx execute", err)
		return exit
	case "sync":
		return cmdSync(ctx, cfg, f, logger, stderr)
	case "status":
		return cmdStatus(ctx, cfg, Version, stdout, stderr, f.minimal)
	case "doctor":
		if err := codex.Doctor(ctx, cfg, stdout, Version, f.minimal); err != nil {
			return 1
		}
		return 0
	case "auth-upload":
		return cmdAuthUpload(ctx, cfg, stdout, stderr)
	case "lane":
		return cmdLane(ctx, cfg, subArgs, stdout, stderr)
	case "accounts":
		return cmdAccounts(ctx, cfg, append(subArgs, passthrough...), stdout, stderr)
	case "profile":
		return cmdProfile(ctx, cfg, append(subArgs, passthrough...), stderr)
	case "update":
		theme := ""
		if cfg.EngineOptions.AdminThemeHint != nil {
			theme = *cfg.EngineOptions.AdminThemeHint
		}
		errCaps := commandCaps(ui.DetectCapsFor(stderr, theme), f.minimal)
		if err := protectUpdateAuth(ctx, cfg, logger); err != nil {
			fmt.Fprintln(stderr, ui.UpdateFailure(errCaps, "cdx", "wrapper", Version, err))
			return 1
		}
		artifact, err := resolveWrapperUpdateArtifact(ctx, cfg, Version)
		if err != nil {
			fmt.Fprintln(stderr, ui.UpdateFailure(errCaps, "cdx", "wrapper", Version, err))
			return 1
		}
		if cmp, _ := compareSemver(artifact.Version, Version); cmp == 0 {
			if artifact.liveTarget {
				ui.Say(stderr, "cdx", ui.ToneOK, "wrapper", Version+" up to date")
			} else {
				ui.Say(stderr, "cdx", ui.ToneWarn, "wrapper", Version+" installed (signed configuration, live target unconfirmed)")
			}
			return cmdSync(ctx, cfg, f, logger, stderr)
		}
		fmt.Fprintln(stderr, ui.UpdateProgress(errCaps, "cdx", "wrapper", Version, artifact.Version))
		exe, err := update.SelfUpdateFrom(ctx, cfg, artifact.URL, artifact.SHA256, artifact.Version, logger)
		if err != nil {
			fmt.Fprintln(stderr, ui.UpdateFailure(errCaps, "cdx", "wrapper", artifact.Version, err))
			return 1
		}
		if err := protectUpdateAuth(ctx, cfg, logger); err != nil {
			fmt.Fprintln(stderr, ui.UpdateFailure(errCaps, "cdx", "wrapper", artifact.Version, err))
			ui.Say(stderr, "cdx", ui.ToneWarn, "update", "the new wrapper is installed; credentials retained, run `cdx sync` after connectivity recovers")
			return 1
		}
		// A new binary alone leaves the host stale: AGENTS.md, config.toml and
		// the skills fingerprint only ever converge inside a lifecycle. Re-exec
		// into the freshly installed wrapper and sync there, so managed content
		// is written by the new code rather than the one being replaced.
		// syscall.Exec never returns on success, so announce the restart first.
		outCaps := commandCaps(ui.DetectCapsFor(stdout, theme), f.minimal)
		fmt.Fprintln(stdout, ui.UpdateComplete(outCaps, "cdx", "wrapper", artifact.Version, true))
		if err := update.ReExecAfterUpdateAs(exe, postUpdateSyncEngine(), postUpdateSyncArgv(f)); err != nil {
			fmt.Fprintln(stderr, ui.UpdateFailure(errCaps, "cdx", "wrapper", artifact.Version, err))
			ui.Say(stderr, "cdx", ui.ToneWarn, "update", "the new wrapper is installed but managed content was not synced; run `cdx sync`")
			return 1
		}
		return 0
	case "uninstall":
		if err := uninstall.Run(ctx, cfg, stdout, stderr); err != nil {
			ui.Say(stderr, "cdx", ui.ToneFail, "uninstall", fmt.Sprint(err))
			return 1
		}
		return 0
	case "cron":
		return cmdCron(ctx, cfg, subArgs, stdout, stderr, f.minimal)
	default:
		// Reserved upstream subcommands (login, logout, mcp, review, …)
		// passthrough to the real codex binary with the token preserved. The
		// wrapper-owned subcommands above win first — `resume` is reserved but
		// never lands here, since its own case claims it; isHelpPassthrough has
		// already caught `--help` variants.
		if reservedCodexSubcommands[sub] {
			if sub == "logout" {
				before, snapshotErr := codex.CurrentAuthGeneration()
				if snapshotErr != nil {
					ui.Say(stderr, "cdx", ui.ToneFail, "logout", "could not snapshot local auth state: "+fmt.Sprint(snapshotErr))
					return 1
				}
				execArgs := append([]string{sub}, append(subArgs, passthrough...)...)
				if native {
					execArgs = append([]string(nil), args...)
				}
				exit, marked, deferred, logoutErr := codex.RunExplicitLogout(ctx, cfg, execArgs, before)
				if logoutErr != nil {
					ui.Say(stderr, "cdx", ui.ToneFail, "logout", logoutErr.Error())
					if exit == 0 {
						return 1
					}
					return exit
				}
				if marked {
					if deferred {
						ui.Say(stdout, "cdx", ui.ToneWarn, "logout", "local logout recorded; native removal deferred until active Codex exits")
					} else {
						ui.Say(stdout, "cdx", ui.ToneOK, "logout", "local logout recorded")
					}
				}
				return exit
			}
			var authMutationLease *codex.AuthSession
			if sub == "login" {
				authMutationLease, err = codex.StartAuthSession(!cfg.Host.Secure)
				if err != nil {
					ui.Say(stderr, "cdx", ui.ToneFail, sub, "acquire auth session lease: "+fmt.Sprint(err))
					return 1
				}
			}
			finishAuthMutation := func(code int) int {
				if authMutationLease == nil {
					return code
				}
				removed, _, finishErr := codex.FinishAuthSession(authMutationLease)
				authMutationLease = nil
				if finishErr != nil {
					ui.Say(stderr, "cdx", ui.ToneFail, sub, "auth session cleanup: "+fmt.Sprint(finishErr))
					return 1
				}
				if removed {
					ui.Say(stderr, "cdx", ui.ToneDim, ui.TopicAuth, "insecure-host credentials purged after "+sub)
				}
				return code
			}
			// A successful `cdx login` mints the fleet's most precious
			// credential — snapshot the local auth digest so we can detect the
			// rotation and push it to the orchestrator afterwards. Without
			// this the fresh token only ever existed on this disk, and the
			// next sync clobbered it with the stale fleet canonical.
			beforeDigest := ""
			loginStatus := sub == "login" && loginStatusInvocation(subArgs, passthrough)
			if sub == "login" {
				beforeDigest, err = directLoginDigestSnapshot()
				if err != nil {
					ui.Say(stderr, "cdx", ui.ToneFail, "login", fmt.Sprint(err))
					return finishAuthMutation(1)
				}
			}
			execArgs := append([]string{sub}, append(subArgs, passthrough...)...)
			if native {
				execArgs = append([]string(nil), args...)
			}
			exit, err := codex.Run(ctx, cfg, execArgs)
			if err != nil {
				ui.Say(stderr, "cdx", ui.ToneFail, sub, err.Error())
			}
			if sub == "login" {
				afterDigest, digestErr := directLoginDigestSnapshot()
				if digestErr != nil {
					ui.Say(stderr, "cdx", ui.ToneFail, "login", fmt.Sprint(digestErr))
					return finishAuthMutation(1)
				}
				intent := codex.LogoutIntentGeneration{}
				if exit == 0 && !loginStatus {
					intent, digestErr = codex.CurrentLogoutIntentGeneration()
					if digestErr != nil {
						ui.Say(stderr, "cdx", ui.ToneFail, "login", "could not inspect logout intent: "+fmt.Sprint(digestErr))
						return finishAuthMutation(1)
					}
				}
				if !loginStatus && loginNeedsAuthUpload(exit, beforeDigest, afterDigest, intent.Exists) {
					if code := cmdAuthUpload(ctx, cfg, stdout, stderr); code != 0 {
						ui.Say(stderr, "cdx", ui.ToneFail, "login", "WARNING; the new credentials were NOT synced to the orchestrator. The fleet still holds the previous token. Retry with `cdx auth-upload`.")
						return finishAuthMutation(loginCompletionExit(exit, code))
					}
				}
			}
			return finishAuthMutation(exit)
		}
		ui.Say(stderr, "cdx", ui.ToneFail, "usage", "unknown subcommand: "+fmt.Sprint(sub))
		fmt.Fprintln(stderr, "subcommands: run | resume [<session>] | emergency | sync | status | doctor | auth-upload | accounts [list|add|use] | lane <normal|clear> | profile <name> | exec -- <cmd...>")
		fmt.Fprintln(stderr, "flags: --wrapper-help | --version | --status | --doctor | --update | --uninstall | --resume[=<session>] | --execute <prompt> | --cron [install|remove|run] | --silent | --debug | --minimal | --skip-boot | -4 | --allow-concurrent-sync")
		return 2
	}
}

func prepareHelpChildLeases() (*codex.AuthSession, *ipc.Lock, error) {
	session, err := codex.AcquireAuthSession()
	if err != nil {
		return nil, nil, err
	}
	child, err := codex.AcquireActiveChild()
	if err != nil {
		_, _, _ = codex.FinishAuthSession(session)
		return nil, nil, err
	}
	return session, child, nil
}

func runHelpChild(ctx context.Context, cli string, args []string, stdout, stderr io.Writer) (exitCode int, removed bool, err error) {
	guard, err := sessionguard.Launch("codex")
	if err != nil {
		return 1, false, err
	}
	defer guard.Release()
	session, child, err := prepareHelpChildLeases()
	if err != nil {
		return 1, false, fmt.Errorf("acquire auth safety leases: %w", err)
	}
	finish := func() (bool, error) {
		releaseErr := child.Release()
		removed, _, finishErr := codex.FinishAuthSession(session)
		return removed, errors.Join(releaseErr, finishErr)
	}

	cmd := exec.CommandContext(ctx, cli, args...)
	cmd.Stdin = os.Stdin
	supervisor := nativeprocess.Prepare(ctx, cmd, nativeprocess.Headless(cmd.Stdin))
	defer supervisor.Close()
	cmd.Stdout = stdout
	cmd.Stderr = stderr
	closeExtras, inheritErr := codex.AttachAuthLeaseFiles(cmd, session, child, guard)
	if inheritErr != nil {
		removed, cleanupErr := finish()
		return 1, removed, errors.Join(fmt.Errorf("inherit auth safety leases: %w", inheritErr), cleanupErr)
	}
	if startErr := cmd.Start(); startErr != nil {
		bridgeErr := closeExtras()
		removed, cleanupErr := finish()
		return 127, removed, errors.Join(fmt.Errorf("start failed: %w", startErr), bridgeErr, cleanupErr)
	}
	bridgeErr := closeExtras()
	waitErr := cmd.Wait()
	supervisor.Close()
	removed, cleanupErr := finish()

	exitCode, err = supervisor.Result(waitErr)
	if err != nil {
		err = fmt.Errorf("wait for native help: %w", err)
	}
	if bridgeErr != nil || cleanupErr != nil {
		err = errors.Join(err, fmt.Errorf("release auth safety leases: %w", errors.Join(bridgeErr, cleanupErr)))
		if exitCode == 0 {
			exitCode = 1
		}
	}
	return exitCode, removed, err
}

func executeLifecycleOptions(f flags) lifecycle.Options {
	return lifecycle.Options{
		SkipBoot:            true,
		Headless:            true,
		ExecuteOneShot:      true,
		Minimal:             f.minimal,
		AllowConcurrentSync: f.allowConc,
	}
}

// cmdSync writes fleet-managed content without launching Codex: the same
// bootstrap, skills probe, and peer reconciliation an interactive run performs,
// stopped before the quota gate and the launch. Always headless — a maintenance
// command must fail closed with a reason rather than open a `codex login`
// wizard.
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
	printLifecycleError(stderr, "cdx sync", err)
	if engineExit := ensureEngineForSync(ctx, cfg, f.minimal, logger, stderr); engineExit != 0 && exit == 0 {
		exit = engineExit
	}
	return exit
}

// ensureCLIForLaunch installs the orchestrator's pinned Codex CLI in the
// foreground when a launch finds none (a fresh host whose first cron tick has
// not run yet), then looks again. Interactive or not, the answer comes from
// the same probe the cron tick uses, so a server that disables automatic
// installs is honoured. Only when no CLI can be found afterwards does the
// launch fail with exit 127.
func ensureCLIForLaunch(ctx context.Context, cfg *config.Config, f flags, logger *slog.Logger, stderr io.Writer) int {
	if _, err := codex.FindCLI(); err == nil {
		return 0
	}
	var progress *ui.Progress
	if !f.skipBoot && !f.silent && !f.minimal && !f.debug {
		theme := ""
		if cfg.EngineOptions.AdminThemeHint != nil {
			theme = *cfg.EngineOptions.AdminThemeHint
		}
		progress = ui.StartProgress(stderr, ui.DetectCapsFor(stderr, theme), "cdx", ui.TopicUpdate, "Codex CLI not found; installing the fleet version")
	}
	defer progress.Clear()
	installCtx, cancel := context.WithTimeout(ctx, 5*time.Minute)
	res, installErr := enginecron.EnsureEngineCurrent(installCtx, cfg, logger)
	cancel()
	_, findErr := codex.FindCLI()
	if findErr != nil {
		// The install probe is a host route: a switched-off engine answers it
		// with the same engine_disabled refusal a launch would get.
		if scope, disabled := orchestrator.EngineDisabledScope(installErr); disabled {
			progress.Clear()
			ui.Say(stderr, "cdx", ui.ToneFail, "launch", config.EngineDisabledMessage(config.EngineCodex, scope))
			return 1
		}
	}
	if findErr == nil {
		progress.Done("Codex CLI " + res.CodexVersion + " installed")
		return 0
	}
	progress.Clear()
	var details []string
	switch {
	case installErr != nil:
		terminalui.Failure(stderr, "cdx", "update", operatorerror.InStep("Automatic Codex installation", installErr))
	case res.CodexAction == "disable":
		details = append(details, "automatic CLI installs are disabled by the orchestrator")
	}
	ui.Say(stderr, "cdx", ui.ToneFail, ui.TopicUpdate, findErr.Error(), details...)
	return 127
}

// ensureEngineForSync brings the Codex CLI itself up to date as part of
// `cdx sync`. It exists so `cdx update` — which self-updates the wrapper,
// then re-execs into `cxx sync` to converge managed content — also converges
// the engine: without this the interactive update path only ever replaced
// the wrapper binary, and the Codex CLI itself stayed on its old version
// until the next cron tick. Best-effort: a failure here is reported but
// never blocks `cdx sync` from having done its own job.
func ensureEngineForSync(ctx context.Context, cfg *config.Config, minimal bool, logger *slog.Logger, stderr io.Writer) int {
	res, err := enginecron.EnsureEngineCurrent(ctx, cfg, logger)
	if err != nil {
		// The sync above already printed the engine_disabled refusal; a raw
		// 403 from the same decision would only repeat it less clearly.
		if _, disabled := orchestrator.EngineDisabledScope(err); disabled {
			return 1
		}
		terminalui.PrintFailure(stderr, commandCaps(ui.DetectCapsFor(stderr, ""), minimal), "cdx", "sync", operatorerror.InStep("Codex engine update", err))
		return 1
	}
	if res.CodexAction == "updated" {
		arrow := "→"
		if minimal {
			arrow = "->"
		}
		ui.Sayf(stderr, "cdx", ui.ToneOK, ui.TopicSync, "Codex updated %s %s %s", res.CodexBefore, arrow, res.CodexVersion)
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
			CodexVersion:   "unknown",
			CodexTone:      ui.ToneWarn,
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
}

func resolveWrapperUpdateArtifact(ctx context.Context, cfg *config.Config, current string) (wrapperUpdateArtifact, error) {
	if cfg == nil {
		return wrapperUpdateArtifact{}, fmt.Errorf("wrapper config unavailable")
	}
	client, err := orchestrator.New(orchestrator.Options{
		BaseURL:       cfg.Orchestrator.BaseURL,
		APIKey:        cfg.Orchestrator.APIKey,
		AllowInsecure: cfg.Orchestrator.AllowInsecure,
		CABundlePath:  configuredCABundle(cfg),
	})
	if err == nil {
		if resp, rerr := client.AuthRetrieve(ctx, ""); rerr == nil && resp != nil {
			if err := updateCommandAuthSessionSecurity(resp); err != nil {
				return wrapperUpdateArtifact{}, fmt.Errorf("update auth session security state: %w", err)
			}
			if artifact, ok := artifactFromVersionSummary(resp.Versions); ok {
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
		Version: cfg.Wrapper.Version,
		URL:     cfg.Wrapper.BinaryURL,
		SHA256:  cfg.Wrapper.BinarySHA256,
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
	cmp, ok := compareSemver(artifact.Version, current)
	if !ok {
		return wrapperUpdateArtifact{}, fmt.Errorf("refusing wrapper update: cannot verify %s is not a downgrade from %s", artifact.Version, current)
	}
	if cmp < 0 {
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
// Help passthrough is detected first so reserved Codex subcommands like
// `cdx exec --help` route straight to the upstream binary without the wrapper
// rejecting any unknown flags.
func parseFlags(args []string) (flags, []string, []string) {
	var f flags
	wrapperHelp := wrapperHelpRequested(args)
	if !wrapperHelp && isHelpPassthrough(args) {
		f.helpPassthrough = true
		return f, nil, nil
	}
	var positional []string
	var passthrough []string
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
			// Safety net: isHelpPassthrough should already have caught any
			// bare --help/-h above, but if some combination slips through,
			// don't let it fall into `positional` and get misdispatched as
			// an unknown subcommand.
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
			_ = os.Setenv("CODEX_DEBUG", "1")
		case a == "--minimal" || a == "--minimal-output":
			f.minimal = true
		case a == "--quota-choice-reset":
			f.quotaChoiceReset = true
		case a == "--skip-boot" || a == "--no-banner":
			f.skipBoot = true
		case a == "-4" || a == "--ipv4":
			f.forceIPv4 = true
			_ = os.Setenv("CODEX_FORCE_IPV4", "1")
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
		// --resume is a wrapper-level alias for the upstream `codex resume`
		// subcommand; upstream has no --resume flag and rejects it outright, so
		// the token must never reach passthrough. See resumeArgs.
		case a == "--resume":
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
		case "--resume", "--cron":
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
	if !f.resumeFlag && f.executePrompt == "" && !f.executeInvalid && len(positional) > 0 && wrapperOwnedSubcommands[positional[0]] {
		add(true, positional[0], positional[0])
	}
	return actions
}

// cmdStatus runs auth-retrieve + renders the boot screen.
func cmdStatus(ctx context.Context, cfg *config.Config, wrapperVersion string, stdout, stderr io.Writer, minimal bool) (exitCode int) {
	authSessionLease, leaseErr := codex.StartAuthSession(!cfg.Host.Secure)
	if leaseErr != nil {
		ui.Say(stderr, "cdx", ui.ToneFail, "status", "acquire auth session lease: "+fmt.Sprint(leaseErr))
		return 1
	}
	defer func() {
		removed, _, err := codex.FinishAuthSession(authSessionLease)
		if err != nil {
			ui.Say(stderr, "cdx", ui.ToneFail, "status", "auth session cleanup: "+fmt.Sprint(err))
			exitCode = 1
		} else if removed {
			ui.Say(stderr, "cdx", ui.ToneDim, "status", "insecure-host credentials purged")
		}
	}()
	client, err := orchestrator.New(orchestrator.Options{
		BaseURL:       cfg.Orchestrator.BaseURL,
		APIKey:        cfg.Orchestrator.APIKey,
		AllowInsecure: cfg.Orchestrator.AllowInsecure,
		CABundlePath:  configuredCABundle(cfg),
	})
	if err != nil {
		terminalui.Failure(stderr, "cdx", "status", err)
		return 1
	}
	logoutHold, err := codex.LogoutIntentActive()
	if err != nil {
		ui.Say(stderr, "cdx", ui.ToneFail, "status", "inspect logout intent: "+fmt.Sprint(err))
		return 1
	}
	expected, err := codex.CurrentAuthGeneration()
	if err != nil {
		ui.Say(stderr, "cdx", ui.ToneFail, "status", "snapshot local auth: "+fmt.Sprint(err))
		return 1
	}
	if !logoutHold && expected.Exists {
		_, stabilized, stabilizeErr := codex.ReadAuthForUpload()
		if errors.Is(stabilizeErr, os.ErrNotExist) {
			expected, stabilizeErr = codex.CurrentAuthGeneration()
		}
		if stabilizeErr != nil {
			ui.Say(stderr, "cdx", ui.ToneFail, "status", "stabilize local auth: "+fmt.Sprint(stabilizeErr))
			return 1
		}
		expected = stabilized
	}
	digest := expected.Digest
	resp, authErr := client.AuthRetrieve(ctx, digest)
	if securityErr := updateCommandAuthSessionSecurity(resp); securityErr != nil {
		authErr = errors.Join(authErr, fmt.Errorf("update auth session security state: %w", securityErr))
	}
	authSynced := false
	if authErr == nil && !logoutHold && resp != nil && len(resp.Auth) > 0 && !strings.EqualFold(strings.TrimSpace(resp.VerificationState), "failed") {
		switch strings.ToLower(strings.TrimSpace(resp.Status)) {
		case "outdated", "updated", "missing":
			authPath, _ := codex.AuthPath()
			definitiveFallback := resp.CandidateRejectedDefinitive && strings.EqualFold(strings.TrimSpace(resp.VerificationState), "verified")
			if !statusCanonicalAuthMayReplace(authPath, resp.Auth) && !definitiveFallback {
				break
			}
			result, err := codex.ConvergeAuthIfCurrent(resp.Auth, expected)
			if err != nil {
				authErr = fmt.Errorf("apply canonical auth: %w", err)
			} else if result.Written {
				authSynced = true
			} else if _, outcomeErr := classifyBlockedAuthWrite(authPath, expected, result); outcomeErr != nil {
				authErr = outcomeErr
			}
		}
	}
	if !logoutHold {
		finalLogout, finalErr := codex.LogoutIntentActive()
		if finalErr != nil {
			authErr = errors.Join(authErr, fmt.Errorf("inspect logout intent after status request: %w", finalErr))
		} else {
			logoutHold = finalLogout
		}
	}
	if logoutHold {
		if resp == nil {
			resp = &orchestrator.AuthRetrieveResponse{}
		}
		resp.Status = "missing"
		resp.Auth = nil
		resp.VerificationState = ""
		resp.Message = "Explicitly logged out locally; run `cdx login` to authenticate again."
		authSynced = false
	}
	var pool *poolview.State
	if resp != nil && !resp.QuotaUnlimited {
		// AuthRetrieve bound client.Pool to this scope's binding file.
		pool = poolview.ForStatus(ctx, client, client.Pool, "codex", resp.QuotaPool, resp.AccountID)
	}
	state := summary.Build(ctx, summary.Inputs{
		Config:         cfg,
		WrapperVersion: wrapperVersion,
		Auth:           resp,
		AuthErr:        authErr,
		AuthSynced:     authSynced,
		StatusOnly:     true,
		Pool:           pool,
	})
	if logoutHold {
		state.ResultLabel = "Explicitly logged out locally; run `cdx login` to authenticate again."
		state.ResultTone = ui.ToneFail
	}
	if minimal {
		ui.PrintMinimalScreen(stdout, state)
	} else {
		ui.PrintBootScreen(stdout, state)
		if line := libcselect.Description("codex"); line != "" {
			fmt.Fprintln(stdout, line)
		}
	}
	if state.ResultTone == ui.ToneFail {
		return 1
	}
	return 0
}

func updateCommandAuthSessionSecurity(resp *orchestrator.AuthRetrieveResponse) error {
	if resp == nil {
		return nil
	}
	var secure *bool
	if resp.Host != nil {
		value := resp.Host.Secure
		secure = &value
	}
	return codex.UpdateActiveAuthSessionSecurity(resp.Status, secure)
}

// classifyBlockedAuthWrite distinguishes a genuine CAS winner from the same
// expected generation being unwritable solely because a native child still
// owns it. Only the former may be preserved as a newer local login.
func classifyBlockedAuthWrite(authPath string, expected codex.AuthGeneration, result codex.AuthConvergenceResult) (keptNewer bool, err error) {
	if result.AlreadyCurrent {
		return false, nil
	}
	if result.KeptNewerGeneration {
		return true, nil
	}
	if result.Current != expected {
		if !codex.IsValidLocalAuth(authPath) {
			return false, errors.New("canonical auth was required but a changed unusable local generation prevented materialization")
		}
		return false, errors.New("canonical auth was required but a changed local generation could not be converged")
	}
	if result.BlockedByActiveChild {
		return false, errors.New("canonical auth was required but the unchanged local generation is still owned by a native Codex child")
	}
	return false, errors.New("canonical auth was required but could not be materialized")
}

// statusCanonicalAuthMayReplace prevents a read-only-looking status check from
// destroying a newer local login when the fleet has not adopted it yet. An
// absent/unreadable local file may be repaired; an existing local file wins
// over a canonical payload with no usable freshness stamp.
func statusCanonicalAuthMayReplace(localPath string, canonical []byte) bool {
	if !codex.IsValidLocalAuth(localPath) {
		return true
	}
	localTime, err := codex.LastRefreshOfFile(localPath)
	if err != nil {
		return true
	}
	canonicalTime, err := codex.LastRefreshFromRaw(canonical)
	if err != nil {
		return false
	}
	return !localTime.After(canonicalTime)
}

// sparkLaneRetired is the one-line answer to `cdx lane spark` / `cdx ls`.
const sparkLaneRetired = "the spark lane was retired upstream (2026-09-29); use `cdx lane normal` or `cdx lane clear`"

func cmdLane(ctx context.Context, cfg *config.Config, args []string, stdout, stderr io.Writer) int {
	client, err := orchestrator.New(orchestrator.Options{
		BaseURL:       cfg.Orchestrator.BaseURL,
		APIKey:        cfg.Orchestrator.APIKey,
		AllowInsecure: cfg.Orchestrator.AllowInsecure,
		CABundlePath:  configuredCABundle(cfg),
	})
	if err != nil {
		ui.Say(stderr, "cdx", ui.ToneFail, "lane", fmt.Sprint(err))
		return 1
	}

	clear := false
	target := ""
	for _, a := range args {
		switch a {
		case "--persist":
			// Kept as a compatibility no-op: explicit lane selections are
			// server-side preferences and therefore always persist.
		case "clear":
			clear = true
		case "spark":
			ui.Say(stderr, "cdx", ui.ToneWarn, "lane", sparkLaneRetired)
			return 2
		case "normal":
			target = a
		default:
			ui.Say(stderr, "cdx", ui.ToneFail, "lane", "unrecognized argument: "+fmt.Sprint(a))
			fmt.Fprintln(stderr, "usage: cdx lane [normal|clear] [--persist]")
			return 2
		}
	}
	if clear && target != "" {
		ui.Say(stderr, "cdx", ui.ToneFail, ui.TopicLane, "clear cannot be combined with "+target)
		return 2
	}

	if clear {
		if err := client.ClearLane(ctx); err != nil {
			ui.Say(stderr, "cdx", ui.ToneFail, "lane", fmt.Sprint(err))
			return 1
		}
		ui.Say(stdout, "cdx", ui.ToneOK, "lane", "cleared (inherited default; effective normal)")
		return 0
	}

	if target == "" {
		lane, err := client.GetLane(ctx)
		if err != nil {
			ui.Say(stderr, "cdx", ui.ToneFail, "lane", fmt.Sprint(err))
			return 1
		}
		ui.Sayf(stdout, "cdx", ui.ToneOK, "lane", "%s (effective)", lane)
		return 0
	}

	if err := client.SetLane(ctx, target); err != nil {
		ui.Say(stderr, "cdx", ui.ToneFail, "lane", fmt.Sprint(err))
		return 1
	}
	ui.Sayf(stdout, "cdx", ui.ToneOK, "lane", "%s (persisted)", target)
	return 0
}

func cmdProfile(ctx context.Context, cfg *config.Config, args []string, stderr io.Writer) int {
	if len(args) == 0 {
		fmt.Fprintln(stderr, "usage: cdx profile <name> [-- codex args...]")
		return 2
	}
	exit, err := codex.Run(ctx, cfg, append([]string{"--profile", args[0]}, args[1:]...))
	if err != nil {
		ui.Say(stderr, "cdx", ui.ToneFail, "profile", fmt.Sprint(err))
	}
	return exit
}

// loginRotatedAuth reports whether a completed `cdx login` actually minted new
// local credentials worth uploading: the upstream CLI exited 0 and the
// auth.json digest changed to a non-empty value. `codex login status` and
// aborted logins leave the digest untouched and must not trigger an upload.
func loginRotatedAuth(exit int, beforeDigest, afterDigest string) bool {
	return exit == 0 && afterDigest != "" && afterDigest != beforeDigest
}

func loginNeedsAuthUpload(exit int, beforeDigest, afterDigest string, logoutIntentExists bool) bool {
	// Every successful real login must prove the resulting credential through
	// the API/runner, even when the bytes happen to match the pre-login file.
	// The caller filters the read-only `login status` form separately.
	_ = beforeDigest
	_ = logoutIntentExists
	return exit == 0 && afterDigest != ""
}

// loginStatusInvocation recognizes the read-only upstream status probe. A
// byte-identical credential plus an old logout marker is intentionally enough
// to upload after a real successful login, but never after `codex login status`.
func loginStatusInvocation(subArgs, passthrough []string) bool {
	args := append(append([]string(nil), subArgs...), passthrough...)
	if command, at := nativeargs.Command("codex", args); command == "login" {
		args = args[at+1:]
	}
	for at := 0; at < len(args); at++ {
		arg := args[at]
		if arg == "--" {
			if at+1 < len(args) {
				return args[at+1] == "status"
			}
			return false
		}
		if strings.HasPrefix(arg, "-") {
			at = nativeargs.ValueEnd("codex", args, at)
			continue
		}
		return arg == "status"
	}

	return false
}

func loginCompletionExit(upstreamExit, uploadExit int) int {
	if uploadExit != 0 {
		return uploadExit
	}
	return upstreamExit
}

func directLoginDigestSnapshot() (string, error) {
	digest, err := codex.LocalDigest()
	if err != nil {
		return "", fmt.Errorf("could not read local auth digest: %w", err)
	}
	return digest, nil
}

func logoutGenerationMayBeMarked(before, after codex.AuthGeneration, authPath string) bool {
	return after == before || !after.Exists || !codex.IsValidLocalAuth(authPath)
}

// cmdAuthUpload pushes a locally-edited auth.json to the orchestrator.
func cmdAuthUpload(ctx context.Context, cfg *config.Config, stdout, stderr io.Writer) (exitCode int) {
	authSessionLease, leaseErr := codex.StartAuthSession(!cfg.Host.Secure)
	if leaseErr != nil {
		ui.Say(stderr, "cdx", ui.ToneFail, "auth-upload", "acquire auth session lease: "+fmt.Sprint(leaseErr))
		return 1
	}
	defer func() {
		removed, _, err := codex.FinishAuthSession(authSessionLease)
		if err != nil {
			ui.Say(stderr, "cdx", ui.ToneFail, "auth-upload", "auth session cleanup: "+fmt.Sprint(err))
			exitCode = 1
		} else if removed {
			ui.Say(stderr, "cdx", ui.ToneDim, "auth-upload", "insecure-host credentials purged")
		}
	}()
	client, err := orchestrator.New(orchestrator.Options{
		BaseURL:       cfg.Orchestrator.BaseURL,
		APIKey:        cfg.Orchestrator.APIKey,
		AllowInsecure: cfg.Orchestrator.AllowInsecure,
		CABundlePath:  configuredCABundle(cfg),
	})
	if err != nil {
		ui.Say(stderr, "cdx", ui.ToneFail, "auth-upload", fmt.Sprint(err))
		return 1
	}
	storeCtx, cancel := context.WithTimeout(ctx, 15*time.Second)
	defer cancel()
	for attempt := 0; attempt < 2; attempt++ {
		upload, err := codex.BeginAuthUploadContext(storeCtx, true)
		if err != nil {
			ui.Say(stderr, "cdx", ui.ToneFail, "auth-upload", fmt.Sprint(err))
			return 1
		}
		expected := upload.Generation()
		resp, err := client.AuthStore(storeCtx, upload.Payload())
		if err != nil {
			_ = upload.Close()
			ui.Say(stderr, "cdx", ui.ToneFail, "auth-upload", fmt.Sprint(err))
			return 1
		}
		if !resp.AuthCandidateAccepted() {
			closeErr := upload.Close()
			if err := updateCommandAuthSessionSecurity(resp); err != nil {
				ui.Say(stderr, "cdx", ui.ToneFail, "auth-upload", "update auth session security state: "+fmt.Sprint(err))
				return 1
			}
			if closeErr != nil {
				ui.Say(stderr, "cdx", ui.ToneFail, "auth-upload", "rejected upload transaction cleanup: "+fmt.Sprint(closeErr))
				return 1
			}
			status := ""
			if resp != nil {
				status = resp.Status
			}
			ui.Sayf(stderr, "cdx", ui.ToneFail, "auth-upload", "server did not accept the uploaded Codex credential generation (status %q)", status)
			return 1
		}
		// Native Codex does not honor the wrapper flock. Confirm that the exact
		// accepted generation is still current; one overlap gets one bounded
		// retry, while a second change fails visibly instead of claiming success.
		acknowledged, ackErr := upload.AcknowledgeObservedLogout()
		closeErr := upload.Close()
		if ackErr != nil {
			ui.Say(stderr, "cdx", ui.ToneFail, "auth-upload", "accepted by server but logout marker cleanup failed: "+fmt.Sprint(ackErr))
			return 1
		}
		if closeErr != nil {
			ui.Say(stderr, "cdx", ui.ToneFail, "auth-upload", "accepted by server but auth transaction cleanup failed: "+fmt.Sprint(closeErr))
			return 1
		}
		if err := updateCommandAuthSessionSecurity(resp); err != nil {
			ui.Say(stderr, "cdx", ui.ToneFail, "auth-upload", "update auth session security state: "+fmt.Sprint(err))
			return 1
		}
		if !acknowledged {
			if attempt == 0 {
				continue
			}
			ui.Say(stderr, "cdx", ui.ToneWarn, "auth-upload", "local credentials changed during both upload attempts; latest generation was not verified")
			return 1
		}
		if resp != nil && len(resp.Auth) > 0 && !strings.EqualFold(strings.TrimSpace(resp.VerificationState), "failed") {
			if result, writeErr := codex.ConvergeAuthIfCurrent(resp.Auth, expected); writeErr != nil {
				ui.Say(stderr, "cdx", ui.ToneFail, "auth-upload", "accepted by server but local writeback failed: "+fmt.Sprint(writeErr))
				return 1
			} else if !result.Written {
				if logoutActive, logoutErr := codex.LogoutIntentActive(); logoutErr == nil && logoutActive {
					ui.Say(stdout, "cdx", ui.ToneWarn, "auth-upload", "accepted; a later local logout was kept")
					return 0
				}
				authPath, _ := codex.AuthPath()
				kept, outcomeErr := classifyBlockedAuthWrite(authPath, expected, result)
				if outcomeErr != nil {
					ui.Say(stderr, "cdx", ui.ToneFail, "auth-upload", "server accepted the upload but canonical credentials could not be materialized locally: "+fmt.Sprint(outcomeErr))
					return 1
				}
				if kept {
					ui.Say(stderr, "cdx", ui.ToneWarn, "auth-upload", "server accepted the upload; a newer local login was kept")
				}
			}
		}
		ui.Say(stdout, "cdx", ui.ToneOK, "auth-upload", "ok")
		return 0
	}
	return 1
}

func cmdCron(ctx context.Context, cfg *config.Config, args []string, stdout, stderr io.Writer, minimal bool) int {
	action := "run"
	if len(args) > 0 {
		action = args[0]
	}
	switch action {
	case "install":
		if err := hostcron.Install(ctx, cfg); err != nil {
			terminalui.Failure(stderr, "cdx", "cron install", err)
			return 1
		}
		ui.Say(stdout, "cdx", ui.ToneOK, "cron", "installed")
		return 0
	case "remove":
		if err := hostcron.Remove(ctx); err != nil {
			terminalui.Failure(stderr, "cdx", "cron remove", err)
			return 1
		}
		ui.Say(stdout, "cdx", ui.ToneOK, "cron", "removed")
		return 0
	case "run":
		if !hostcron.IsEngineOnly() {
			if err := hostcron.Run(ctx, cfg, minimal, stdout, stderr); err != nil {
				terminalui.Failure(stderr, "cdx", "cron", err)
				return 1
			}
			return 0
		}
		// Non-interactive auto-update tick.
		// The coordinator already skips a suspended engine; this keeps any
		// other caller of the engine-only tick from updating or syncing it.
		if cfg.EngineSuspended(config.EngineCodex) {
			printBoundedPlain(stdout, "cron: codex suspended fleet-wide; skipping maintenance tick", minimal)
			return 0
		}
		res, err := enginecron.TickWithOptions(ctx, cfg, minimal)
		if err != nil {
			terminalui.Failure(stderr, "cdx", "cron", err)
			return 1
		}
		printBoundedPlain(stdout, formatCronResult(res, minimal), minimal)
		return 0
	default:
		printBoundedPlain(stderr, "cdx cron: unknown action: "+action, minimal)
		fmt.Fprintln(stderr, "usage: cdx cron [install|remove|run]")
		return 2
	}
}

// formatCronResult renders a one-line summary of a cron Tick for human
// consumption. The current invocation either updated something, kept things
// as-is, or saw the server disable cron entirely; the line states which and
// names the versions involved so `cdx --cron` is never silent on success.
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
		return fmt.Sprintf("cron: automatic binary updates disabled; content sync reported=%t%s", r.Reported, suffix)
	case r.WrapperAction == "updated":
		return fmt.Sprintf("cron: wrapper updated %s %s %s (re-exec)", r.WrapperVersion, arrow, r.WrapperTarget)
	case r.CodexAction == "updated":
		return fmt.Sprintf("cron: codex updated %s %s %s (wrapper %s, reported=%t)%s", r.CodexBefore, arrow, r.CodexVersion, r.WrapperVersion, r.Reported, suffix)
	default:
		return fmt.Sprintf("cron: ok (wrapper %s, codex %s, no updates, reported=%t)%s", r.WrapperVersion, r.CodexVersion, r.Reported, suffix)
	}
}
