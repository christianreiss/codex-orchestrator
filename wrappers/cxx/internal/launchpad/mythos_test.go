package launchpad

import (
	"fmt"
	"strings"
	"testing"
	"time"
	"unicode"

	"github.com/charmbracelet/colorprofile"
	"github.com/charmbracelet/x/ansi"

	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/config"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/terminalui"
)

// Claude Mythos on the launchpad (docs/terminal-design.md §8, mythos.go).

// mythosFleet is claudeFleet while the fleet has Mythos access: the signed
// catalog then lists the Mythos models right after Fable's, as the registry
// does. The start model is Opus 5.5.
func mythosFleet() Engine {
	e := claudeFleet()
	var models []Model
	for _, m := range e.Models {
		models = append(models, m)
		if m.ID == "claude-fable-5" {
			models = append(models, tiered("claude-mythos-5-2", 5), tiered("claude-mythos-5-1", 5), tiered("claude-mythos-5", 5))
		}
	}
	e.Models = models
	return e
}

func TestIsMythosModelMirrorsTheServer(t *testing.T) {
	for _, tc := range []struct {
		engine, id string
		want       bool
	}{
		{config.EngineClaude, "claude-mythos-5-2", true},
		{config.EngineClaude, "claude-mythos-5", true},
		{config.EngineClaude, "claude-mythos-5-2[1m]", true},
		{config.EngineClaude, "us.anthropic.claude-mythos-5", true},
		{config.EngineClaude, "Mythos", true},
		{config.EngineClaude, "claude-fable-5-2", false},
		{config.EngineClaude, "claude-mythosx-5", false},
		{config.EngineClaude, "mythos_beta", false},
		{config.EngineClaude, "", false},
		{config.EngineCodex, "mythos", false},
		{config.EngineGrok, "grok-mythos-1", false},
		{config.EngineKimi, "kimi-code/mythos", false},
	} {
		if got := isMythosModel(tc.engine, tc.id); got != tc.want {
			t.Errorf("isMythosModel(%q, %q) = %v, want %v", tc.engine, tc.id, got, tc.want)
		}
	}
}

// With Mythos in the catalog, the newest Mythos takes the place the newest
// Fable took; every other slot stays where it was.
func TestModelCrossMythosTakesFablesPlace(t *testing.T) {
	e := mythosFleet()
	slots, ok := modelCross(e.Name, e.Models, indexOf(e.Models, e.Model))
	want := [4]string{"claude-mythos-5-2", "claude-opus-5-5", "claude-sonnet-5-5", "claude-haiku-5-5"}
	if !ok || crossIDs(e.Models, slots) != want {
		t.Fatalf("cross = %v (ok %v), want ↑→←↓ %v", crossIDs(e.Models, slots), ok, want)
	}
}

// Without a launchable Mythos, Fable keeps its place: no Mythos in the
// catalog, Mythos the native CLI cannot run yet, or an id that only reads
// "mythos" on another engine.
func TestModelCrossFableKeepsItsPlaceWithoutMythos(t *testing.T) {
	fable := [4]string{"claude-fable-5-2", "claude-opus-5-5", "claude-sonnet-5-5", "claude-haiku-5-5"}
	e := claudeFleet()
	if slots, ok := modelCross(e.Name, e.Models, indexOf(e.Models, e.Model)); !ok || crossIDs(e.Models, slots) != fable {
		t.Fatalf("no Mythos: cross = %v, want %v", crossIDs(e.Models, slots), fable)
	}
	e = mythosFleet()
	for i := range e.Models {
		if isMythosModel(e.Name, e.Models[i].ID) {
			e.Models[i].Unavailable = "claude-mythos needs Claude Code 2.1.347 or newer"
		}
	}
	if slots, ok := modelCross(e.Name, e.Models, indexOf(e.Models, e.Model)); !ok || crossIDs(e.Models, slots) != fable {
		t.Fatalf("Mythos unavailable: cross = %v, want %v", crossIDs(e.Models, slots), fable)
	}
	other := []Model{tiered("gpt-7", 5), tiered("gpt-7-mythos", 5), tiered("gpt-7-mini", 3)}
	if slots, ok := modelCross(config.EngineCodex, other, 2); !ok || crossIDs(other, slots) != [4]string{"gpt-7", "gpt-7-mythos", "gpt-7-mini", ""} {
		t.Fatalf("codex: cross = %v, want catalog order", crossIDs(other, slots))
	}
}

