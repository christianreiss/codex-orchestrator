package launchpad

import "strings"

// The launch picker (docs/terminal-design.md §8): an optional web console
// setting (fleet default, per-host override) that makes an interactive persona launch (cdx, clx, cgx, ckx) show
// the engine's model cross first. Whether it shows is decided here, as one
// pure function, so that a launch nobody is watching can never wait for a key.

// Flags that choose the picker for one launch.
const (
	FlagPick   = "--pick"
	FlagNoPick = "--no-pick"
)

// SplitPickFlags removes --pick and --no-pick (before a bare "--") from args.
func SplitPickFlags(args []string) (rest []string, force, skip bool) {
	rest = make([]string, 0, len(args))
	for i, a := range args {
		if a == "--" {
			rest = append(rest, args[i:]...)
			break
		}
		switch a {
		case FlagPick:
			force = true
		case FlagNoPick:
			skip = true
		default:
			rest = append(rest, a)
		}
	}
	return rest, force, skip
}

// unattendedEnv names environment markers of launches no human watches: a
// fleet-managed session (agent_spawn, wake, relay, daemon), a headless child
// and the communicator's sync worker, and CI.
var unattendedEnv = []struct{ name, only string }{
	{"CXX_AGENT_NAME", ""},
	{"CXX_BACKGROUND_MAINTENANCE", "0"},
	{"CXX_COMMUNICATOR_SYNC", "1"},
	{"CI", ""},
}

// PickInput is everything the decision reads.
type PickInput struct {
	// Setting is the host's signed setting; Force and Skip are --pick and --no-pick.
	Setting, Force, Skip bool
	// Args are the persona arguments with the pick flags already removed.
	Args []string
	// Attended is true when stdin and both outputs are a terminal.
	Attended bool
	// Getenv reads the environment.
	Getenv func(string) string
}

// PickDecision reports whether the picker shows, and why not when it does
// not. Reason is empty when the picker is simply off or skipped; a non-empty
// Reason names a launch the picker cannot serve, which --pick says aloud.
func PickDecision(in PickInput) (show bool, reason string) {
	if in.Skip || !(in.Setting || in.Force) {
		return false, ""
	}
	if !in.Attended {
		return false, "not an attended terminal"
	}
	for _, e := range unattendedEnv {
		if v := in.Getenv(e.name); v != "" && (e.only == "" || v == e.only) {
			return false, "unattended session (" + e.name + ")"
		}
	}
	if !bareLaunch(in.Args) {
		return false, "the launch already says what to start"
	}
	return true, ""
}

// bareLaunch is a launch with nothing to say: no arguments or the wrapper's
// own `run`. A prompt, -p/--print, --execute, --model, --resume, --continue,
// a subcommand, a profile name or any wrapper flag means the operator or a
// script already decided, so the picker never opens. An allowlist rather
// than a list of exceptions: an argument nobody has thought about keeps the
// launch direct.
func bareLaunch(args []string) bool {
	return len(args) == 0 || (len(args) == 1 && strings.TrimSpace(args[0]) == "run")
}

// Pickable reports whether the engine can show the picker: it launches, and
// has at least two launchable models to choose between.
func Pickable(e Engine) bool {
	if e.Disabled != "" {
		return false
	}
	n := 0
	for _, m := range e.Models {
		if m.ID != "" && m.Unavailable == "" {
			n++
		}
	}
	return n >= 2
}
