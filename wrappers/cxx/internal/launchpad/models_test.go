package launchpad

import (
	"fmt"
	"reflect"
	"strings"
	"testing"

	"time"

	tea "charm.land/bubbletea/v2"
	"github.com/charmbracelet/x/ansi"

	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/accountpool"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/config"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/terminalui"
)

// The single-engine model cross (docs/terminal-design.md §8).

var crossEfforts = []string{"low", "medium", "high", "xhigh"}

func tiered(id string, tier int) Model {
	return Model{ID: id, Tier: tier, Efforts: crossEfforts, DefaultEffort: "medium"}
}

// claudeFleet is the shape of the signed Claude catalog without a
// latest-only policy: sorted by tier, newest first within a tier.
func claudeFleet() Engine {
	ids := []struct {
		id   string
		tier int
	}{
		{"claude-fable-5-2", 5}, {"claude-fable-5-1", 5}, {"claude-fable-5", 5},
		{"claude-opus-5-5", 4}, {"claude-opus-5", 4}, {"claude-opus-4-8", 4},
		{"claude-sonnet-5-5", 3}, {"claude-sonnet-5", 3}, {"claude-sonnet-4-6", 3},
		{"claude-haiku-5-5", 1}, {"claude-haiku-4-5-20251001", 1},
	}
	e := Engine{Name: config.EngineClaude, Model: "claude-opus-5-5", Effort: "high"}
	for _, m := range ids {
		e.Models = append(e.Models, tiered(m.id, m.tier))
	}
	e.Models[len(e.Models)-1].Efforts = nil // Haiku 4.5 has no effort control
	return e
}

// crossIDs names the model in each slot as ↑, →, ←, ↓ ("" for empty).
func crossIDs(models []Model, slots [4]int) [4]string {
	var out [4]string
	for i, slot := range []int{3, 1, 0, 2} {
		if slots[slot] >= 0 {
			out[i] = models[slots[slot]].ID
		}
	}
	return out
}

func indexOf(models []Model, id string) int {
	for i, m := range models {
		if m.ID == id {
			return i
		}
	}
	return -1
}

// The owner's example: Fable on top, Opus right, Sonnet left, Haiku at the
// bottom, from a catalog that lists three versions of each family.
func TestModelCrossPlacesOneModelPerTier(t *testing.T) {
	e := claudeFleet()
	slots, ok := modelCross(e.Name, e.Models, indexOf(e.Models, e.Model))
	want := [4]string{"claude-fable-5-2", "claude-opus-5-5", "claude-sonnet-5-5", "claude-haiku-5-5"}
	if !ok || crossIDs(e.Models, slots) != want {
		t.Fatalf("cross = %v (ok %v), want ↑→←↓ %v", crossIDs(e.Models, slots), ok, want)
	}
}

// The model enter launches without moving is always on the cross: it
// represents its own tier, even when it is not that tier's newest model.
func TestModelCrossKeepsTheStartModel(t *testing.T) {
	e := claudeFleet()
	slots, ok := modelCross(e.Name, e.Models, indexOf(e.Models, "claude-opus-4-8"))
	want := [4]string{"claude-fable-5-2", "claude-opus-4-8", "claude-sonnet-5-5", "claude-haiku-5-5"}
	if !ok || crossIDs(e.Models, slots) != want {
		t.Fatalf("cross = %v, want %v", crossIDs(e.Models, slots), want)
	}
}

