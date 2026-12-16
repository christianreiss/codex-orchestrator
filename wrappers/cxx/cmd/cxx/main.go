// cxx is the single Codex Orchestrator wrapper artifact. It behaves as a
// multicall binary when invoked through the cdx/clx aliases and also supports
// explicit `cxx codex ...` / `cxx claude ...` dispatch.
package main

import (
	"context"
	"errors"
	"fmt"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/clihelp"
	"io"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/config"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/engine"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/housekeeping"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/projectfiles"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/rtk"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/secretstore"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/terminalui"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/transfers"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/workload"

	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/agentbus"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/agentportal"
	claudeapp "github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/app/claude"
	codexapp "github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/app/codex"
	grokapp "github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/app/grok"
	kimiapp "github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/app/kimi"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/buildinfo"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/claudequota"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/communicator"
	hostcron "github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/cron"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/emergency"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/grok"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/kimi"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/quotaadvice"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/selfcheck"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/signing"
)

var (
	Version   = "dev"
	Commit    = "unknown"
	BuildDate = "unknown"
)

func main() {
	os.Exit(run(filepath.Base(os.Args[0]), os.Args[1:], os.Stdout, os.Stderr))
}

func run(invokedAs string, args []string, stdout, stderr io.Writer) (code int) {
	if len(args) > 0 && args[0] == "doctor" && personaForProgramName(invokedAs) == "common" {
		return runLauncherDoctor(args[1:], stdout, stderr)
	}
	if len(args) > 0 && args[0] == "rtk" {
		engine := personaForProgramName(invokedAs)
		if engine == "common" {
			engine = ""
		}
		return rtk.Command(args[1:], engine, os.Stdin, stdout, stderr)
	}
	// Discovery of wrapper-owned global commands must not start services.
	if len(args) > 1 && clihelp.Requested(args[1:]) {
		switch args[0] {
		case "housekeeping", "launch-picker", "native-entry", "cron", "update", "sync", "daemon", "agent", "portal", "watchdog", "reboot":
			return runExplicit(args, stdout, stderr)
		}
	}
	// Local cooperative admission must not depend on auth, fleet availability,
	// communicator startup or native-entry reconciliation. All engines share it.
	if len(args) > 0 && args[0] == "workload" {
		return workload.Command(args[1:], os.Stdin, stdout, stderr)
	}
	// A candidate binary runs this from a staging name before it is installed.
	// It must not start services or change anything.
	if len(args) > 0 && args[0] == selfcheck.Command {
		if persona := personaForProgramName(invokedAs); persona == "common" || persona == "" {
			return selfcheck.RunCommand(args[1:], Version, stdout, stderr)
		}
	}
	if len(args) > 0 && args[0] == kimi.PrivateReaperCommand {
		return kimi.RunPrivateReaper(args[1:])
	}
	if len(args) > 0 && args[0] == grok.PrivateReaperCommand {
		return grok.RunPrivateReaper(args[1:])
	}
	// Dispatch before configuring the communicator or reconciling native entries.
	if len(args) > 0 && args[0] == "emergency" {
		persona := personaForProgramName(invokedAs)
		if persona == "common" {
			return emergency.Run(args[1:], stdout, stderr)
		}
		if _, ok := engine.Lookup(persona); ok {
			return emergency.Run(append([]string{persona}, args[1:]...), stdout, stderr)
		}
	}
	setPersonaBuildInfo()
	if len(args) > 0 && args[0] == "communicator-worker" {
		ctx, cancel := context.WithTimeout(context.Background(), 90*time.Second)
		defer cancel()
		return communicator.WorkerCommand(ctx, os.Stdin, stdout, communicatorWork)
	}
	if len(args) > 0 && args[0] == "communicator" {
		return communicator.Command(args[1:], os.Stdin, stdout, stderr, Version)
	}
	commCtx, commCancel := context.WithCancel(context.Background())
	defer commCancel()
	communicator.Configure(commCtx)
	defer func() {
		if code == 0 && shouldReconcileNativeEntries(args) {
			if err := implicitNativeEntryError(reconcileNativeEntries()); err != nil {
				fmt.Fprintln(stderr, "cxx native entry integration:", err)
				code = 1
			}
		}
	}()

	if len(args) > 0 && (args[0] == "reboot" || args[0] == "watchdog") {
		return runExplicit(args, stdout, stderr)
	}
	persona := personaForProgramName(invokedAs)
	if _, ok := engine.Lookup(persona); ok {
		return runPersona(persona, args, stdout, stderr)
	}
	switch persona {
	case "common":
		return runExplicit(args, stdout, stderr)
	default:
		// Update sanity checks execute a uniquely named temporary cxx artifact.
		// Permit only explicit/global cxx grammar for such paths; never guess a
		// persona from an arbitrary filename.
		if len(args) > 0 && (isEngineName(args[0]) || strings.HasPrefix(args[0], "-") || args[0] == "help") {
			return runExplicit(args, stdout, stderr)
		}
		fmt.Fprintf(stderr, "cxx: cannot select an engine from invocation name %q\n", invokedAs)
		printSelectorHelp(stderr)
		return 2
	}
}