// The start model stands for its own tier, Mythos or not: a start on Fable
// keeps Fable on ↑ (Mythos is then one tab away, in the grid), a start on an
// older Mythos shows that one.
func TestModelCrossStartModelKeepsTheMythosTier(t *testing.T) {
	e := mythosFleet()
	for anchor, want := range map[string][4]string{
		"claude-fable-5-2":  {"claude-fable-5-2", "claude-opus-5-5", "claude-sonnet-5-5", "claude-haiku-5-5"},
		"claude-fable-5-1":  {"claude-fable-5-1", "claude-opus-5-5", "claude-sonnet-5-5", "claude-haiku-5-5"},
		"claude-mythos-5-1": {"claude-mythos-5-1", "claude-opus-5-5", "claude-sonnet-5-5", "claude-haiku-5-5"},
		"claude-haiku-5-5":  {"claude-mythos-5-2", "claude-opus-5-5", "claude-sonnet-5-5", "claude-haiku-5-5"},
	} {
		slots, ok := modelCross(e.Name, e.Models, indexOf(e.Models, anchor))
		if !ok || crossIDs(e.Models, slots) != want {
			t.Fatalf("start %s: cross = %v, want %v", anchor, crossIDs(e.Models, slots), want)
		}
	}
}

// With fewer than four tiers the free slots fill by rank, and Mythos ranks
// ahead of Fable there too, so Fable never lands above Mythos.
func TestModelCrossMythosRanksAheadWhenSlotsFill(t *testing.T) {
	models := []Model{
		tiered("claude-fable-5-2", 5), tiered("claude-fable-5-1", 5),
		tiered("claude-mythos-5-2", 5), tiered("claude-mythos-5-1", 5),
		tiered("claude-opus-5-5", 4), tiered("claude-sonnet-5-5", 3),
	}
	for anchor, want := range map[string][4]string{
		"claude-opus-5-5":  {"claude-mythos-5-2", "claude-mythos-5-1", "claude-opus-5-5", "claude-sonnet-5-5"},
		"claude-fable-5-2": {"claude-mythos-5-2", "claude-fable-5-2", "claude-opus-5-5", "claude-sonnet-5-5"},
	} {
		slots, ok := modelCross(config.EngineClaude, models, indexOf(models, anchor))
		if !ok || crossIDs(models, slots) != want {
			t.Fatalf("start %s: cross = %v, want %v", anchor, crossIDs(models, slots), want)
		}
	}
}

// A fleet default on Fable while Mythos holds ↑: Fable has no cloud, so the
// facts row names the default pair, once.
func TestCloudsMythosOnTopFleetDefaultOnFable(t *testing.T) {
	t.Setenv("CXX_REDUCED_MOTION", "")
	p := cloudPicker(t, mythosFleet(), [2]int{100, 30})
	setDefault(p, "claude-fable-5-2", "")
	if id := p.current().Models[p.slots[3]].ID; id != "claude-mythos-5-2" {
		t.Fatalf("↑ holds %s, want claude-mythos-5-2", id)
	}
	if place, _ := p.cloudDefaultPlace(); place != defaultInFacts {
		t.Fatalf("default place %v, want the facts row", place)
	}
	lines := stageText(p)
	body := strings.Join(lines, "\n")
	if strings.Count(body, "claude-fable-5-2") != 1 || !strings.Contains(lines[len(lines)-1], "fleet default  claude-fable-5-2") {
		t.Fatalf("the default is not named once on the facts row:\n%s", body)
	}
	if !strings.Contains(body, "M Y T H O S  5.2") {
		t.Fatalf("the Mythos cloud is not drawn:\n%s", body)
	}
}