func TestModelCrossFillsByRank(t *testing.T) {
	cases := []struct {
		name   string
		models []Model
		anchor string
		want   [4]string
	}{
		{"two", []Model{tiered("a", 4), tiered("b", 2)}, "b", [4]string{"a", "b", "", ""}},
		{"three", []Model{tiered("a", 5), tiered("b", 3), tiered("c", 1)}, "a", [4]string{"a", "b", "c", ""}},
		// Grok: two tiers over four models; the tied tier fills by catalog order.
		{"tied", []Model{tiered("grok-4.7", 2), tiered("grok-4.7-build-fast", 2), tiered("grok-4.6", 2), tiered("grok-4.5", 1)}, "grok-4.6",
			[4]string{"grok-4.7", "grok-4.7-build-fast", "grok-4.6", "grok-4.5"}},
		// Five tiers: the four highest.
		{"five tiers", []Model{tiered("t5", 5), tiered("t4", 4), tiered("t3", 3), tiered("t2", 2), tiered("t1", 1)}, "t4",
			[4]string{"t5", "t4", "t3", "t2"}},
		// ... unless the start model is in the fifth: it takes the lowest slot.
		{"five tiers, start lowest", []Model{tiered("t5", 5), tiered("t4", 4), tiered("t3", 3), tiered("t2", 2), tiered("t1", 1)}, "t1",
			[4]string{"t5", "t4", "t3", "t1"}},
		// Six models in two tiers: the four highest-ranked.
		{"many", []Model{tiered("a", 3), tiered("b", 3), tiered("c", 3), tiered("d", 3), tiered("e", 2), tiered("f", 2)}, "a",
			[4]string{"a", "b", "c", "e"}},
		// An unavailable or unranked model never takes a slot.
		{"skips unavailable", []Model{tiered("a", 5), {ID: "b", Tier: 4, Unavailable: "needs a newer CLI"}, tiered("c", 3), {ID: "d"}}, "a",
			[4]string{"a", "c", "", ""}},
	}
	for _, tc := range cases {
		slots, ok := modelCross("", tc.models, indexOf(tc.models, tc.anchor))
		if !ok || crossIDs(tc.models, slots) != tc.want {
			t.Fatalf("%s: cross = %v (ok %v), want %v", tc.name, crossIDs(tc.models, slots), ok, tc.want)
		}
	}
}

// No tiers (a config from an older server), one ranked model, or a start
// model the cross cannot hold: today's single model card.
func TestModelCrossNeedsARankedCatalog(t *testing.T) {
	cases := []struct {
		name   string
		models []Model
		anchor int
	}{
		{"no catalog tiers", []Model{{ID: "a", Efforts: crossEfforts}, {ID: "b", Efforts: crossEfforts}}, 0},
		{"one model", []Model{tiered("a", 5)}, 0},
		{"one ranked", []Model{tiered("a", 5), {ID: "b"}}, 0},
		{"no model id", []Model{{Tier: 4}, tiered("b", 3)}, 0},
		{"start unavailable", []Model{tiered("a", 5), tiered("b", 3), {ID: "c", Tier: 4, Unavailable: "x"}}, 2},
		{"start unranked", []Model{tiered("a", 5), tiered("b", 3), {ID: "c"}}, 2},
		{"tier out of range", []Model{tiered("a", 9), tiered("b", 0)}, 0},
	}
	for _, tc := range cases {
		if _, ok := modelCross("", tc.models, tc.anchor); ok {
			t.Fatalf("%s: the cross applies", tc.name)
		}
		p := newPicker([]Engine{{Name: "codex", Models: tc.models, Model: tc.models[tc.anchor].ID}}, nil, terminalui.Caps{})
		if p.stage != stageGrid {
			t.Fatalf("%s: stage %v, want the single model card", tc.name, p.stage)
		}
	}
	// Only a single-engine host gets the model cross.
	if p := newPicker([]Engine{claudeFleet(), codexEngine()}, nil, terminalui.Caps{}); p.stage != stageHub {
		t.Fatalf("two engines open stage %v, want the compass", p.stage)
	}
	disabled := claudeFleet()
	disabled.Disabled = "not installed"
	if p := newPicker([]Engine{disabled}, nil, terminalui.Caps{}); p.stage != stageGrid {
		t.Fatalf("a disabled engine opens stage %v, want its card", p.stage)
	}
}

