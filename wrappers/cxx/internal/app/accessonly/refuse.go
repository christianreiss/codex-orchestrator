package accessonly

import (
	"errors"
	"fmt"

	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/config"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/nativeargs"
)

// RefusalCore is what the managed refusal of native argv needs from an engine.
type RefusalCore interface {
	ParseCore
	// InstallRefusal refuses a native install or update; the native-grammar
	// entry fails with it outright.
	InstallRefusal() string
	// AuthRefusal refuses a native sign-in flag; %s names the flag.
	AuthRefusal() string
	// CommandRefusal refuses a native command at index at, or returns "".
	CommandRefusal(command string, args []string, at int) string
}

// Refusal names native argv a managed run must not execute. Help and a root
// version request (--version before any subcommand, which native answers
// before parsing the rest, or `version`) still pass through; option values
// spelled like refused words stay values.
func Refusal(core RefusalCore, args []string) string {
	engine := core.Engine()
	if HelpPassthrough(engine, args) || NativeVersionCommand(engine, args) {
		return ""
	}
	command, at := nativeargs.Command(engine, args)
	root := args
	if at >= 0 {
		root = args[:at]
	}
	if NativeAnyFlag(engine, root, "--version") {
		return ""
	}
	if refusal := core.CommandRefusal(command, args, at); refusal != "" {
		return refusal
	}
	for _, flag := range []string{"--force-login", "--oauth", "--reauth"} {
		if NativeFlag(engine, args, flag) {
			return fmt.Sprintf(core.AuthRefusal(), flag)
		}
	}
	return ""
}

// NativeOptions is the native-grammar entry: argv is native, except that a
// native login or logout goes to the wrapper's own login.
func NativeOptions(core RefusalCore, args []string) (Options, error) {
	engine := core.Engine()
	path, err := config.DefaultPathForEngine(engine)
	if err != nil {
		return Options{}, err
	}
	o := Options{ConfigPath: path, Command: "run", Args: append([]string(nil), args...), SkipBoot: true, NativeInvocation: true}
	command, at := nativeargs.Command(engine, args)
	if refusal := Refusal(core, args); refusal == core.InstallRefusal() {
		return Options{}, errors.New(core.InstallRefusal())
	}
	if !HelpPassthrough(engine, args) && !NativeAnyFlag(engine, args, "--version") {
		if command == "login" || command == "logout" {
			if err := nativeargs.ValidateAuth(engine, args); err != nil {
				return Options{}, err
			}
			o.Command = command
			// Native root session options/prompt do not apply to its login command.
			// Preserve global diagnostics, which native accepts on either side.
			o.Args = []string{}
			for i := 0; i < at; i++ {
				name, _, end := nativeargs.Option(engine, args, i)
				if name == "--debug" || name == "--debug-file" || name == "--leader-socket" {
					o.Args = append(o.Args, args[i:end+1]...)
				}
				i = end
			}
			o.Args = append(o.Args, args[at+1:]...)
		}
	}

	return o, nil
}

// HelpPassthrough reports a help request for the native CLI (`--help`,
// `help`, `mcp --help`). It must not lease an account, sync, or start a
// private runtime: argv goes straight to the native binary.
func HelpPassthrough(engine string, args []string) bool {
	for i := 0; i < len(args); i++ {
		arg := args[i]
		if arg == "--" {
			return false
		}
		if NativeFlag(engine, []string{arg}, "--help") || (arg == "help" && NativeCommand(engine, args) == "help") {
			return true
		}
		i = nativeargs.ValueEnd(engine, args, i)
	}
	return false
}

// NativeFlag inspects only native options; prompt bodies and tokens after --
// are data.
func NativeFlag(engine string, args []string, name string) bool {
	return nativeargs.Has(engine, args, name)
}

// NativeAnyFlag reports any of the native options.
func NativeAnyFlag(engine string, args []string, names ...string) bool {
	for _, name := range names {
		if NativeFlag(engine, args, name) {
			return true
		}
	}
	return false
}

// NativeCommand is the native subcommand of argv, or "".
func NativeCommand(engine string, args []string) string {
	command, _ := nativeargs.Command(engine, args)
	return command
}

// NativeVersionCommand reports `version` (or `v`) as the native subcommand.
func NativeVersionCommand(engine string, args []string) bool {
	command := NativeCommand(engine, args)
	return command == "version" || command == "v"
}
