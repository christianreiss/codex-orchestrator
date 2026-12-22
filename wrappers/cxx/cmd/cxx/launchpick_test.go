package main

import (
	"bytes"
	"context"
	"io"
	"path/filepath"
	"reflect"
	"strings"
	"testing"

	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/launchpad"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/terminalui"
)

type pickHarness struct {
	state             string
	setting           bool // the console's launch-picker setting in the signed config
	noConfig          bool // no readable signed config
	settingAsked      []string
	attended          bool
	engines           []launchpad.Engine
	result            launchpad.Selection
	runErr            error
	enginesAsked, ran int
	launched          []launchpad.Selection
	launchRC          int
}

func newPickHarness(t *testing.T) *pickHarness {
	t.Helper()
	for _, name := range []string{"CXX_AGENT_NAME", "CXX_BACKGROUND_MAINTENANCE", "CXX_COMMUNICATOR_SYNC", "CI"} {
		t.Setenv(name, "")
	}
	h := &pickHarness{state: filepath.Join(t.TempDir(), "launchpad.json"), attended: true, launchRC: 7}
	h.engines = []launchpad.Engine{{Name: "claude", Model: "claude-opus-5-5", Models: []launchpad.Model{{ID: "claude-opus-5-5", Tier: 4}, {ID: "claude-sonnet-5-5", Tier: 3}}}}
	h.result = launchpad.Selection{Engine: "claude", Model: "claude-sonnet-5-5", Effort: "low"}
	oldAtt, oldEng, oldRun, oldLaunch, oldState := pickAttended, pickEngines, pickRun, pickLaunch, pickState
	oldSetting := pickSetting
	t.Cleanup(func() {
		pickAttended, pickEngines, pickRun, pickLaunch, pickState = oldAtt, oldEng, oldRun, oldLaunch, oldState
		pickSetting = oldSetting
	})
	pickSetting = func(engine string) (bool, string, bool) {
		h.settingAsked = append(h.settingAsked, engine)
		if h.noConfig {
			return false, "", false
		}
		return h.setting, "2026-12-16T00:00:00Z", true
	}
	pickAttended = func(io.Writer, io.Writer) bool { return h.attended }
	pickState = func() (string, error) { return h.state, nil }
	pickEngines = func(string, *launchpad.Selection) ([]launchpad.Engine, launchpad.DefaultsAPI) {
		h.enginesAsked++
		return h.engines, nil
	}
	pickRun = func(context.Context, io.Reader, io.Writer, []launchpad.Engine, *launchpad.Selection, terminalui.Caps, ...launchpad.DefaultsAPI) (launchpad.Selection, error) {
		h.ran++
		return h.result, h.runErr
	}
	pickLaunch = func(s launchpad.Selection, _, _ io.Writer) int {
		h.launched = append(h.launched, s)
		return h.launchRC
	}
	return h
}

func (h *pickHarness) pick(args ...string) (rest []string, code int, handled bool, stderr string) {
	var out, errOut bytes.Buffer
	rest, code, handled = launchPick("claude", args, &out, &errOut)
	return rest, code, handled, errOut.String()
}

