package accessonly

import (
	"errors"
	"strings"

	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/config"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/quotaadvice"
)

// Options is one parsed wrapper invocation.
type Options struct {
	Choice                            *quotaadvice.Session
	QuotaChoiceReset                  bool
	ConfigPath                        string
	SkipBoot, Concurrent, Debug, IPv4 bool
	Minimal                           bool
	NativeInvocation                  bool
	Command                           string
	Args                              []string
}

// ParseCore is what wrapper argv parsing needs from an engine.
type ParseCore interface {
	// Engine is the config engine name ("grok", "kimi").
	Engine() string
	// ResumeArgs is the native argv `resume` stands for.
	ResumeArgs() []string
}

// Parse reads the wrapper's own grammar; anything else is native argv for a
// run.
func Parse(core ParseCore, args []string) (Options, error) {
	path, err := config.DefaultPathForEngine(core.Engine())
	if err != nil {
		return Options{}, err
	}
	o := Options{ConfigPath: path, Command: "run"}
	for len(args) > 0 {
		arg := args[0]
		args = args[1:]
		switch arg {
		case "--config":
			if len(args) == 0 {
				return o, errors.New("--config requires a file")
			}
			o.ConfigPath, args = args[0], args[1:]
		case "--skip-boot", "--minimal-output", "--silent", "--no-banner":
			o.SkipBoot = true
			if arg == "--minimal-output" {
				o.Minimal = true
			}
		case "--quota-choice-reset":
			o.QuotaChoiceReset = true
		case "--allow-concurrent-sync":
			o.Concurrent = true
		case "-4":
			o.IPv4 = true
		case "--verbose", "--debug":
			o.Debug = true
		case "--wrapper-version", "-W":
			o.Command = "version"
			return o, nil
		case "--wrapper-help":
			o.Command = "help"
			return o, nil
		case "--update", "-U":
			args = append([]string{"update"}, args...)
		case "--uninstall":
			o.Command = "uninstall"
			o.Args = args
			return o, nil
		case "--status":
			args = append([]string{"status"}, args...)
		case "--doctor":
			args = append([]string{"doctor"}, args...)
		case "--cron":
			args = append([]string{"cron"}, args...)
		case "--execute":
			if len(args) == 0 {
				return o, errors.New("--execute requires a prompt")
			}
			o.Command = "execute"
			o.Args = args
			return o, nil
		case "run", "resume":
			var reset bool
			o.Args, reset = quotaadvice.TakeReset(core.Engine(), args)
			o.QuotaChoiceReset = o.QuotaChoiceReset || reset
			if arg == "resume" {
				o.Args = append(append([]string{}, core.ResumeArgs()...), o.Args...)
			}
			return o, nil
		case "sync", "status", "doctor", "update", "uninstall", "cron", "login", "logout", "auth-sync", "auth-upload-auto", "auth-reconcile", "help", "accounts":
			o.Command = arg
			if arg == "sync" || arg == "update" || arg == "cron" || arg == "status" || arg == "doctor" {
				for _, value := range args {
					if HasArg([]string{value}, "--minimal", "--minimal-output", "--silent", "--skip-boot", "--no-banner") {
						if value == "--minimal" || value == "--minimal-output" {
							o.Minimal = true
						}
						o.SkipBoot = true
						continue
					}
					if value == "--allow-concurrent-sync" {
						o.Concurrent = true
						continue
					}
					o.Args = append(o.Args, value)
				}
			} else {
				o.Args = args
			}
			return o, nil
		default:
			var reset bool
			o.Args, reset = quotaadvice.TakeReset(core.Engine(), append([]string{arg}, args...))
			o.QuotaChoiceReset = o.QuotaChoiceReset || reset
			return o, nil
		}
	}
	return o, nil
}

// HasArg reports a literal wrapper flag, also spelled name=value.
func HasArg(args []string, names ...string) bool {
	for _, arg := range args {
		for _, name := range names {
			if arg == name || strings.HasPrefix(arg, name+"=") {
				return true
			}
		}
	}
	return false
}