func runExplicit(args []string, stdout, stderr io.Writer) int {
	if len(args) == 0 {
		if code, ok := runLaunchpad(stdout, stderr); ok {
			return code
		}
		printSelectorHelp(stderr)
		return 2
	}
	if isEngineName(args[0]) {
		return runPersona(args[0], args[1:], stdout, stderr)
	}
	switch args[0] {
	case "project":
		return projectfiles.Command(args[1:], "", stdout, stderr)
	case "secret":
		return secretstore.Command(args[1:], "", os.Stdin, stdout, stderr)
	case "transfer":
		return transfers.Command(args[1:], "", stdout, stderr)
	case "housekeeping":
		return housekeeping.Command(args[1:], "", stdout, stderr)
	case "launch-picker":
		return launchPickerCommand("", args[1:], stdout, stderr)
	case "native":
		return runNative(args[1:], stdout, stderr)
	case "native-entry":
		return runNativeEntry(args[1:], stdout, stderr)
	case "grok-auth":
		return grok.RunAuthAccessor(context.Background(), stdout, stderr)
	case "cron":
		return runHostCron(args[1:], stdout, stderr)
	case "portal":
		return agentportal.RunCommand(args[1:], stdout, stderr)
	case "reboot":
		return agentbus.RunRebootCommand(args[1:], os.Stdin, stdout, stderr)
	case "watchdog":
		return agentbus.RunWatchdogCommand(args[1:], os.Stdin, stdout, stderr)
	case "daemon":
		return agentbus.RunDaemonCommand(args[1:], stdout, stderr, Version)
	case "agent":
		return agentbus.RunCommand(args[1:], os.Stdin, stdout, stderr, Version)
	case "claude-quota-statusline":
		return claudequota.RunCommand(os.Stdin, stdout, stderr)
	case "update":
		return runHostUpdate(args[1:], stdout, stderr)
	case "sync":
		return runHostSync(args[1:], stdout, stderr)
	case "--version", "--wrapper-version", "-W":
		if len(args) != 1 {
			fmt.Fprintln(stderr, "cxx: global version does not accept arguments")
			return 2
		}
		printVersion(stdout)
		return 0
	case "--help", "-h", "help":
		printSelectorHelp(stdout)
		return 0
	default:
		fmt.Fprintf(stderr, "cxx: unknown engine or global command %q\n", args[0])
		printSelectorHelp(stderr)
		return 2
	}
}

func setPersonaBuildInfo() {
	buildinfo.Version = Version
	codexapp.Version, codexapp.Commit, codexapp.BuildDate = Version, Commit, BuildDate
	claudeapp.Version, claudeapp.Commit, claudeapp.BuildDate = Version, Commit, BuildDate
	grokapp.Version, grokapp.Commit, grokapp.BuildDate = Version, Commit, BuildDate
	kimiapp.Version, kimiapp.Commit, kimiapp.BuildDate = Version, Commit, BuildDate
}

func runHostCron(args []string, stdout, stderr io.Writer) int {
	if clihelp.Requested(args) {
		fmt.Fprintln(stdout, "Usage: cxx cron install|remove|run [--due] [--minimal]")
		return 0
	}
	action, minimal, due, err := parseHostCronArgs(args)
	if err != nil {
		fmt.Fprintln(stderr, "cxx cron:", err)
		return 2
	}
	ctx := context.Background()
	switch action {
	case "install":
		err = hostcron.Install(ctx, nil)
	case "remove":
		err = hostcron.Remove(ctx)
	case "run":
		if due {
			err = hostcron.RunDue(ctx, nil, minimal, stdout, stderr)
		} else {
			err = hostcron.Run(ctx, nil, minimal, stdout, stderr)
		}
	}
	if err != nil {
		terminalui.Failure(stderr, "cxx", "cron "+action, err)
		return 1
	}
	if action != "run" {
		pastTense := map[string]string{"install": "installed", "remove": "removed"}
		fmt.Fprintf(stdout, "cron: %s\n", pastTense[action])
	}
	return 0
}