// The storm's name is the name: same text, so the same width, in every style;
// bold, blood red and readable on the canvas at every flash.
func TestMythosNameIsTheNameInBloodRed(t *testing.T) {
	caps := terminalui.Caps{IsTTY: true, UTF8: true, Palette: terminalui.RichPalette(colorprofile.TrueColor)}
	p := newPicker([]Engine{mythosFleet()}, nil, caps)
	p.useProfile(colorprofile.TrueColor)
	title := modelTitles(idsOf("claude-mythos-5-2", "claude-opus-5-5"))[0]
	for _, open := range []bool{false, true} {
		for _, tier := range []nameTier{nameSpaced, namePlain, nameRaw} {
			for _, flash := range []float64{0, 0.15, 0.75, 1} {
				name := p.stormName(title, tier, open, flash)
				if got := ansi.Strip(name); got != title.name(tier) {
					t.Fatalf("open=%v tier %d flash %.2f: %q, want %q", open, tier, flash, got, title.name(tier))
				}
				for _, row := range lpReplay(name, terminalui.RGB{R: 255, G: 255, B: 255}, nebCanvas) {
					for x, cell := range row {
						r := []rune(cell.glyph)
						if len(r) == 0 || !unicode.IsLetter(r[0]) {
							continue
						}
						if c := lpContrast(cell.fg, nebCanvas); c < 4.5 {
							t.Fatalf("open=%v tier %d flash %.2f: %q at %d is %.2f:1 on the canvas", open, tier, flash, cell.glyph, x, c)
						}
						if flash == 0 && (cell.fg.R < 230 || cell.fg.G > 110) {
							t.Fatalf("open=%v tier %d: %q is %v, not blood red", open, tier, cell.glyph, cell.fg)
						}
					}
				}
				if p.caps.Palette.Bold == "" || !strings.Contains(name, p.caps.Palette.Bold) {
					t.Fatalf("open=%v tier %d: the storm's name is not bold: %q", open, tier, name)
				}
			}
		}
	}
}

// The storm is dark: its core is darker than the sky and its rim crimson,
// while a soft cloud beside it is lighter than the sky.
func TestMythosCloudIsAStorm(t *testing.T) {
	t.Setenv("CXX_REDUCED_MOTION", "")
	for _, size := range cloudSizes {
		p := cloudPicker(t, mythosFleet(), size)
		st := p.stageGeometry()
		g := p.cloudGeometry(st)
		fr := p.composeNebula()
		sum := func(c rgb) float64 { return c.R + c.G + c.B }
		y := st.y0 + g.nameY[3]
		mid := st.x0 + g.x0 + g.w/2
		core, _ := fr.f.at(mid, y)
		if sum(core) >= sum(nebCanvas) {
			t.Fatalf("%v: the storm's core %v is not darker than the sky %v", size, core, nebCanvas)
		}
		crimson := false
		for x := mid; x < st.x0+st.w && !crimson; x++ {
			c, _ := fr.f.at(x, y)
			crimson = c.R > nebCanvas.R+20 && c.R > 2*c.G && c.R > 1.5*c.B
		}
		if !crimson {
			t.Fatalf("%v: no crimson rim right of the storm's core", size)
		}
		// Opus on → is a soft cloud: lighter than the sky behind its name.
		ox := st.x0 + g.x0 + g.w - g.pad - p.titles[p.slots[1]].width(g.tier)/2 - cloudStarWidth
		if soft, _ := fr.f.at(ox, st.y0+g.nameY[1]); sum(soft) <= sum(nebCanvas) {
			t.Fatalf("%v: the soft cloud %v is not lighter than the sky", size, soft)
		}
	}
}

// strikeAt is the first moment from `from` on at which the lightning is at
// least level bright.
func strikeAt(t *testing.T, p *picker, from, level float64) float64 {
	t.Helper()
	for s := from; s < from+120; s += 1.0 / 240 {
		if f, _ := p.lightning(s); f >= level {
			return s
		}
	}
	t.Fatalf("no lightning at %.2f or brighter within two minutes of %.1f s", level, from)
	return 0
}

// Lightning is rare and brief: no flash at all without animation, never more
// than two flashes in any second, strikes seconds apart, and still there.
func TestMythosLightningIsRareAndBrief(t *testing.T) {
	t.Setenv("CXX_REDUCED_MOTION", "")
	p := newPicker([]Engine{mythosFleet()}, nil, terminalui.Caps{IsTTY: true, UTF8: true, Palette: terminalui.RichPalette(colorprofile.TrueColor)})
	if !p.animate {
		t.Fatal("setup: no animation")
	}
	const step = 1.0 / 240
	var onsets []float64
	prev := 0.0
	for s := 0.0; s < 900; s += step {
		f, _ := p.lightning(s)
		if f >= 0.5 && prev < 0.5 {
			onsets = append(onsets, s)
		}
		prev = f
	}
	if len(onsets) < 120 {
		t.Fatalf("%d flashes in 15 minutes: the storm hardly strikes", len(onsets))
	}
	for i := range onsets {
		n := 0
		for j := i; j < len(onsets) && onsets[j] < onsets[i]+1; j++ {
			n++
		}
		if n > 2 {
			t.Fatalf("%d flashes within one second from %.2f s", n, onsets[i])
		}
	}
	// A strike is two flashes; the next strike is seconds away.
	for i := 2; i < len(onsets); i += 2 {
		if gap := onsets[i] - onsets[i-1]; gap < 2 {
			t.Fatalf("strikes %.2f s apart at %.2f s", gap, onsets[i])
		}
	}
	p.animate = false
	for s := 0.0; s < 60; s += step {
		if f, _ := p.lightning(s); f != 0 {
			t.Fatalf("lightning at %.2f s without animation", s)
		}
	}
}