// Enter without moving launches the start pair, exactly as before.
func TestModelCrossEnterKeepsTheStartChoice(t *testing.T) {
	p := newPicker([]Engine{claudeFleet()}, nil, terminalui.Caps{})
	if p.stage != stageModels {
		t.Fatalf("stage = %v, want the model cross", p.stage)
	}
	press(t, p, "enter")
	if p.result == nil || *p.result != (Selection{Engine: "claude", Model: "claude-opus-5-5", Effort: "high"}) {
		t.Fatalf("result = %+v", p.result)
	}
	if args := NativeArgs(*p.result); !reflect.DeepEqual(args, []string{"--model", "claude-opus-5-5", "--effort", "high"}) {
		t.Fatalf("argv = %q", args)
	}
}

// Each arrow selects the model in its slot; enter launches it with its own
// default effort; c continues with it.
func TestModelCrossArrowsSelectAndEnterLaunches(t *testing.T) {
	cases := []struct{ key, model, effort string }{
		{"up", "claude-fable-5-2", "medium"}, {"right", "claude-opus-5-5", "high"},
		{"left", "claude-sonnet-5-5", "medium"}, {"down", "claude-haiku-5-5", "medium"},
		{"k", "claude-fable-5-2", "medium"}, {"h", "claude-sonnet-5-5", "medium"},
	}
	for _, tc := range cases {
		p := newPicker([]Engine{claudeFleet()}, nil, terminalui.Caps{})
		press(t, p, tc.key)
		if p.result != nil || p.cancelled {
			t.Fatalf("%s launched or quit: an arrow only selects", tc.key)
		}
		press(t, p, "enter")
		if p.result == nil || p.result.Model != tc.model || p.result.Effort != tc.effort || p.result.Mode != ModeNew {
			t.Fatalf("%s enter: result = %+v, want %s · %s", tc.key, p.result, tc.model, tc.effort)
		}
	}
	p := newPicker([]Engine{claudeFleet()}, nil, terminalui.Caps{})
	press(t, p, "left", "c")
	if p.result == nil || p.result.Model != "claude-sonnet-5-5" || p.result.Mode != ModeContinue {
		t.Fatalf("c: result = %+v", p.result)
	}
	// Moving away and back restores the start model's effort.
	p = newPicker([]Engine{claudeFleet()}, nil, terminalui.Caps{})
	press(t, p, "up", "right", "enter")
	if p.result.Model != "claude-opus-5-5" || p.result.Effort != "high" {
		t.Fatalf("back on the start model: %+v", p.result)
	}
}

// An empty slot ignores its key; esc and q quit, as on a one-engine host before.
func TestModelCrossEmptySlotsAndQuit(t *testing.T) {
	e := Engine{Name: "codex", Model: "gpt-b", Effort: "low", Models: []Model{tiered("gpt-a", 5), tiered("gpt-b", 3)}}
	p := newPicker([]Engine{e}, nil, terminalui.Caps{})
	press(t, p, "left", "down", "enter")
	if p.result == nil || p.result.Model != "gpt-b" {
		t.Fatalf("an empty slot moved the selection: %+v", p.result)
	}
	for _, k := range []string{"esc", "q"} {
		p := newPicker([]Engine{e}, nil, terminalui.Caps{})
		press(t, p, k)
		if !p.cancelled {
			t.Fatalf("%s did not quit the model cross", k)
		}
	}
}

func pressTab(p *picker) { p.Update(tea.KeyPressMsg{Code: tea.KeyTab}) }