func parseHostCronArgs(args []string) (action string, minimal, due bool, err error) {
	action = "run"
	if len(args) > 0 && !strings.HasPrefix(args[0], "-") {
		action = args[0]
		args = args[1:]
	}
	if action != "run" && action != "install" && action != "remove" {
		return "", false, false, fmt.Errorf("unknown action %q", action)
	}
	for _, arg := range args {
		switch arg {
		case "--minimal", "--minimal-output":
			minimal = true
		case "--due":
			due = true
		default:
			return "", false, false, fmt.Errorf("unknown argument %q", arg)
		}
	}
	if due && action != "run" {
		return "", false, false, fmt.Errorf("--due is only valid for cron run")
	}
	return action, minimal, due, nil
}

// engineRunner is a persona entrypoint; parameterized so syncEngines is
// testable without installed configs on disk.
type engineRunner func(args []string, stdout, stderr io.Writer) int

// runHostSync writes fleet-managed content for every installed engine without
// launching either one. Unlike cron, which forks a child per engine precisely so
// a child may re-exec after a self-update, this runs both legs in-process: a
// sync-only lifecycle never re-execs.
func runHostSync(args []string, stdout, stderr io.Writer) int {
	if clihelp.Requested(args) {
		fmt.Fprintln(stdout, "Usage: cxx sync [--minimal] [--allow-concurrent-sync]")
		return 0
	}
	if refuseForeignHome("cxx", args, stderr) {
		return 1
	}
	var passthrough []string
	for _, arg := range args {
		switch arg {
		case "--minimal", "--minimal-output", "--silent", "--skip-boot", "--no-banner", "--allow-concurrent-sync":
			passthrough = append(passthrough, arg)
		default:
			fmt.Fprintf(stderr, "cxx sync: unknown argument %q\n", arg)
			return 2
		}
	}
	var runners []engineRunner
	for _, name := range engine.Names() {
		runners = append(runners, hostEngineOps[name].run)
	}
	code := syncEngines(passthrough, stdout, stderr, runners[0], runners[1], runners[2:]...)
	if code == 0 {
		if err := agentbus.ReconcileHostDaemon(stdout, stderr); err != nil {
			fmt.Fprintln(stderr, "host daemon:", err)
		}
	}
	return code
}

// syncEngines walks the engines in the same fixed order the cron coordinator
// uses and returns the worst exit code, so one broken engine cannot hide behind
// a healthy one.
func syncEngines(passthrough []string, stdout, stderr io.Writer, runCodex, runClaude engineRunner, extra ...engineRunner) int {
	type engineRun struct {
		name string
		run  engineRunner
	}
	var engines []engineRun
	names := engine.Names()
	for i, runner := range append([]engineRunner{runCodex, runClaude}, extra...) {
		if i == len(names) {
			break
		}
		engines = append(engines, engineRun{names[i], runner})
	}
	worst := 0
	found := false
	for _, engine := range engines {
		path, err := configPathFor(engine.name)
		if err != nil {
			if !errors.Is(err, os.ErrNotExist) || explicitConfigPath(engine.name) {
				fmt.Fprintf(stderr, "cxx sync: %s config: %v\n", engine.name, err)
				worst = max(worst, 1)
			}
			continue
		}
		found = true
		argv := append([]string{"--config", path, "sync"}, passthrough...)
		if code := engine.run(argv, stdout, stderr); code > worst {
			worst = code
		}
	}
	if !found {
		fmt.Fprintln(stderr, "cxx sync: no installed engine config found")
		return 1
	}
	return worst
}

func configPathFor(engine string) (string, error) {
	path, err := config.DefaultPathForEngine(engine)
	if err != nil {
		return "", err
	}
	info, err := os.Stat(path)
	if err != nil {
		return "", err
	}
	if !info.Mode().IsRegular() {
		return "", fmt.Errorf("%s is not a regular config file", path)
	}
	return path, nil
}

func explicitConfigPath(name string) bool {
	d, ok := engine.Lookup(name)
	return ok && strings.TrimSpace(os.Getenv(d.ConfigEnv)) != ""
}

func isEngineName(name string) bool {
	_, ok := engine.Lookup(name)
	return ok
}