// boltCells counts the bolt's cells in a composed frame and fails on one
// within a cell of a word.
func boltCells(t *testing.T, fr nebulaFrame, label string) int {
	t.Helper()
	seen := 0
	for y := 0; y < fr.cv.h; y++ {
		for x := 0; x < fr.cv.w; x++ {
			c := fr.cv.buf.CellAt(x, y)
			if c == nil || fr.cv.text[y*fr.cv.w+x] || (c.Content != "╱" && c.Content != "╲" && c.Content != "│") {
				continue
			}
			seen++
			if fr.cv.nearText(x, y, 1) {
				t.Fatalf("%s: the bolt touches a word at %d,%d", label, x, y)
			}
		}
	}
	return seen
}

// assertWordsReadable fails on a letter, digit, key or mark of the frame that
// reads below 4.5:1 on its own light, on a dark and a light terminal.
func assertWordsReadable(t *testing.T, p *picker, label string) {
	t.Helper()
	for _, termFG := range []terminalui.RGB{{}, {R: 255, G: 255, B: 255}} {
		for y, row := range lpReplay(p.render(), termFG, terminalui.RGB{}) {
			for x, cell := range row {
				r := []rune(cell.glyph)
				if len(r) == 0 || !(unicode.IsLetter(r[0]) || unicode.IsDigit(r[0]) || strings.ContainsRune("[]★↵●", r[0])) {
					continue
				}
				if c := lpContrast(cell.fg, cell.bg); c < 4.5 {
					t.Fatalf("%s: %q at %d,%d is %.2f:1", label, cell.glyph, x, y, c)
				}
			}
		}
	}
}

// mythosSide is a catalog of three tiers with two Mythos versions: the free
// slot fills by rank, so a second storm stands on →.
func mythosSide() Engine {
	return Engine{Name: config.EngineClaude, Model: "claude-opus-5-5", Effort: "high", Models: []Model{
		tiered("claude-fable-5-2", 5), tiered("claude-mythos-5-2", 5), tiered("claude-mythos-5-1", 5),
		tiered("claude-opus-5-5", 4), tiered("claude-sonnet-5-5", 3),
	}}
}

// While it strikes, a bolt hangs from every closed storm into empty sky, on ↑
// and on a side, and every word still reads at 4.5:1 on its own light. An
// open storm flashes too, with no bolt, and its words stay readable.
func TestMythosStrikeKeepsTheWordsReadable(t *testing.T) {
	t.Setenv("CXX_REDUCED_MOTION", "")
	for shape, e := range map[string]Engine{"top": mythosFleet(), "side": mythosSide()} {
		for _, size := range cloudSizes {
			p, clk := nebulaPicker(t, []Engine{e}, size[0], size[1])
			if shape == "side" && !p.mythosRow(p.slots[1]) {
				t.Fatalf("setup: → holds %s", p.current().Models[p.slots[1]].ID)
			}
			born := *clk
			first := strikeAt(t, p, 0, 1)
			for _, at := range []float64{first, first + 0.25, first + 0.4} {
				label := fmt.Sprintf("%s %v at %.2f s", shape, size, at)
				*clk = born.Add(time.Duration(at * float64(time.Second)))
				seen := boltCells(t, p.composeNebula(), label)
				if f, _ := p.lightning(at); (f >= 0.5) != (seen > 0) {
					t.Fatalf("%s: flash %.2f but %d bolt cells", label, f, seen)
				}
				assertWordsReadable(t, p, label)
			}
			for _, key := range []string{"up", "right"} {
				if p.slots[slotIndex(key)] < 0 || !p.mythosRow(p.slots[slotIndex(key)]) {
					continue
				}
				q, qclk := nebulaPicker(t, []Engine{e}, size[0], size[1])
				press(t, q, key)
				settle(q)
				for _, at := range []float64{first, first + 0.25} {
					label := fmt.Sprintf("%s %v open %s at %.2f s", shape, size, key, at)
					*qclk = born.Add(time.Duration(at * float64(time.Second)))
					// With one storm on the cross, an open one strikes no bolt
					// (with two, the closed one still does).
					if seen := boltCells(t, q.composeNebula(), label); shape == "top" && seen > 0 {
						t.Fatalf("%s: %d bolt cells under the open storm", label, seen)
					}
					assertWordsReadable(t, q, label)
				}
			}
		}
	}
}