// tab opens the full grid on the selection: effort and the models beyond
// the cross. esc comes back to the cross around the model chosen there.
func TestModelCrossTabOpensTheFullGrid(t *testing.T) {
	p := newPicker([]Engine{claudeFleet()}, nil, terminalui.Caps{})
	press(t, p, "left")
	pressTab(p)
	if p.stage != stageGrid || p.current().Models[p.cursors[0].model].ID != "claude-sonnet-5-5" {
		t.Fatalf("tab: stage %v on %s", p.stage, p.current().Models[p.cursors[0].model].ID)
	}
	press(t, p, "right", "esc")
	if p.stage != stageModels {
		t.Fatalf("esc in the grid: stage %v, want the cross", p.stage)
	}
	press(t, p, "enter")
	if p.result.Model != "claude-sonnet-5-5" || p.result.Effort != "high" {
		t.Fatalf("the effort chosen in the grid was lost: %+v", p.result)
	}
	// A model below the cross takes its tier's slot when esc comes back.
	p = newPicker([]Engine{claudeFleet()}, nil, terminalui.Caps{})
	pressTab(p)
	press(t, p, "down") // claude-opus-5
	press(t, p, "esc")
	if got := crossIDs(p.current().Models, p.slots); p.stage != stageModels || got[1] != "claude-opus-5" {
		t.Fatalf("cross after the grid = %v (stage %v)", got, p.stage)
	}
	// A model the cross cannot hold leaves the launchpad, as esc did before.
	e := claudeFleet()
	e.Models = append(e.Models, Model{ID: "claude-next", Unavailable: "claude-next is unavailable"})
	p = newPicker([]Engine{e}, nil, terminalui.Caps{})
	pressTab(p)
	for range e.Models {
		press(t, p, "down")
	}
	if strings.Contains(ansi.Strip(p.navLine()), "esc back") {
		t.Fatalf("the grid offers esc back on a model the cross cannot hold: %q", ansi.Strip(p.navLine()))
	}
	press(t, p, "esc")
	if !p.cancelled {
		t.Fatalf("esc on an unavailable model: stage %v, not cancelled", p.stage)
	}
}

// d saves the selected pair from the cross.
func TestModelCrossSavesTheSelectedPair(t *testing.T) {
	fake := &defaultsFake{}
	p := newPicker([]Engine{claudeFleet()}, nil, terminalui.Caps{})
	p.defaults = fake
	press(t, p, "up")
	cmd := p.saveFleet()
	if cmd == nil {
		t.Fatalf("d does nothing on the cross")
	}
	p.Update(cmd())
	if fake.saved != (Selection{Engine: "claude", Model: "claude-fable-5-2", Effort: "medium"}) {
		t.Fatalf("saved %+v", fake.saved)
	}
}

func crossScreen(v lpVariant, size [2]int, e Engine, fleet *FleetDefault) *picker {
	p := newPicker([]Engine{e}, nil, v.caps)
	p.useProfile(v.profile)
	p.defaults = &defaultsFake{}
	if fleet != nil {
		p.fleet[e.Name] = &fleetState{generation: 1, value: fleet}
	}
	p.Update(tea.WindowSizeMsg{Width: size[0], Height: size[1]})
	return p
}

// Every card where its arrow points, in the cross and in the compact list;
// the selection marked in words or glyphs, not colour alone.
func TestModelCrossDrawsEveryModelWhereItsArrowPoints(t *testing.T) {
	want := []string{"claude-fable-5-2", "claude-sonnet-5-5", "claude-opus-5-5", "claude-haiku-5-5"} // ↑ ← → ↓
	for _, v := range lpVariants() {
		for _, size := range lpSizes[:4] {
			p := crossScreen(v, size, claudeFleet(), &FleetDefault{Engine: "claude", Model: "claude-opus-5-5", Effort: "high"})
			plain := ansi.Strip(p.render())
			lines := strings.Split(plain, "\n")
			row := func(id string) (int, int) {
				for y, line := range lines {
					if trimmed := strings.TrimSpace(line); strings.HasPrefix(trimmed, "★") || strings.HasPrefix(trimmed, "*") {
						continue // the status line names the default, not a slot
					}
					if x := strings.Index(line, id+" "); x >= 0 || strings.HasSuffix(line, id) {
						if x < 0 {
							x = len(line) - len(id)
						}
						return y, ansi.StringWidth(line[:x])
					}
				}
				t.Fatalf("%s %v: %s is not drawn:\n%s", v.name, size, id, plain)
				return -1, -1
			}
			up, _ := row(want[0])
			left, lx := row(want[1])
			right, rx := row(want[2])
			down, _ := row(want[3])
			if up >= left || up >= right || down <= left || down <= right {
				t.Fatalf("%s %v: ↑ %d ← %d → %d ↓ %d out of order:\n%s", v.name, size, up, left, right, down, plain)
			}
			if left == right && lx >= rx {
				t.Fatalf("%s %v: ← is right of →:\n%s", v.name, size, plain)
			}
			selected := lines[right]
			if !strings.Contains(selected, "> ") && !strings.Contains(selected, "▸ ") {
				t.Fatalf("%s %v: the selection has no mark: %q", v.name, size, selected)
			}
			if !strings.Contains(plain, "Tier 5") || !strings.Contains(plain, "Tier 1") {
				t.Fatalf("%s %v: no tier line:\n%s", v.name, size, plain)
			}
		}
	}
}