// personaForProgramName recognizes the stable aliases and the versioned
// aliases left by pre-cxx self-updaters (for example cdx-0.7.2). Only a strict
// numeric release-version suffix selects a persona, so arbitrary executable
// names do not get an implicit engine.
func personaForProgramName(name string) string {
	name = normalizeProgramName(name)
	if name == "cxx" {
		return "common"
	}
	for _, d := range engine.All() {
		if name == d.Wrapper || hasVersionedAlias(name, d.Wrapper) {
			return d.Name
		}
	}
	return ""
}

func hasVersionedAlias(name, alias string) bool {
	suffix, ok := strings.CutPrefix(name, alias+"-")
	if !ok {
		return false
	}
	parts := strings.Split(suffix, ".")
	if len(parts) != 3 {
		return false
	}
	for _, part := range parts {
		if part == "" {
			return false
		}
		for _, r := range part {
			if r < '0' || r > '9' {
				return false
			}
		}
	}
	return true
}

func normalizeProgramName(name string) string {
	name = strings.TrimSuffix(filepath.Base(name), ".exe")
	return strings.ToLower(name)
}

func printVersion(w io.Writer) {
	terminalui.PrintVersion(w, terminalui.BuildInfo{Name: "cxx", Version: Version, Commit: Commit, BuildDate: BuildDate, SigningKey: signing.HasKey()})
}

func printSelectorHelp(w io.Writer) {
	fmt.Fprintln(w, "Usage:")
	fmt.Fprintln(w, "  cxx                      (on a terminal: pick engine, model and effort)")
	fmt.Fprintln(w, "  cxx codex [cdx arguments]")
	fmt.Fprintln(w, "  cxx claude [clx arguments]")
	fmt.Fprintln(w, "  cxx grok [cgx arguments]")
	fmt.Fprintln(w, "  cxx kimi [ckx arguments]")
	fmt.Fprintln(w, "  cdx|clx|cgx|ckx login     (sign in to an engine account first; accounts add for more)")
	fmt.Fprintln(w, "  cxx native codex|claude|grok|kimi -- [native arguments]")
	fmt.Fprintln(w, "  cxx emergency codex|claude|grok|kimi [--] [native arguments]  (secure hosts: native CLI, no Orchestrator)")
	fmt.Fprintln(w, "  cdx|clx|cgx|ckx emergency [--] [native arguments]")
	fmt.Fprintln(w, "  cxx native-entry status|install|remove")
	fmt.Fprintln(w, "  cxx update [--minimal]")
	fmt.Fprintln(w, "  cxx doctor [--fix] [--minimal]  (local wrapper PATH check and repair)")
	fmt.Fprintln(w, "  cxx self-check [--json]  (this binary's version and the signed configurations it can use)")
	fmt.Fprintln(w, "  cxx sync")
	fmt.Fprintln(w, "  cxx project file put SLUG FILE [--stored-name NAME] [--engine ENGINE] [--json]")
	fmt.Fprintln(w, "  cxx project file get SLUG STORED_NAME --output FILE [--overwrite] [--engine ENGINE] [--json]")
	fmt.Fprintln(w, "  cxx secret store SLUG (--file PATH | --stdin) [--name NAME] [--description TEXT] [--tag TAG] [--json]")
	fmt.Fprintln(w, "  cxx secret exec --env NAME=SLUG [--env NAME=SLUG]... [--overwrite-env] -- command [args...]")
	fmt.Fprintln(w, "  cxx transfer put FILE [--journal-dir DIR] [--resume] [--engine ENGINE] [--json]")
	fmt.Fprintln(w, "  cxx transfer get ID --output FILE [--resume] [--engine ENGINE] [--json]")
	fmt.Fprintln(w, "  cxx rtk status [--engine ENGINE] [--json]; --no-rtk disables RTK for one launch")
	fmt.Fprintln(w, "  cxx housekeeping [status|run [--dry-run]|pin|unpin] [--engine ENGINE] [--json]")
	fmt.Fprintln(w, "  cxx launch-picker [status]  (model picker before an interactive cdx|clx|cgx|ckx launch, set in the web console; --pick/--no-pick for one launch)")
	fmt.Fprintln(w, "  cxx workload run --memory 8GiB [--wait 5m] -- command [args...]  (Linux, cooperative jobs)")
	fmt.Fprintln(w, "  cxx workload status|hold|resume | release ID --confirm-finished")
	fmt.Fprintln(w, "  cxx cron [install|remove|run [--due]]")
	fmt.Fprintln(w, "  cxx portal [status|notify|resolve|say|ask|wait|accept|leave]")
	fmt.Fprintln(w, "  cxx agent [list|send|request|wait|reply|message|cancel|status|service]")
	fmt.Fprintln(w, "  cxx communicator [status|doctor|install|start|stop|uninstall|run|rollback]")
	fmt.Fprintln(w, "  cxx daemon [install|status|start|stop|uninstall|run]")
	fmt.Fprintln(w, "  cxx reboot [--request-id UUID --reason TEXT --stdin|status|disarm]")
	fmt.Fprintln(w, "  cxx --version")
	fmt.Fprintln(w, "")
	fmt.Fprintln(w, "The cdx, clx, cgx and ckx aliases select their matching engine automatically.")
}