// slotIndex is the compass slot an arrow key opens.
func slotIndex(key string) int {
	return map[string]int{"left": 0, "right": 1, "down": 2, "up": 3}[key]
}

// Reduced motion: the storm stands still. No flash, no bolt, the same frame
// at the moment an animated launchpad would strike.
func TestMythosStormReducedMotionIsStill(t *testing.T) {
	t.Setenv("CXX_REDUCED_MOTION", "")
	twin, _ := nebulaPicker(t, []Engine{mythosFleet()}, 100, 30)
	strike := strikeAt(t, twin, 0, 1)
	t.Setenv("CXX_REDUCED_MOTION", "1")
	p, clk := nebulaPicker(t, []Engine{mythosFleet()}, 100, 30)
	born := *clk
	if p.animate || p.Init() != nil {
		t.Fatal("reduced motion keeps a clock")
	}
	first := p.render()
	for _, at := range []float64{strike, strike + 0.25, 60} {
		*clk = born.Add(time.Duration(at * float64(time.Second)))
		if p.render() != first {
			t.Fatalf("reduced motion changed the storm at %.2f s", at)
		}
		if strings.ContainsAny(ansi.Strip(p.render()), "╱╲") {
			t.Fatalf("a bolt under reduced motion at %.2f s", at)
		}
	}
}

// Everywhere the nebula does not run, Mythos is an ordinary card on ↑: no
// storm, no 24-bit colour below truecolor, no escape without colour, ASCII
// where the terminal is ASCII.
func TestMythosCardsKeepEveryFallback(t *testing.T) {
	for _, v := range lpVariants() {
		for _, size := range lpSizes[:4] {
			name := fmt.Sprintf("%s %v", v.name, size)
			p := crossScreen(v, size, mythosFleet(), nil)
			if p.nebula() {
				t.Fatalf("%s: the nebula runs", name)
			}
			out := p.render()
			plain := ansi.Strip(out)
			if !strings.Contains(plain, "claude-mythos-5-2") || strings.Contains(plain, "claude-fable-5-2") {
				t.Fatalf("%s: Mythos does not hold Fable's place:\n%s", name, plain)
			}
			if v.profile != colorprofile.TrueColor && v.name != "truecolor cards" && (strings.Contains(out, "38;2;") || strings.Contains(out, "48;2;")) {
				t.Fatalf("%s: 24-bit colour on a %s terminal", name, v.name)
			}
			if (v.caps.NoColor || v.caps.Palette.Reset == "") && strings.Contains(out, "\x1b") {
				t.Fatalf("%s: ANSI without colour", name)
			}
			if !v.caps.UTF8 && !isASCII(plain) {
				t.Fatalf("%s: non-ASCII output:\n%s", name, plain)
			}
		}
	}
}

// TestMythosStormSketch logs the storm's words and its bolt at a strike, for
// a look without a truecolor terminal: go test -run StormSketch -v.
func TestMythosStormSketch(t *testing.T) {
	t.Setenv("CXX_REDUCED_MOTION", "")
	p, clk := nebulaPicker(t, []Engine{mythosFleet()}, 100, 30)
	born := *clk
	*clk = born.Add(time.Duration(strikeAt(t, p, 0, 1) * float64(time.Second)))
	fr := p.composeNebula()
	st := p.stageGeometry()
	var b strings.Builder
	for y := st.y0; y < st.foot; y++ {
		var line strings.Builder
		for x := 0; x < fr.cv.w; x++ {
			c := fr.cv.buf.CellAt(x, y)
			if c == nil || c.Content == "" {
				line.WriteByte(' ')
				continue
			}
			line.WriteString(c.Content)
		}
		fmt.Fprintf(&b, "%s\n", strings.TrimRight(line.String(), " "))
	}
	if !strings.Contains(b.String(), "M Y T H O S  5.2") || !strings.ContainsAny(b.String(), "╱╲│") {
		t.Fatalf("the strike frame shows no storm name or no bolt:\n%s", b.String())
	}
	t.Logf("strike frame (words and bolt, no sky):\n%s", b.String())
}