// One star tells the models apart, on the fleet-default model's card; only
// the effort strip also stars the default's effort. The engine's facts are
// said once, under the cross, never on every card.
func TestModelCrossSaysEngineFactsOnce(t *testing.T) {
	used := 42
	e := claudeFleet()
	e.Weekly = &accountpool.WeeklyUsage{Used: &used, FetchedAt: time.Now().Format(time.RFC3339)}
	for _, v := range lpVariants() {
		for _, size := range [][2]int{{132, 36}, {100, 30}, {80, 24}, {60, 18}} {
			p := crossScreen(v, size, e, &FleetDefault{Engine: "claude", Model: "claude-opus-5-5", Effort: "high"})
			plain := ansi.Strip(p.render())
			if n := strings.Count(plain, "week 42% used"); n != 1 {
				t.Fatalf("%s %v: weekly usage drawn %d times:\n%s", v.name, size, n, plain)
			}
			star := p.glyphs().star
			stars, onStrip := 0, 0
			for _, line := range strings.Split(plain, "\n") {
				if strings.Contains(line, crossEffortLabel+" ") {
					onStrip += strings.Count(line, star)
					continue
				}
				stars += strings.Count(line, star)
			}
			if stars != 1 && !strings.Contains(plain, "fleet default  claude-opus-5-5") || onStrip > 1 {
				t.Fatalf("%s %v: %d stars, %d on the effort strip:\n%s", v.name, size, stars, onStrip, plain)
			}
			if n := strings.Count(plain, "Claude"); n != 1 {
				t.Fatalf("%s %v: the engine is named %d times:\n%s", v.name, size, n, plain)
			}
		}
	}
	// A default off the cross is named below it, with its pair.
	p := crossScreen(lpVariants()[0], [2]int{132, 36}, claudeFleet(), &FleetDefault{Engine: "claude", Model: "claude-opus-5", Effort: "high"})
	if plain := ansi.Strip(p.render()); !strings.Contains(plain, "fleet default  claude-opus-5 · high") {
		t.Fatalf("a default off the cross is not named:\n%s", plain)
	}
}

func TestModelCrossFallsBackToTheListWhereTheCrossDoesNotFit(t *testing.T) {
	for _, tc := range []struct {
		size  [2]int
		cards bool
	}{{[2]int{132, 36}, true}, {[2]int{100, 30}, true}, {[2]int{80, 24}, false}, {[2]int{60, 18}, false}} {
		p := crossScreen(lpVariants()[0], tc.size, claudeFleet(), nil)
		plain := ansi.Strip(p.render())
		if got := strings.Contains(plain, "╭"); got != tc.cards {
			t.Fatalf("%v: cards drawn %v, want %v:\n%s", tc.size, got, tc.cards, plain)
		}
		if open, shut := strings.Count(plain, "╭"), strings.Count(plain, "╰"); open != shut {
			t.Fatalf("%v: a card is cut off:\n%s", tc.size, plain)
		}
	}
	// Three models fit the cross at 80x24.
	e := claudeFleet()
	e.Models = []Model{e.Models[0], e.Models[3], e.Models[6]} // Fable, Opus, Sonnet
	p := crossScreen(lpVariants()[0], [2]int{80, 24}, e, nil)
	if plain := ansi.Strip(p.render()); !strings.Contains(plain, "╭") {
		t.Fatalf("three models fell back to the list at 80x24:\n%s", plain)
	}
}