// Dispatch only after the first app returns, including all deferred auth cleanup.
func runPersona(engine string, args []string, stdout, stderr io.Writer) int {
	if len(args) > 0 && args[0] == "rtk" {
		return rtk.Command(args[1:], engine, os.Stdin, stdout, stderr)
	}
	if refuseForeignHome(personaPrefix(engine), args, stderr) {
		return 1
	}
	// Everything after `secret exec ... --` is another program's command line,
	// so it is dispatched before the --no-rtk filter below could rewrite it.
	if len(args) > 1 && args[0] == "secret" && args[1] == "exec" {
		return secretstore.Command(args[1:], engine, os.Stdin, stdout, stderr)
	}
	var clean []string
	for _, a := range args {
		if a == "--no-rtk" {
			prior, had := os.LookupEnv("RTK_DISABLED")
			os.Setenv("RTK_DISABLED", "1")
			defer func() {
				if had {
					os.Setenv("RTK_DISABLED", prior)
				} else {
					os.Unsetenv("RTK_DISABLED")
				}
			}()
		} else {
			clean = append(clean, a)
		}
	}
	args = clean
	if len(args) > 0 && args[0] == "project" {
		return projectfiles.Command(args[1:], engine, stdout, stderr)
	}
	if len(args) > 0 && args[0] == "secret" {
		return secretstore.Command(args[1:], engine, os.Stdin, stdout, stderr)
	}
	if len(args) > 0 && args[0] == "transfer" {
		return transfers.Command(args[1:], engine, stdout, stderr)
	}
	communicator.RegisterSync(engine)
	if len(args) > 0 && args[0] == "reboot" {
		return runExplicit(args, stdout, stderr)
	}
	if len(args) > 0 && args[0] == "housekeeping" {
		return housekeeping.Command(args[1:], engine, stdout, stderr)
	}
	if len(args) > 0 && args[0] == "launch-picker" {
		return launchPickerCommand(engine, args[1:], stdout, stderr)
	}
	rest, pickCode, picked := launchPick(engine, args, stdout, stderr)
	if picked {
		return pickCode
	}
	args = rest
	return dispatchChoice(engine, args, stdout, stderr, func(e string, a []string, s *quotaadvice.Session) int {
		ops, ok := hostEngineOps[e]
		if !ok {
			fmt.Fprintf(stderr, "cxx: unknown engine %q\n", e)
			return 2
		}
		return ops.runWithChoice(a, stdout, stderr, s)
	})
}
func dispatchChoice(engine string, args []string, stdout, stderr io.Writer, run func(string, []string, *quotaadvice.Session) int) int {
	s := &quotaadvice.Session{Available: engineInstalled}
	for _, arg := range args {
		if arg != "run" && arg != "--quota-choice-reset" {
			s.HasLaunchOptions = true
		}
	}
	code := run(engine, args, s)
	if s.Request == "" || code != 0 {
		if code != 0 && !s.Started && s.DecisionApplied && s.Instance != "" {
			if err := quotaadvice.ResetOrigin(s.Instance, engine); err != nil {
				terminalui.Say(stderr, personaPrefix(engine), terminalui.ToneFail, terminalui.TopicQuota, "could not clear daily choice: "+err.Error())
			}
		}
		return code
	}
	selected := s.Request
	s.Request = ""
	s.Selected = true
	s.Started = false
	s.Armed = false
	code = run(selected, []string{"run"}, s)
	if code != 0 && !s.Started && quotaadvice.RetryOriginal(s, engine, stderr) {
		s.Request = ""
		s.Started = false
		s.Armed = false
		return run(engine, args, s)
	}
	return code
}

func personaPrefix(name string) string {
	if d, ok := engine.Lookup(name); ok {
		return d.Wrapper
	}
	return "cdx"
}