func TestLaunchPickerCommandReportsTheConsoleSettingAndRefusesToWrite(t *testing.T) {
	h := newPickHarness(t)
	run := func(engine string, args ...string) (int, string, string) {
		var out, errOut bytes.Buffer
		code := launchPickerCommand(engine, args, &out, &errOut)
		return code, out.String(), errOut.String()
	}
	if code, out, _ := run("claude"); code != 0 || !strings.HasPrefix(out, "launch-picker: off (set in the web console") {
		t.Fatalf("default status: %d %q", code, out)
	}
	h.setting = true
	if code, out, _ := run("claude", "status"); code != 0 || !strings.HasPrefix(out, "launch-picker: on (") {
		t.Fatalf("status on: %d %q", code, out)
	}
	for _, write := range []string{"on", "off"} {
		if code, out, errOut := run("claude", write); code != 2 || out != "" || !strings.Contains(errOut, "web console") {
			t.Fatalf("%s: %d %q %q", write, code, out, errOut)
		}
	}
	for _, bad := range [][]string{{"maybe"}, {"on", "off"}} {
		if code, _, errOut := run("", bad...); code != 2 || !strings.Contains(errOut, "Usage: cxx launch-picker") {
			t.Fatalf("%v: %d %q", bad, code, errOut)
		}
	}
	if code, out, _ := run("", "--help"); code != 0 || !strings.Contains(out, "--pick") || !strings.Contains(out, "--no-pick") {
		t.Fatalf("help: %d %q", code, out)
	}
	h.noConfig = true
	if code, out, _ := run(""); code != 0 || !strings.HasPrefix(out, "launch-picker: off (no readable signed config") {
		t.Fatalf("no config: %d %q", code, out)
	}
}

// Plain `cxx` has no engine of its own: the most recently issued config wins.
func TestLaunchPickerStatusFromCxxReadsTheNewestConfig(t *testing.T) {
	h := newPickHarness(t)
	pickSetting = func(engine string) (bool, string, bool) {
		h.settingAsked = append(h.settingAsked, engine)
		switch engine {
		case "codex":
			return false, "2026-12-01T00:00:00Z", true
		case "grok":
			return true, "2026-12-15T00:00:00Z", true
		}
		return false, "", false
	}
	var out, errOut bytes.Buffer
	if launchPickerCommand("", nil, &out, &errOut) != 0 || !strings.HasPrefix(out.String(), "launch-picker: on (") || len(h.settingAsked) != 4 {
		t.Fatalf("%q %q %v", out.String(), errOut.String(), h.settingAsked)
	}
}

func TestLaunchPickerCommandIsReachableFromEveryPersonaAndFromCxx(t *testing.T) {
	t.Setenv("HOME", t.TempDir())
	h := newPickHarness(t)
	h.setting = true
	for _, tc := range []struct{ invoked, engine string }{{"cxx", ""}, {"cdx", "codex"}, {"clx", "claude"}, {"cgx", "grok"}, {"ckx", "kimi"}} {
		h.settingAsked = nil
		var out, errOut bytes.Buffer
		if run(tc.invoked, []string{"launch-picker"}, &out, &errOut) != 0 || !strings.HasPrefix(out.String(), "launch-picker: on (") {
			t.Fatalf("%s: %q %q", tc.invoked, out.String(), errOut.String())
		}
		if tc.engine != "" && !reflect.DeepEqual(h.settingAsked, []string{tc.engine}) {
			t.Fatalf("%s read %v", tc.invoked, h.settingAsked)
		}
	}
}

func TestLaunchPickIsOffByDefault(t *testing.T) {
	h := newPickHarness(t)
	rest, _, handled, _ := h.pick()
	if handled || h.ran != 0 || h.enginesAsked != 0 || len(rest) != 0 {
		t.Fatalf("off: handled=%v ran=%d asked=%d", handled, h.ran, h.enginesAsked)
	}
}

func TestLaunchPickShowsThePickerAndStartsTheChoice(t *testing.T) {
	h := newPickHarness(t)
	h.setting = true
	_, code, handled, _ := h.pick()
	if !handled || code != 7 || h.ran != 1 || !reflect.DeepEqual(h.launched, []launchpad.Selection{h.result}) {
		t.Fatalf("handled=%v code=%d ran=%d launched=%v", handled, code, h.ran, h.launched)
	}
	// The choice is remembered, so the next picker starts on it.
	if last := launchpad.LoadLast(h.state); last == nil || *last != h.result {
		t.Fatalf("state after launch: last=%v", last)
	}
	// `run` is the wrapper's own word for a plain launch.
	if _, _, handled, _ := h.pick("run"); !handled || h.ran != 2 {
		t.Fatal("cdx run opens the picker like a bare launch")
	}
}