// Degraded modes keep the meaning: ASCII has no Unicode, minimal no ANSI.
func TestModelCrossDegradedModes(t *testing.T) {
	for _, v := range lpVariants()[3:] {
		for _, size := range lpSizes {
			p := crossScreen(v, size, claudeFleet(), &FleetDefault{Engine: "claude", Model: "claude-opus-5-5", Effort: "high"})
			out := p.render()
			if strings.Contains(out, "\x1b") {
				t.Fatalf("%s %v: ANSI without colour", v.name, size)
			}
			if !v.caps.UTF8 && !isASCII(ansi.Strip(out)) {
				t.Fatalf("%s %v: non-ASCII output:\n%s", v.name, size, out)
			}
		}
	}
}

func isASCII(s string) bool {
	for _, r := range s {
		if r > 127 {
			return false
		}
	}
	return true
}

// Reduced motion: the cross opens still and never ticks.
func TestModelCrossHonoursReducedMotion(t *testing.T) {
	t.Setenv("CXX_REDUCED_MOTION", "1")
	caps := lpVariants()[0].caps
	p := newPicker([]Engine{claudeFleet()}, nil, caps)
	if p.animate || p.Init() != nil {
		t.Fatalf("reduced motion animates the cross")
	}
	pressTab(p)
	if p.moving() {
		t.Fatalf("reduced motion animates the grid")
	}
	t.Setenv("CXX_REDUCED_MOTION", "")
	p = newPicker([]Engine{claudeFleet()}, nil, caps)
	if p.moving() {
		t.Fatalf("the cross opens with motion")
	}
}

// Engine parity: every engine's tiered menu gets the cross.
func TestModelCrossForEveryEngine(t *testing.T) {
	for _, name := range []string{config.EngineCodex, config.EngineClaude, config.EngineGrok, config.EngineKimi} {
		e := Engine{Name: name, Models: []Model{tiered(name+"-a", 3), tiered(name+"-b", 2)}, Model: name + "-a"}
		p := newPicker([]Engine{e}, nil, terminalui.Caps{})
		press(t, p, "right", "enter")
		if p.stage != stageModels || p.result == nil || p.result.Model != name+"-b" {
			t.Fatalf("%s: stage %v result %+v", name, p.stage, p.result)
		}
	}
}

// The tiers come from the signed catalog: a config that carries them opens
// the cross, one from an older server (no tiers) keeps the single card.
func TestModelCrossReadsTiersFromTheSignedCatalog(t *testing.T) {
	medium := "medium"
	entries := func(tiers bool) []config.ModelCatalogEntry {
		out := []config.ModelCatalogEntry{
			{Model: "gpt-6.3-astra", Tier: 5}, {Model: "gpt-6.2-sol", Tier: 3},
			{Model: "gpt-6-terra", Tier: 2}, {Model: "gpt-6-luna", Tier: 1},
		}
		for i := range out {
			out[i].Efforts, out[i].DefaultEffort = crossEfforts, &medium
			if !tiers {
				out[i].Tier = 0
			}
		}
		return out
	}
	for _, tiers := range []bool{true, false} {
		cfg := signed([]string{"codex"}, &config.ModelCatalog{DefaultModel: "gpt-6.2-sol", Models: entries(tiers)})
		engines := Discover(Sources{Load: func(string) (*config.Config, error) { return cfg, nil }})
		if len(engines) != 1 {
			t.Fatalf("discovered %d engines", len(engines))
		}
		p := newPicker(engines, nil, terminalui.Caps{})
		want := stageGrid
		if tiers {
			want = stageModels
			if got := crossIDs(engines[0].Models, p.slots); got != [4]string{"gpt-6.3-astra", "gpt-6.2-sol", "gpt-6-terra", "gpt-6-luna"} {
				t.Fatalf("cross = %v", got)
			}
		}
		if p.stage != want {
			t.Fatalf("tiers=%v: stage %v, want %v", tiers, p.stage, want)
		}
	}
}

