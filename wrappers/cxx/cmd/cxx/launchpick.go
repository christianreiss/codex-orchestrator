package main

import (
	"context"
	"errors"
	"fmt"
	"io"
	"os"

	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/config"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/launchpad"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/launchupdate"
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
	pickRun     = launchpad.Run
	pickLaunch  = launchSelection
	pickState   = launchpad.StatePath
	pickCarried = launchupdate.TakeCarried
	// pickSetting reads the web console's launch-picker setting out of one
	// engine's signed config. ok is false when there is no config to trust
	// (missing, expired, badly signed): the launch then goes on as if the
	// setting were off and reports the config problem itself.
	pickSetting = func(engine string) (on bool, issuedAt string, ok bool) {
		key, err := signing.PublicKey()
		if err != nil {
			return false, "", false
		}
		path, err := configPathFor(engine)
		if err != nil {
			return false, "", false
		}
		cfg, err := config.LoadForEngine(path, key, false, engine)
		if err != nil {
			return false, "", false
		}
		return cfg.Host.LaunchPicker, cfg.IssuedAt, true
	}
)

// launchPick is the optional model picker in front of a persona launch (the
// web console's setting for this host, `--pick`). handled=false hands the
// launch to the normal path with rest as its arguments (the pick flags
// removed); handled=true means the picker ran and code is the launch's exit
// status (130 when the operator left it with esc).
func launchPick(engine string, args []string, stdout, stderr io.Writer) (rest []string, code int, handled bool) {
	rest, force, skip := launchpad.SplitPickFlags(args)
	// The operator already chose before the wrapper updated itself.
	if selection, ok := decodeSelection(pickCarried(), engine); ok {
		return rest, pickLaunch(selection, stdout, stderr), true
	}
	// Asked as if the setting were on, so that the signed config is read only
	// for a launch that could show the picker at all.
	show, reason := launchpad.PickDecision(launchpad.PickInput{
		Setting:  true,
		Force:    force,
		Skip:     skip,
		Args:     rest,
		Attended: pickAttended(stdout, stderr),
		Getenv:   os.Getenv,
	})
	if show && !force {
		show, _, _ = pickSetting(engine)
	}
	if !show {
		if force && !skip && reason != "" {
			terminalui.Say(stderr, personaPrefix(engine), terminalui.ToneDim, terminalui.TopicSession, "--pick ignored: "+reason)
		}
		return rest, 0, false
	}
	statePath, _ := pickState()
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

// launchPickerCommand is `cxx launch-picker [status]`. The setting lives in
// the web console (fleet default, per-host override); this only reports what
// the signed config of this host says. engine is "" for plain `cxx`, which
// reads the most recently issued config of any engine.
func launchPickerCommand(engine string, args []string, stdout, stderr io.Writer) int {
	usage := "Usage: cxx launch-picker [status]  (model picker before an interactive cdx, clx, cgx or ckx launch; set in the web console, --pick and --no-pick decide one launch)"
	const where = "set in the web console: Settings > Hosts for the fleet, or this host's page"
	if len(args) > 0 && (args[0] == "--help" || args[0] == "-h" || args[0] == "help") {
		fmt.Fprintln(stdout, usage)
		return 0
	}
	if len(args) == 1 && (args[0] == "on" || args[0] == "off") {
		fmt.Fprintln(stderr, "cxx launch-picker: "+args[0]+" no longer works here; the picker is "+where+". --pick and --no-pick still decide one launch.")
		return 2
	}
	if len(args) > 1 || (len(args) == 1 && args[0] != "status") {
		fmt.Fprintln(stderr, usage)
		return 2
	}
	engines := []string{engine}
	if engine == "" {
		engines = []string{config.EngineCodex, config.EngineClaude, config.EngineGrok, config.EngineKimi}
	}
	var on, found bool
	var newest string
	for _, e := range engines {
		value, issuedAt, ok := pickSetting(e)
		if ok && (!found || issuedAt > newest) {
			on, newest, found = value, issuedAt, true
		}
	}
	state := "off"
	if on {
		state = "on"
	}
	if !found {
		fmt.Fprintln(stdout, "launch-picker: off (no readable signed config; "+where+")")
		return 0
	}
	fmt.Fprintln(stdout, "launch-picker: "+state+" ("+where+")")
	return 0
}