func TestLaunchPickEscCancelsTheLaunch(t *testing.T) {
	h := newPickHarness(t)
	h.setting = true
	h.runErr = launchpad.ErrCancelled
	_, code, handled, _ := h.pick()
	if !handled || code != 130 || len(h.launched) != 0 {
		t.Fatalf("esc: handled=%v code=%d launched=%v", handled, code, h.launched)
	}
	if launchpad.LoadLast(h.state) != nil {
		t.Fatal("a cancelled picker must not remember a selection")
	}
	h.runErr = io.ErrUnexpectedEOF
	if _, code, handled, errOut := h.pick(); !handled || code != 1 || len(h.launched) != 0 || !strings.Contains(errOut, "model picker") {
		t.Fatalf("failure: handled=%v code=%d err=%q", handled, code, errOut)
	}
}

func TestLaunchPickFlagsDecideOneLaunch(t *testing.T) {
	h := newPickHarness(t)
	// --pick shows it with the setting off, and the flag never reaches the engine.
	rest, _, handled, _ := h.pick("--pick")
	if !handled || h.ran != 1 || len(rest) != 0 {
		t.Fatalf("--pick: handled=%v ran=%d rest=%v", handled, h.ran, rest)
	}
	if len(h.settingAsked) != 0 {
		t.Fatalf("--pick needs no setting, asked %v", h.settingAsked)
	}
	// --no-pick skips it with the setting on and is stripped as well.
	h.setting = true
	rest, _, handled, _ = h.pick("--no-pick")
	if handled || h.ran != 1 || len(rest) != 0 {
		t.Fatalf("--no-pick: handled=%v ran=%d rest=%v", handled, h.ran, rest)
	}
	// A launch that goes on keeps its other arguments.
	rest, _, handled, _ = h.pick("--no-pick", "-p", "hi")
	if handled || !reflect.DeepEqual(rest, []string{"-p", "hi"}) {
		t.Fatalf("rest=%v", rest)
	}
}

// Table: every launch nobody is watching, or that already says what to
// start, goes straight to the engine, and the picker never even loads its
// models. This holds with the setting on and with --pick.
func TestLaunchPickBypassesEveryNonInteractiveLaunch(t *testing.T) {
	for _, tc := range []struct {
		name     string
		args     []string
		attended bool
		env      map[string]string
	}{
		{"no tty", nil, false, nil},
		{"execute", []string{"--execute", "go"}, true, nil},
		{"prompt", []string{"hello there"}, true, nil},
		{"print", []string{"-p", "x"}, true, nil},
		{"exec", []string{"exec", "x"}, true, nil},
		{"resume", []string{"--resume"}, true, nil},
		{"continue", []string{"--continue"}, true, nil},
		{"model given", []string{"--model", "x"}, true, nil},
		{"spawned agent", nil, true, map[string]string{"CXX_AGENT_NAME": "(Claudia) job"}},
		{"daemon child", nil, true, map[string]string{"CXX_BACKGROUND_MAINTENANCE": "0"}},
		{"sync worker", nil, true, map[string]string{"CXX_COMMUNICATOR_SYNC": "1"}},
	} {
		for _, flag := range [][]string{nil, {"--pick"}} {
			h := newPickHarness(t)
			h.setting = true
			h.attended = tc.attended
			for k, v := range tc.env {
				t.Setenv(k, v)
			}
			args := append(append([]string{}, flag...), tc.args...)
			rest, _, handled, _ := h.pick(args...)
			if handled || h.ran != 0 || h.enginesAsked != 0 || len(h.launched) != 0 {
				t.Fatalf("%s %v: handled=%v ran=%d asked=%d", tc.name, flag, handled, h.ran, h.enginesAsked)
			}
			if !reflect.DeepEqual(rest, tc.args) && !(len(rest) == 0 && len(tc.args) == 0) {
				t.Fatalf("%s: rest %v, want %v", tc.name, rest, tc.args)
			}
			for k := range tc.env {
				t.Setenv(k, "")
			}
		}
	}
}