// The cross as a plain-text screen at two sizes and in minimal mode.
func TestModelCrossGolden(t *testing.T) {
	variants := lpVariants()
	fleet := &FleetDefault{Engine: "claude", Model: "claude-opus-5-5", Effort: "high"}
	var b strings.Builder
	for _, c := range []struct {
		v    lpVariant
		size [2]int
	}{{variants[0], [2]int{100, 30}}, {variants[0], [2]int{80, 24}}, {variants[4], [2]int{80, 24}}} {
		p := crossScreen(c.v, c.size, claudeFleet(), fleet)
		fmt.Fprintf(&b, "== %s %dx%d ==\n%s\n", c.v.name, c.size[0], c.size[1], ansi.Strip(p.render()))
	}
	assertEngineFactsGolden(t, "model_cross.golden", b.String())
}

// effortLineOf is the cross's effort strip as drawn, and its column.
func effortLineOf(t *testing.T, p *picker) (string, int) {
	t.Helper()
	for _, line := range strings.Split(ansi.Strip(p.render()), "\n") {
		if at := strings.Index(line, crossEffortLabel+" "); at >= 0 {
			return strings.TrimSpace(line), ansi.StringWidth(line[:at])
		}
	}
	t.Fatalf("no effort strip:\n%s", ansi.Strip(p.render()))
	return "", 0
}

// + and - set the effort on the cross itself: they stop at both ends, never
// launch, and the launch carries the value.
func TestModelCrossPlusAndMinusSetTheEffort(t *testing.T) {
	cases := []struct {
		keys   []string
		effort string
	}{
		{[]string{"+"}, "xhigh"}, {[]string{"="}, "xhigh"}, {[]string{"+", "+", "+"}, "xhigh"},
		{[]string{"-"}, "medium"}, {[]string{"-", "-", "-", "-"}, "low"}, {[]string{"-", "-", "-", "+"}, "medium"},
	}
	for _, tc := range cases {
		p := newPicker([]Engine{claudeFleet()}, nil, terminalui.Caps{})
		press(t, p, tc.keys...)
		if p.result != nil || p.cancelled || p.stage != stageModels || p.moving() {
			t.Fatalf("%v: stage %v, result %+v, moving %v: the keys only set the effort", tc.keys, p.stage, p.result, p.moving())
		}
		press(t, p, "enter")
		want := []string{"--model", "claude-opus-5-5", "--effort", tc.effort}
		if args := NativeArgs(*p.result); !reflect.DeepEqual(args, want) {
			t.Fatalf("%v: argv = %q, want %q", tc.keys, args, want)
		}
	}
}

// Each model keeps the effort set for it, across the arrows and the full
// grid; a model without the setting ignores the keys and says so.
func TestModelCrossEffortStaysWithItsModel(t *testing.T) {
	p := newPicker([]Engine{claudeFleet()}, nil, terminalui.Caps{})
	press(t, p, "+", "up", "-", "right", "enter")
	if p.result.Model != "claude-opus-5-5" || p.result.Effort != "xhigh" {
		t.Fatalf("start model: result = %+v, want xhigh", p.result)
	}
	p = newPicker([]Engine{claudeFleet()}, nil, terminalui.Caps{})
	press(t, p, "up", "-", "right", "up")
	pressTab(p)
	press(t, p, "esc", "enter")
	if p.result.Model != "claude-fable-5-2" || p.result.Effort != "low" {
		t.Fatalf("after the grid: result = %+v, want claude-fable-5-2 low", p.result)
	}
	e := claudeFleet()
	e.Models[indexOf(e.Models, "claude-haiku-5-5")].Efforts = nil
	p = newPicker([]Engine{e}, nil, terminalui.Caps{})
	p.Update(tea.WindowSizeMsg{Width: 100, Height: 30})
	press(t, p, "down", "+", "-")
	if line, _ := effortLineOf(t, p); line != "Effort  no effort setting" {
		t.Fatalf("strip = %q", line)
	}
	if strings.Contains(p.navLine(), "effort") {
		t.Fatalf("effort keys offered without a choice: %q", p.navLine())
	}
	press(t, p, "enter")
	if p.result.Model != "claude-haiku-5-5" || p.result.Effort != "" {
		t.Fatalf("no effort setting: result = %+v", p.result)
	}
}

