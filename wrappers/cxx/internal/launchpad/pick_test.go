package launchpad

import (
	"os"
	"path/filepath"
	"reflect"
	"testing"

	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/config"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/terminalui"
)

func TestModelPickerSettingStoresBesideTheLastSelection(t *testing.T) {
	path := filepath.Join(t.TempDir(), ".cxx", "launchpad.json")
	if LoadModelPicker(path) {
		t.Fatal("the picker is off until it is switched on")
	}
	if err := SaveModelPicker(path, true); err != nil {
		t.Fatal(err)
	}
	if !LoadModelPicker(path) || LoadLast(path) != nil {
		t.Fatalf("on=%v last=%v", LoadModelPicker(path), LoadLast(path))
	}
	// Saving the last selection keeps the setting, and the setting keeps the selection.
	sel := Selection{Engine: "claude", Model: "claude-opus-5-5", Effort: "high"}
	if err := SaveLast(path, sel); err != nil {
		t.Fatal(err)
	}
	if !LoadModelPicker(path) || !reflect.DeepEqual(*LoadLast(path), sel) {
		t.Fatalf("setting or selection lost: %v %v", LoadModelPicker(path), LoadLast(path))
	}
	if err := SaveModelPicker(path, false); err != nil {
		t.Fatal(err)
	}
	if LoadModelPicker(path) || LoadLast(path) == nil {
		t.Fatal("switching off must keep the selection")
	}
}

func TestModelPickerDefaultsOffForLegacyAndBrokenState(t *testing.T) {
	dir := t.TempDir()
	legacy := filepath.Join(dir, "legacy.json")
	if err := os.WriteFile(legacy, []byte(`{"engine":"codex","model":"gpt-6-astra","effort":"low"}`), 0o600); err != nil {
		t.Fatal(err)
	}
	broken := filepath.Join(dir, "broken.json")
	if err := os.WriteFile(broken, []byte(`{nope`), 0o600); err != nil {
		t.Fatal(err)
	}
	for _, p := range []string{legacy, broken, filepath.Join(dir, "missing.json")} {
		if LoadModelPicker(p) {
			t.Fatalf("%s: picker must be off", p)
		}
	}
	if LoadLast(legacy) == nil {
		t.Fatal("a file from before the setting still loads")
	}
}

func TestSplitPickFlags(t *testing.T) {
	for _, tc := range []struct {
		in          []string
		rest        []string
		force, skip bool
	}{
		{nil, []string{}, false, false},
		{[]string{"--pick"}, []string{}, true, false},
		{[]string{"--no-pick", "run"}, []string{"run"}, false, true},
		{[]string{"--pick", "--no-pick"}, []string{}, true, true},
		{[]string{"-p", "x", "--", "--pick"}, []string{"-p", "x", "--", "--pick"}, false, false},
	} {
		rest, force, skip := SplitPickFlags(tc.in)
		if !reflect.DeepEqual(rest, tc.rest) || force != tc.force || skip != tc.skip {
			t.Fatalf("%v: got %v %v %v", tc.in, rest, force, skip)
		}
	}
}

func env(pairs ...string) func(string) string {
	m := map[string]string{}
	for i := 0; i+1 < len(pairs); i += 2 {
		m[pairs[i]] = pairs[i+1]
	}
	return func(k string) string { return m[k] }
}

func TestPickDecisionSettingAndFlags(t *testing.T) {
	base := PickInput{Attended: true, Getenv: env()}
	for _, tc := range []struct {
		name                 string
		setting, force, skip bool
		want                 bool
	}{
		{"off by default", false, false, false, false},
		{"setting on", true, false, false, true},
		{"--pick forces it with the setting off", false, true, false, true},
		{"--no-pick skips it with the setting on", true, false, true, false},
		{"--no-pick wins over --pick", true, true, true, false},
	} {
		in := base
		in.Setting, in.Force, in.Skip = tc.setting, tc.force, tc.skip
		if got, _ := PickDecision(in); got != tc.want {
			t.Fatalf("%s: got %v", tc.name, got)
		}
	}
}