func TestLaunchPickNeedsTwoModels(t *testing.T) {
	for name, engines := range map[string][]launchpad.Engine{
		"no engine":     nil,
		"one model":     {{Name: "claude", Models: []launchpad.Model{{ID: "claude-opus-5-5", Tier: 4}}}},
		"disabled":      {{Name: "claude", Disabled: "not installed", Models: []launchpad.Model{{ID: "a"}, {ID: "b"}}}},
		"one available": {{Name: "claude", Models: []launchpad.Model{{ID: "a"}, {ID: "b", Unavailable: "old CLI"}}}},
	} {
		h := newPickHarness(t)
		h.setting = true
		h.engines = engines
		_, _, handled, errOut := h.pick()
		if handled || h.ran != 0 || errOut != "" {
			t.Fatalf("%s: handled=%v ran=%d err=%q", name, handled, h.ran, errOut)
		}
		_, _, handled, errOut = h.pick("--pick")
		if handled || h.ran != 0 || !strings.Contains(errOut, "--pick ignored") {
			t.Fatalf("%s with --pick: handled=%v ran=%d err=%q", name, handled, h.ran, errOut)
		}
	}
}

func TestLaunchPickSaysWhyAnExplicitPickWasIgnored(t *testing.T) {
	h := newPickHarness(t)
	h.attended = false
	_, _, handled, errOut := h.pick("--pick")
	if handled || !strings.Contains(errOut, "--pick ignored") {
		t.Fatalf("handled=%v err=%q", handled, errOut)
	}
	// The setting alone stays silent: nobody asked for it on this launch.
	h.setting = true
	if _, _, _, errOut := h.pick(); errOut != "" {
		t.Fatalf("setting only: %q", errOut)
	}
}

// The signed config is read only for a launch that could show the picker, and a
// host without a readable one starts straight away.
func TestLaunchPickReadsTheSignedSettingLast(t *testing.T) {
	h := newPickHarness(t)
	h.setting = true
	h.pick("-p", "hi")
	h.pick("--no-pick")
	if len(h.settingAsked) != 0 {
		t.Fatalf("config read for a launch that cannot pick: %v", h.settingAsked)
	}
	h.noConfig = true
	if _, _, handled, errOut := h.pick(); handled || errOut != "" || h.enginesAsked != 0 || !reflect.DeepEqual(h.settingAsked, []string{"claude"}) {
		t.Fatalf("no config: handled=%v err=%q asked=%v", handled, errOut, h.settingAsked)
	}
}

// A wrapper update restarts the launch with its original arguments. The choice
// made before it is started as it was, and the picker stays closed.
func TestLaunchPickDoesNotAskAgainAfterAnUpdateRestart(t *testing.T) {
	old := pickCarried
	t.Cleanup(func() { pickCarried = old })
	chosen := launchpad.Selection{Engine: "claude", Model: "claude-opus-5-5", Effort: "high", Mode: launchpad.ModeContinue}
	for _, args := range [][]string{nil, {"run"}, {"--pick"}} {
		h := newPickHarness(t)
		h.setting = true
		pickCarried = func() string { return encodeSelection(chosen) }
		_, code, handled, _ := h.pick(args...)
		if !handled || code != 7 || h.ran != 0 || !reflect.DeepEqual(h.launched, []launchpad.Selection{chosen}) {
			t.Fatalf("%v: handled=%v code=%d ran=%d launched=%v", args, handled, code, h.ran, h.launched)
		}
	}
	for _, raw := range []string{"", "{", encodeSelection(launchpad.Selection{Engine: "codex", Model: "x"})} {
		h := newPickHarness(t)
		h.setting = true
		pickCarried = func() string { return raw }
		if _, _, handled, _ := h.pick(); !handled || h.ran != 1 {
			t.Fatalf("%q must open the picker: ran=%d", raw, h.ran)
		}
	}
}