// A strip too wide for the terminal scrolls; its marker keeps clear of the
// label and the choice stays on screen.
func TestModelCrossEffortStripScrolls(t *testing.T) {
	e := claudeFleet()
	opus := indexOf(e.Models, e.Model)
	e.Models[opus].Efforts = append(append([]string(nil), crossEfforts...), "max")
	for _, v := range lpVariants() {
		p := crossScreen(v, [2]int{40, 12}, e, &FleetDefault{Engine: "claude", Model: "claude-opus-5-5", Effort: "high"})
		press(t, p, "+", "+")
		if line, _ := effortLineOf(t, p); !strings.HasPrefix(line, "Effort < ") || !strings.Contains(line, "[max]") {
			t.Fatalf("%s: strip = %q", v.name, line)
		}
	}
}

// A cross on which no model has the setting says so in full.
func TestModelCrossWithoutAnyEffortSetting(t *testing.T) {
	e := claudeFleet()
	for i := range e.Models {
		e.Models[i].Efforts, e.Models[i].DefaultEffort = nil, ""
	}
	e.Effort = ""
	p := crossScreen(lpVariants()[0], [2]int{100, 30}, e, nil)
	if line, _ := effortLineOf(t, p); line != "Effort  no effort setting" {
		t.Fatalf("strip = %q", line)
	}
}

// d saves the pair on screen; a session-only effort stays unsaved, as in the
// full grid.
func TestModelCrossEffortAndFleetDefault(t *testing.T) {
	p := newPicker([]Engine{claudeFleet()}, nil, terminalui.Caps{})
	f := &defaultsFake{}
	p.defaults = f
	press(t, p, "+")
	_, cmd := p.key("d")
	if cmd == nil {
		t.Fatal("d did not save")
	}
	p.Update(cmd())
	if f.saved.Model != "claude-opus-5-5" || f.saved.Effort != "xhigh" {
		t.Fatalf("saved = %+v, want claude-opus-5-5 xhigh", f.saved)
	}

	e := claudeFleet()
	opus := indexOf(e.Models, e.Model)
	e.Models[opus].Efforts = append(append([]string(nil), crossEfforts...), "max")
	e.Models[opus].SessionEfforts = []string{"max"}
	p = newPicker([]Engine{e}, nil, terminalui.Caps{})
	f = &defaultsFake{}
	p.defaults = f
	press(t, p, "+", "+")
	if _, cmd := p.key("d"); cmd != nil || f.sets != 0 || !strings.Contains(p.notice, "session-only") {
		t.Fatalf("max was saved: sets %d, notice %q", f.sets, p.notice)
	}
	press(t, p, "enter")
	if p.result.Effort != "max" {
		t.Fatalf("result = %+v, want max for this session", p.result)
	}
}

// The strip is on every layout of the cross, follows the keys, and keeps its
// column while the selection moves.
func TestModelCrossEffortStripOnEveryLayout(t *testing.T) {
	fleet := &FleetDefault{Engine: "claude", Model: "claude-opus-5-5", Effort: "high"}
	for _, v := range lpVariants() {
		for _, size := range [][2]int{{132, 36}, {100, 30}, {80, 24}, {60, 18}, {60, 10}} {
			p := crossScreen(v, size, claudeFleet(), fleet)
			star := p.glyphs().star
			line, column := effortLineOf(t, p)
			if !strings.Contains(line, "[high]"+star) {
				t.Fatalf("%s %v: strip = %q", v.name, size, line)
			}
			press(t, p, "-")
			if line, _ = effortLineOf(t, p); !strings.Contains(line, "[medium]") || !strings.Contains(line, "high"+star) {
				t.Fatalf("%s %v after -: strip = %q", v.name, size, line)
			}
			press(t, p, "up")
			if line, moved := effortLineOf(t, p); moved != column || !strings.Contains(line, "[medium]") || strings.Contains(line, star) {
				t.Fatalf("%s %v after up: column %d want %d, strip = %q", v.name, size, moved, column, line)
			}
		}
	}
}