// Every launch that nobody watches, or that already says what to start,
// bypasses the picker, even with the setting on and --pick given. A picker
// that waits for a key in an unattended session is the worst outcome.
func TestPickDecisionNeverShowsForAnUnattendedOrDecidedLaunch(t *testing.T) {
	for _, tc := range []struct {
		name     string
		args     []string
		attended bool
		env      []string
	}{
		{"no terminal on stdin or stdout", nil, false, nil},
		{"execute", []string{"--execute", "do it"}, true, nil},
		{"prompt argument", []string{"fix the build"}, true, nil},
		{"print mode", []string{"-p", "hello"}, true, nil},
		{"print flag", []string{"--print"}, true, nil},
		{"codex exec", []string{"exec", "hello"}, true, nil},
		{"codex review", []string{"review"}, true, nil},
		{"resume flag", []string{"--resume"}, true, nil},
		{"resume subcommand", []string{"resume", "--last"}, true, nil},
		{"continue", []string{"--continue"}, true, nil},
		{"short continue", []string{"-c"}, true, nil},
		{"explicit model", []string{"--model", "x"}, true, nil},
		{"explicit short model", []string{"-m", "x"}, true, nil},
		{"headless kimi", []string{"run", "-p", "x", "--output-format", "stream-json"}, true, nil},
		{"reboot resume", []string{"--skip-boot", "resume", "id", "prompt"}, true, nil},
		{"wrapper flag", []string{"--minimal"}, true, nil},
		{"subcommand", []string{"status"}, true, nil},
		{"agent session", nil, true, []string{"CXX_AGENT_NAME", "(Claudia) task"}},
		{"headless child", nil, true, []string{"CXX_BACKGROUND_MAINTENANCE", "0"}},
		{"sync worker", nil, true, []string{"CXX_COMMUNICATOR_SYNC", "1"}},
		{"CI", nil, true, []string{"CI", "true"}},
	} {
		for _, force := range []bool{false, true} {
			show, reason := PickDecision(PickInput{Setting: true, Force: force, Args: tc.args, Attended: tc.attended, Getenv: env(tc.env...)})
			if show || reason == "" {
				t.Fatalf("%s (force=%v): show=%v reason=%q", tc.name, force, show, reason)
			}
		}
	}
	for _, args := range [][]string{nil, {}, {"run"}} {
		if show, _ := PickDecision(PickInput{Setting: true, Args: args, Attended: true, Getenv: env()}); !show {
			t.Fatalf("a bare launch %v must show the picker", args)
		}
	}
	// A harmless value of a marker that only means something at one value.
	if show, _ := PickDecision(PickInput{Setting: true, Attended: true, Getenv: env("CXX_BACKGROUND_MAINTENANCE", "1")}); !show {
		t.Fatal("CXX_BACKGROUND_MAINTENANCE=1 is not a headless child")
	}
}

func TestPickableNeedsTwoLaunchableModels(t *testing.T) {
	one := Engine{Name: "claude", Models: []Model{{ID: "a", Tier: 4}}}
	two := Engine{Name: "claude", Models: []Model{{ID: "a", Tier: 4}, {ID: "b", Tier: 3}}}
	gone := Engine{Name: "claude", Models: []Model{{ID: "a", Tier: 4}, {ID: "b", Tier: 3, Unavailable: "needs update"}}}
	off := two
	off.Disabled = "not installed"
	for _, tc := range []struct {
		name string
		e    Engine
		want bool
	}{{"none", Engine{Name: "claude"}, false}, {"one", one, false}, {"two", two, true}, {"one launchable", gone, false}, {"disabled", off, false}} {
		if got := Pickable(tc.e); got != tc.want {
			t.Fatalf("%s: got %v", tc.name, got)
		}
	}
}

func pickCatalog() *config.ModelCatalog {
	return &config.ModelCatalog{DefaultModel: "claude-opus-5-5", Models: []config.ModelCatalogEntry{
		{Model: "claude-opus-5-5", Tier: 4, Efforts: []string{"low", "high"}, DefaultEffort: strp("high")},
		{Model: "claude-sonnet-5-5", Tier: 3, Efforts: []string{"low", "high"}, DefaultEffort: strp("low")},
	}}
}

// The model Enter starts without moving is today's launch: the last preset's
// model, or the fleet default when there is none.
func TestPickerPreselectsTheLastPresetOrTheFleetDefault(t *testing.T) {
	cfg := signed([]string{"claude", "codex"}, pickCatalog())
	for _, tc := range []struct {
		name string
		last *Selection
		want string
	}{
		{"none", nil, "claude-opus-5-5"},
		{"last preset", &Selection{Engine: "claude", Model: "claude-sonnet-5-5", Effort: "high"}, "claude-sonnet-5-5"},
		{"last preset of another engine", &Selection{Engine: "codex", Model: "gpt-6-astra"}, "claude-opus-5-5"},
	} {
		engines := Discover(Sources{Load: func(string) (*config.Config, error) { return cfg, nil }, Version: func(string) string { return "9.0.0" }, Last: tc.last, Only: "claude"})
		if len(engines) != 1 || engines[0].Name != "claude" {
			t.Fatalf("%s: Only must limit discovery, got %+v", tc.name, engines)
		}
		p := newPicker(engines, tc.last, terminalui.Caps{})
		if p.stage != stageModels {
			t.Fatalf("%s: one engine opens on the model cross; engine %+v", tc.name, engines[0])
		}
		press(t, p, "enter")
		if p.result == nil || p.result.Model != tc.want || p.result.Engine != "claude" {
			t.Fatalf("%s: enter started %+v, want %s", tc.name, p.result, tc.want)
		}
	}
}

func TestPickerEscCancelsWithoutAResult(t *testing.T) {
	engines := Discover(Sources{Load: func(string) (*config.Config, error) { return signed([]string{"claude"}, pickCatalog()), nil }, Version: func(string) string { return "9.0.0" }, Only: "claude"})
	p := newPicker(engines, nil, terminalui.Caps{})
	press(t, p, "esc")
	if !p.cancelled || p.result != nil {
		t.Fatalf("esc: cancelled=%v result=%v", p.cancelled, p.result)
	}
}
