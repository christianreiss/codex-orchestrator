package main

import (
	"context"
	"errors"
	"fmt"
	"io"
	"os"

	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/launchpad"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/signing"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/terminalui"
)

// Seams for tests: nothing here may need a real terminal or a signed config.
var (
	pickAttended = attendedTerminal
	pickEngines  = func(engine string, last *launchpad.Selection) ([]launchpad.Engine, launchpad.DefaultsAPI) {
		key, err := signing.PublicKey()
		if err != nil {
			return nil, nil
		}
		return launchpadEngines(key, last, engine), launchpadDefaults(key)
	}
	pickRun    = launchpad.Run
	pickLaunch = launchSelection
	pickState  = launchpad.StatePath
)

// launchPick is the optional model picker in front of a persona launch
// (`cxx launch-picker on`, `--pick`). handled=false hands the launch to the
// normal path with rest as its arguments (the pick flags removed); handled=true
// means the picker ran and code is the launch's exit status (130 when the
// operator left it with esc).
func launchPick(engine string, args []string, stdout, stderr io.Writer) (rest []string, code int, handled bool) {
	rest, force, skip := launchpad.SplitPickFlags(args)
	statePath, _ := pickState()
	show, reason := launchpad.PickDecision(launchpad.PickInput{
		Setting:  statePath != "" && launchpad.LoadModelPicker(statePath),
		Force:    force,
		Skip:     skip,
		Args:     rest,
		Attended: pickAttended(stdout, stderr),
		Getenv:   os.Getenv,
	})
	if !show {
		if force && !skip && reason != "" {
			terminalui.Say(stderr, personaPrefix(engine), terminalui.ToneDim, terminalui.TopicSession, "--pick ignored: "+reason)
		}
		return rest, 0, false
	}
	var last *launchpad.Selection
	if statePath != "" {
		last = launchpad.LoadLast(statePath)
	}
	engines, defaults := pickEngines(engine, last)
	if len(engines) != 1 || !launchpad.Pickable(engines[0]) {
		if force {
			terminalui.Say(stderr, personaPrefix(engine), terminalui.ToneDim, terminalui.TopicSession, "--pick ignored: fewer than two models to choose from")
		}
		return rest, 0, false
	}
	caps := terminalui.DetectCapsFor(stderr, "")
	var selection launchpad.Selection
	var err error
	if defaults != nil {
		selection, err = pickRun(context.Background(), os.Stdin, stderr, engines, last, caps, defaults)
	} else {
		selection, err = pickRun(context.Background(), os.Stdin, stderr, engines, last, caps)
	}
	if errors.Is(err, launchpad.ErrCancelled) {
		return rest, 130, true
	}
	if err != nil {
		fmt.Fprintln(stderr, personaPrefix(engine)+" model picker:", err)
		return rest, 1, true
	}
	if statePath != "" {
		_ = launchpad.SaveLast(statePath, selection)
	}
	return rest, pickLaunch(selection, stdout, stderr), true
}

// launchPickerCommand is `cxx launch-picker on|off|status`.
func launchPickerCommand(args []string, stdout, stderr io.Writer) int {
	usage := "Usage: cxx launch-picker [status|on|off]  (model picker before an interactive cdx, clx, cgx or ckx launch; --pick and --no-pick decide one launch)"
	if len(args) > 0 && (args[0] == "--help" || args[0] == "-h" || args[0] == "help") {
		fmt.Fprintln(stdout, usage)
		return 0
	}
	action := "status"
	if len(args) == 1 {
		action = args[0]
	} else if len(args) > 1 {
		fmt.Fprintln(stderr, usage)
		return 2
	}
	path, err := pickState()
	if err != nil || path == "" {
		fmt.Fprintln(stderr, "cxx launch-picker: no home directory")
		return 1
	}
	switch action {
	case "status":
		state := "off"
		if launchpad.LoadModelPicker(path) {
			state = "on"
		}
		fmt.Fprintln(stdout, "launch-picker: "+state)
		return 0
	case "on", "off":
		if refuseForeignHome("cxx", nil, stderr) {
			return 1
		}
		if err := launchpad.SaveModelPicker(path, action == "on"); err != nil {
			fmt.Fprintln(stderr, "cxx launch-picker:", err)
			return 1
		}
		fmt.Fprintln(stdout, "launch-picker: "+action)
		return 0
	}
	fmt.Fprintln(stderr, usage)
	return 2
}
