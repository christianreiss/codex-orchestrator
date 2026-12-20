package launchpad

import (
	"fmt"
	"sort"
	"strings"
	"testing"
	"time"
	"unicode"

	tea "charm.land/bubbletea/v2"
	"github.com/charmbracelet/colorprofile"
	"github.com/charmbracelet/x/ansi"

	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/terminalui"
)

// nebulaPicker is a truecolor picker on a stopped clock; advance the clock
// through the returned pointer.
func nebulaPicker(t *testing.T, engines []Engine, w, h int) (*picker, *time.Time) {
	t.Helper()
	caps := terminalui.Caps{IsTTY: true, UTF8: true, Palette: terminalui.RichPalette(colorprofile.TrueColor)}
	p := newPicker(engines, &Selection{Engine: "claude"}, caps)
	p.useProfile(colorprofile.TrueColor)
	now := time.Date(2026, 12, 4, 12, 0, 0, 0, time.UTC)
	p.clock = func() time.Time { return now }
	p.born, p.lastKey = now, now
	p.Update(tea.WindowSizeMsg{Width: w, Height: h})
	if !p.nebula() {
		t.Fatalf("%dx%d truecolor did not choose the nebula", w, h)
	}
	return p, &now
}

func TestNebulaNeedsTrueColorAndRoom(t *testing.T) {
	t.Setenv("CXX_REDUCED_MOTION", "")
	engines := []Engine{codexEngine(), claudeEngine()}
	for _, tc := range []struct {
		name    string
		profile colorprofile.Profile
		caps    terminalui.Caps
		size    [2]int
		want    bool
	}{
		{"truecolor", colorprofile.TrueColor, terminalui.Caps{IsTTY: true, UTF8: true, Palette: terminalui.RichPalette(colorprofile.TrueColor)}, [2]int{132, 36}, true},
		{"smallest", colorprofile.TrueColor, terminalui.Caps{IsTTY: true, UTF8: true, Palette: terminalui.RichPalette(colorprofile.TrueColor)}, [2]int{76, 23}, true},
		{"too narrow", colorprofile.TrueColor, terminalui.Caps{IsTTY: true, UTF8: true, Palette: terminalui.RichPalette(colorprofile.TrueColor)}, [2]int{75, 36}, false},
		{"too low", colorprofile.TrueColor, terminalui.Caps{IsTTY: true, UTF8: true, Palette: terminalui.RichPalette(colorprofile.TrueColor)}, [2]int{132, 22}, false},
		{"256 colours", colorprofile.ANSI256, terminalui.Caps{IsTTY: true, UTF8: true, Palette: terminalui.RichPalette(colorprofile.ANSI256)}, [2]int{132, 36}, false},
		{"no colour", colorprofile.TrueColor, terminalui.Caps{IsTTY: true, UTF8: true, NoColor: true}, [2]int{132, 36}, false},
		{"ascii", colorprofile.TrueColor, terminalui.Caps{IsTTY: true, Palette: terminalui.RichPalette(colorprofile.TrueColor)}, [2]int{132, 36}, false},
	} {
		p := newPicker(engines, nil, tc.caps)
		p.useProfile(tc.profile)
		p.Update(tea.WindowSizeMsg{Width: tc.size[0], Height: tc.size[1]})
		if got := p.nebula(); got != tc.want {
			t.Errorf("%s: nebula = %v, want %v", tc.name, got, tc.want)
		}
		if tc.profile == colorprofile.ANSI256 && strings.Contains(p.render(), "48;2;") {
			t.Errorf("%s: 24-bit colour sent to a 256-colour terminal", tc.name)
		}
	}
}

func TestNebulaFitsEveryFrame(t *testing.T) {
	t.Setenv("CXX_REDUCED_MOTION", "")
	sets := [][]Engine{{codexEngine(), claudeEngine()}, {codexEngine(), claudeEngine(), grokEngine()}, allEngines()}
	for _, size := range [][2]int{{76, 23}, {80, 24}, {100, 30}, {132, 36}, {220, 60}} {
		for _, engines := range sets {
			for slot := range engines {
				name := fmt.Sprintf("%dx%d/%d engines/slot %d", size[0], size[1], len(engines), slot)
				p, _ := nebulaPicker(t, engines, size[0], size[1])
				footer := -1
				check := func(stage, view string) {
					t.Helper()
					lines := strings.Split(view, "\n")
					if len(lines) != size[1] {
						t.Fatalf("%s %s: %d lines, want %d", name, stage, len(lines), size[1])
					}
					row := -1
					for y, line := range lines {
						if w := ansi.StringWidth(line); w != size[0] {
							t.Fatalf("%s %s: line %d is %d wide, want %d", name, stage, y, w, size[0])
						}
						if strings.Contains(ansi.Strip(line), "quit") {
							row = y
						}
					}
					if row < 0 {
						t.Fatalf("%s %s: footer missing:\n%s", name, stage, ansi.Strip(view))
					}
					if footer < 0 {
						footer = row
					}
					if row != footer {
						t.Fatalf("%s %s: footer moved from row %d to %d", name, stage, footer, row)
					}
				}
				for _, v := range frames(p) {
					check("hub", v)
				}
				press(t, p, slotArrowKey(slot))
				for i, v := range frames(p) {
					check(fmt.Sprintf("open frame %d", i), v)
				}
				press(t, p, "down", "right")
				settled := frames(p)
				check("grid", settled[len(settled)-1])
				c := p.cursors[p.focus]
				e := p.current()
				out := ansi.Strip(settled[len(settled)-1])
				if !strings.Contains(out, "▸ "+modelName(e.Models[c.model].ID)) {
					t.Fatalf("%s: chosen model not marked:\n%s", name, out)
				}
				if efforts := e.Models[c.model].Efforts; len(efforts) > 0 && !strings.Contains(out, "["+efforts[c.effort]+"]") {
					t.Fatalf("%s: chosen effort not marked:\n%s", name, out)
				}
				press(t, p, "esc")
				for i, v := range frames(p) {
					check(fmt.Sprintf("close frame %d", i), v)
				}
			}
		}
	}
}

func slotArrowKey(slot int) string { return [4]string{"left", "right", "down", "up"}[slot] }

// The camera follows the key: the page slides in from the side of the arrow
// and only ever moves one way.
func TestNebulaPanFollowsTheKey(t *testing.T) {
	t.Setenv("CXX_REDUCED_MOTION", "")
	for slot, want := range []struct {
		vertical bool
		sign     int
	}{{false, 1}, {false, -1}, {true, -1}, {true, 1}} {
		p, _ := nebulaPicker(t, allEngines(), 132, 36)
		press(t, p, slotArrowKey(slot))
		var seen []int
		for _, v := range frames(p) {
			for y, line := range strings.Split(ansi.Strip(v), "\n") {
				if i := strings.Index(line, "EFFORT"); i >= 0 {
					pos := ansi.StringWidth(line[:i])
					if want.vertical {
						pos = y
					}
					seen = append(seen, pos)
				}
			}
		}
		if len(seen) < 3 {
			t.Fatalf("slot %d: page seen in %d frames only", slot, len(seen))
		}
		for i := 1; i < len(seen); i++ {
			if (seen[i]-seen[i-1])*want.sign < 0 {
				t.Fatalf("slot %d: page moved against the key: %v", slot, seen)
			}
		}
		if seen[0] == seen[len(seen)-1] {
			t.Fatalf("slot %d: page did not move: %v", slot, seen)
		}
	}
}

func TestNebulaInputWinsOverMotion(t *testing.T) {
	t.Setenv("CXX_REDUCED_MOTION", "")
	p, _ := nebulaPicker(t, []Engine{codexEngine(), claudeEngine()}, 132, 36)
	press(t, p, "left")
	p.Update(frameMsg{gen: p.gen})
	if p.pan <= 0 || p.pan >= panFrames {
		t.Fatalf("pan = %d, want mid-flight", p.pan)
	}
	press(t, p, "enter")
	if p.result == nil || p.result.Engine != "codex" {
		t.Fatalf("enter mid-pan launched %+v", p.result)
	}

	// esc halfway out turns the same flight around instead of starting over.
	p, _ = nebulaPicker(t, []Engine{codexEngine(), claudeEngine()}, 132, 36)
	press(t, p, "right")
	for range 4 {
		p.Update(frameMsg{gen: p.gen})
	}
	press(t, p, "esc")
	if p.pan != panFrames-4 || p.panIn {
		t.Fatalf("reversed pan = %d in=%v, want %d out", p.pan, p.panIn, panFrames-4)
	}
}

func TestNebulaStandbyAndFirstKey(t *testing.T) {
	t.Setenv("CXX_REDUCED_MOTION", "")
	p, clk := nebulaPicker(t, []Engine{codexEngine(), claudeEngine()}, 132, 36)
	*clk = clk.Add(standbyAfter - time.Second)
	if p.standby() {
		t.Fatal("standby before 30 s")
	}
	*clk = clk.Add(2 * time.Second)
	if !p.standby() {
		t.Fatal("no standby after 30 s")
	}
	press(t, p, "right")
	if p.standby() {
		t.Fatal("key did not wake the launchpad")
	}
	if p.stage != stageGrid || p.current().Name != "claude" {
		t.Fatal("first key in standby was swallowed")
	}
}

// Stars, streaks and meteors only ever use empty sky: every letter and digit
// of the still frame is in place in every animated one.
func TestNebulaSkyNeverCoversWords(t *testing.T) {
	t.Setenv("CXX_REDUCED_MOTION", "")
	for _, tc := range []struct {
		engines []Engine
		keys    []string
	}{
		{[]Engine{codexEngine(), claudeEngine()}, nil}, {[]Engine{codexEngine(), claudeEngine()}, []string{"left"}},
		{[]Engine{codexEngine(), claudeEngine()}, []string{"right", "right", "down"}},
		{[]Engine{claudeFleet()}, nil}, {[]Engine{claudeFleet()}, []string{"up", "+"}},
		{[]Engine{mythosFleet()}, nil}, {[]Engine{mythosFleet()}, []string{"up"}}, // the storm strikes within the minute
	} {
		keys := tc.keys
		p, clk := nebulaPicker(t, tc.engines, 132, 36)
		press(t, p, keys...)
		frames(p)
		start := *clk
		p.animate = false
		still := runeGrid(p.render())
		p.animate = true
		for step := 0; step < 160; step++ {
			*clk = start.Add(time.Duration(step) * 377 * time.Millisecond)
			if step == 80 {
				p.lastKey = start.Add(-time.Minute) // standby: denser sky, meteors
			}
			got := runeGrid(p.render())
			for y, row := range still {
				for x, r := range row {
					if (unicode.IsLetter(r) || unicode.IsDigit(r)) && (x >= len(got[y]) || got[y][x] != r) {
						t.Fatalf("keys %v at %v: %q at %d,%d covered", keys, clk.Sub(start), r, x, y)
					}
				}
			}
		}
	}
}

func runeGrid(view string) [][]rune {
	var out [][]rune
	for _, line := range strings.Split(ansi.Strip(view), "\n") {
		out = append(out, []rune(line))
	}
	return out
}

// Idle frames redraw little: most frames change a few stars and a pulse;
// the mist moves twice a second.
func TestNebulaIdleRedrawsLittle(t *testing.T) {
	t.Setenv("CXX_REDUCED_MOTION", "")
	for _, tc := range []struct {
		engines []Engine
		keys    []string
	}{{[]Engine{codexEngine(), claudeEngine()}, nil}, {[]Engine{codexEngine(), claudeEngine()}, []string{"left"}}, {[]Engine{claudeFleet()}, nil}, {[]Engine{claudeFleet()}, []string{"up"}}, {[]Engine{previewShapes()["codex"]}, []string{"right"}}, {[]Engine{mythosFleet()}, nil}, {[]Engine{mythosFleet()}, []string{"up"}}} {
		keys := tc.keys
		p, clk := nebulaPicker(t, tc.engines, 132, 36)
		press(t, p, keys...)
		frames(p)
		start := *clk
		var ratios []float64
		prev := cellsOf(p, p.render())
		for i := 1; i <= 48; i++ {
			*clk = start.Add(time.Duration(i) * idleInterval)
			cur := cellsOf(p, p.render())
			changed := 0
			for k := range cur.w * cur.h {
				x, y := k%cur.w, k/cur.w
				if !cur.buf.CellAt(x, y).Equal(prev.buf.CellAt(x, y)) {
					changed++
				}
			}
			ratios = append(ratios, float64(changed)/float64(cur.w*cur.h))
			prev = cur
		}
		sum := 0.0
		for _, r := range ratios {
			sum += r
		}
		sort.Float64s(ratios)
		mean, median := sum/float64(len(ratios)), ratios[len(ratios)/2]
		t.Logf("keys %v: mean %.3f median %.3f max %.3f", keys, mean, median, ratios[len(ratios)-1])
		if mean > 0.06 || median > 0.01 {
			t.Fatalf("keys %v: idle frames redraw too much: mean %.3f median %.3f", keys, mean, median)
		}
	}
}

// cellsOf parses a rendered frame back into cells.
func cellsOf(p *picker, view string) *canvas {
	cv := newCanvas(p.width, p.height)
	cv.put(0, 0, view)
	return cv
}

func TestNebulaReducedMotionIsStill(t *testing.T) {
	t.Setenv("CXX_REDUCED_MOTION", "1")
	p, clk := nebulaPicker(t, []Engine{codexEngine(), claudeEngine()}, 132, 36)
	if p.Init() != nil {
		t.Fatal("reduced motion scheduled frames")
	}
	first := p.render()
	*clk = clk.Add(time.Minute)
	if p.standby() || p.render() != first {
		t.Fatal("reduced motion changed a still frame over time")
	}
	press(t, p, "left")
	if p.moving() || !strings.Contains(ansi.Strip(p.render()), "EFFORT") {
		t.Fatal("reduced motion did not open the page at once")
	}
}

// With fleet defaults on, every engine block is one row taller; the hub
// must still show each engine's name and current model in full, down to the
// smallest nebula.
func TestNebulaHubShowsEveryEngineWithDefaults(t *testing.T) {
	t.Setenv("CXX_REDUCED_MOTION", "")
	sets := [][]Engine{{codexEngine(), claudeEngine()}, {codexEngine(), claudeEngine(), grokEngine()}, allEngines()}
	for _, size := range [][2]int{{76, 23}, {80, 24}, {100, 30}, {132, 36}} {
		for _, engines := range sets {
			p, _ := nebulaPicker(t, engines, size[0], size[1])
			p.defaults = &defaultsFake{value: FleetDefault{Engine: "codex", Model: "gpt-6.1-sol", Effort: "high"}}
			frames(p)
			out := ansi.Strip(p.render())
			for i, e := range engines {
				model := modelName(e.Models[p.cursors[i].model].ID)
				if !strings.Contains(out, e.Label()) || !strings.Contains(out, model) {
					t.Fatalf("%dx%d, %d engines: %s or %s missing:\n%s", size[0], size[1], len(engines), e.Label(), model, out)
				}
			}
		}
	}
}

// crossShapes are one-engine catalogs of four, three and two ranked models:
// Claude's four families, and smaller catalogs that leave ↓ or ↓ and ←
// empty, as Codex and Grok hosts often do.
func crossShapes() map[string]Engine {
	three := Engine{Name: "codex", Model: "gpt-6-astra", Effort: "medium", Models: []Model{tiered("gpt-6-astra", 4), tiered("gpt-6", 3), tiered("gpt-6-mini", 1)}}
	two := Engine{Name: "grok", Model: "grok-4.7", Effort: "medium", Models: []Model{tiered("grok-4.7", 4), tiered("grok-4.7-fast", 2)}}
	return map[string]Engine{"four": claudeFleet(), "three": three, "two": two}
}

// One engine: the model cross wears the nebula too, as clouds. Every model's
// name sits where its arrow points around the centre, which names what enter
// starts; the engine's facts stand under the clouds, said once, and the
// effort is not on show until a cloud opens.
func TestNebulaModelCrossDrawsEveryModelWhereItsArrowPoints(t *testing.T) {
	t.Setenv("CXX_REDUCED_MOTION", "")
	for shape, engine := range crossShapes() {
		for _, size := range [][2]int{{76, 23}, {80, 24}, {100, 30}, {132, 36}} {
			for _, fleet := range []bool{false, true} {
				name := fmt.Sprintf("%s %dx%d fleet=%v", shape, size[0], size[1], fleet)
				p, _ := nebulaPicker(t, []Engine{engine}, size[0], size[1])
				if fleet {
					withFleet(p)
				}
				if p.stage != stageModels || !p.nebula() || p.open != -1 {
					t.Fatalf("%s: stage %v, nebula %v, open %d: one engine must open its clouds in the nebula, in the centre", name, p.stage, p.nebula(), p.open)
				}
				tier, _ := p.cloudTier(p.stageGeometry().w)
				lines := textLayer(p)
				plain := strings.Join(lines, "\n")
				at := func(slot int) (y, x int) {
					row := p.slots[slot]
					if row < 0 {
						return -1, -1
					}
					want := p.titles[row].name(tier)
					for y, line := range lines {
						if i := strings.Index(line, want); i >= 0 {
							return y, ansi.StringWidth(line[:i])
						}
					}
					t.Fatalf("%s: %s is not drawn:\n%s", name, want, plain)
					return -1, -1
				}
				up, _ := at(3)
				right, rx := at(1)
				left, lx := at(0)
				down, _ := at(2)
				centre := -1
				for y, line := range lines {
					if strings.Contains(line, "●") {
						centre = y
					}
				}
				if up < 0 || right < 0 || up >= centre || centre >= right {
					t.Fatalf("%s: ↑ row %d, the centre mark %d and → row %d must run down the screen:\n%s", name, up, centre, right, plain)
				}
				if left >= 0 && (left != right || lx >= rx) {
					t.Fatalf("%s: ← row %d col %d, → row %d col %d:\n%s", name, left, lx, right, rx, plain)
				}
				if down >= 0 && down <= right {
					t.Fatalf("%s: ↓ row %d must stand below → row %d:\n%s", name, down, right, plain)
				}
				if !strings.Contains(plain, "↵ start") || !strings.Contains(plain, p.cursorID()) {
					t.Fatalf("%s: the centre does not name %s and what enter does:\n%s", name, p.cursorID(), plain)
				}
				if n := strings.Count(plain, "week") + strings.Count(plain, "usage not reported"); n != 1 {
					t.Fatalf("%s: weekly usage drawn %d times:\n%s", name, n, plain)
				}
				if strings.Contains(plain, crossEffortLabel) {
					t.Fatalf("%s: the effort strip is on show before any cloud opens:\n%s", name, plain)
				}
			}
		}
	}
}

// Every letter, digit, key and mark of the nebula reads at 4.5:1 on the
// light right behind it, on a dark and on a light terminal theme alike
// (words never fall back to the terminal's own foreground): the cloud
// dims toward the canvas under a word that would not read.
func TestNebulaTextReadsOnItsOwnBackground(t *testing.T) {
	t.Setenv("CXX_REDUCED_MOTION", "")
	scan := func(name string, p *picker) {
		t.Helper()
		for _, termFG := range []terminalui.RGB{{}, {R: 255, G: 255, B: 255}} {
			for y, row := range lpReplay(p.render(), termFG, terminalui.RGB{}) {
				for x, cell := range row {
					r := []rune(cell.glyph)
					if len(r) == 0 || !(unicode.IsLetter(r[0]) || unicode.IsDigit(r[0]) || strings.ContainsRune("[]★↵▸←→↑↓", r[0])) {
						continue
					}
					if c := lpContrast(cell.fg, cell.bg); c < 4.5 {
						t.Fatalf("%s: %q at %d,%d is %.2f:1 (%v on %v)", name, cell.glyph, x, y, c, cell.fg, cell.bg)
					}
				}
			}
		}
	}
	sets := map[string][]Engine{"two": {codexEngine(), claudeEngine()}, "four": allEngines()}
	three := []Engine{codexEngine(), claudeEngine(), grokEngine()}
	three[1].Disabled = "not installed"
	sets["three, one dead"] = three
	for shape, e := range crossShapes() {
		sets["cross "+shape] = []Engine{e}
	}
	for setName, engines := range sets {
		for _, size := range [][2]int{{76, 23}, {80, 24}, {100, 30}, {132, 36}} {
			for step := 0; step < 4; step++ {
				p, clk := nebulaPicker(t, engines, size[0], size[1])
				withFleet(p)
				*clk = clk.Add(time.Duration(step) * 1700 * time.Millisecond)
				if !p.nebula() {
					continue
				}
				name := fmt.Sprintf("%s %v t%d", setName, size, step)
				scan(name+" centre", p)
				if len(engines) == 1 {
					press(t, p, "+")
					frames(p)
					scan(name+" charged", p)
					pressTab(p)
				} else {
					press(t, p, slotArrowKey(0))
				}
				frames(p)
				scan(name+" page", p)
			}
		}
	}
}

// The cross's keys move the nebula: + and - change the start's effort in the
// centre, an arrow lets a cloud grow and its strip charge, tab pans toward
// the open model into the full grid, and esc pans back to the cloud. The
// frame never changes size and the footer never moves.
func TestNebulaModelCrossKeysMoveTheSky(t *testing.T) {
	t.Setenv("CXX_REDUCED_MOTION", "")
	for _, size := range [][2]int{{76, 23}, {132, 36}} {
		p, _ := nebulaPicker(t, []Engine{claudeFleet()}, size[0], size[1])
		footer := -1
		check := func(stage, view string) {
			t.Helper()
			lines := strings.Split(view, "\n")
			if len(lines) != size[1] {
				t.Fatalf("%v %s: %d lines, want %d", size, stage, len(lines), size[1])
			}
			row := -1
			for y, line := range lines {
				if w := ansi.StringWidth(line); w != size[0] {
					t.Fatalf("%v %s: line %d is %d wide, want %d", size, stage, y, w, size[0])
				}
				if strings.Contains(ansi.Strip(line), "quit") {
					row = y
				}
			}
			if footer < 0 {
				footer = row
			}
			if row < 0 || row != footer {
				t.Fatalf("%v %s: footer at row %d, want %d", size, stage, row, footer)
			}
		}
		press(t, p, "+")
		if p.charge != 0 || !p.moving() || p.stage != stageModels || p.open != -1 {
			t.Fatalf("%v +: charge %d moving %v stage %v open %d", size, p.charge, p.moving(), p.stage, p.open)
		}
		for i, v := range frames(p) {
			check(fmt.Sprintf("charge %d", i), v)
		}
		if !strings.Contains(strings.Join(textLayer(p), "\n"), "xhigh · ↵ start") {
			t.Fatalf("%v: + did not reach the centre:\n%s", size, strings.Join(textLayer(p), "\n"))
		}
		opus := p.cursors[0].model
		press(t, p, "up")
		if p.open != 3 || p.grow[3] != 0 || !p.moving() || p.band != 0 || p.bandFrom != opus {
			t.Fatalf("%v up: open %d grow %v moving %v band %d from %d, want a cloud growing from %d", size, p.open, p.grow, p.moving(), p.band, p.bandFrom, opus)
		}
		grown := frames(p)
		for i, v := range grown {
			check(fmt.Sprintf("grow %d", i), v)
		}
		if len(grown) != growFrames+1 || p.grow[3] != growFrames {
			t.Fatalf("%v: the cloud grew in %d frames to %d, want %d", size, len(grown), p.grow[3], growFrames+1)
		}
		if out := strings.Join(textLayer(p), "\n"); !strings.Contains(out, "[medium]") || strings.Contains(out, "↵ start") {
			t.Fatalf("%v: the open cloud lacks its strip or the centre stayed:\n%s", size, out)
		}
		pressTab(p)
		if p.stage != stageGrid || !p.panIn || p.panSlot != 3 || p.pan != 0 {
			t.Fatalf("%v tab: stage %v in %v slot %d pan %d, want the grid, panning up", size, p.stage, p.panIn, p.panSlot, p.pan)
		}
		opened := frames(p)
		for i, v := range opened {
			check(fmt.Sprintf("open frame %d", i), v)
		}
		if len(opened) < 3 || !strings.Contains(ansi.Strip(opened[len(opened)-1]), "EFFORT") {
			t.Fatalf("%v: the grid did not pan in (%d frames):\n%s", size, len(opened), ansi.Strip(opened[len(opened)-1]))
		}
		press(t, p, "esc")
		if p.stage != stageModels || p.panIn || p.pan != 0 || p.open != 3 {
			t.Fatalf("%v esc: stage %v in %v pan %d open %d, want the cross, panning back to the open cloud", size, p.stage, p.panIn, p.pan, p.open)
		}
		closed := frames(p)
		for i, v := range closed {
			check(fmt.Sprintf("close frame %d", i), v)
		}
		if out := strings.Join(textLayer(p), "\n"); !strings.Contains(out, "claude-fable-5-2") || !strings.Contains(out, "Tier 5") || strings.Contains(out, "●") {
			t.Fatalf("%v: esc did not come back to the open cloud:\n%s", size, out)
		}
	}
}

// With CXX_REDUCED_MOTION=1 the cross's nebula stands still: no idle clock,
// tab opens the grid at once, and + changes the strip without a charge.
func TestNebulaModelCrossReducedMotionIsStill(t *testing.T) {
	t.Setenv("CXX_REDUCED_MOTION", "1")
	p, _ := nebulaPicker(t, []Engine{claudeFleet()}, 132, 36)
	if p.idles() {
		t.Fatal("reduced motion keeps an idle clock")
	}
	press(t, p, "+")
	if p.moving() {
		t.Fatal("reduced motion charged the effort strip")
	}
	pressTab(p)
	if p.moving() || p.camera() != 1 {
		t.Fatalf("reduced motion panned: camera %.2f", p.camera())
	}
}

// The card renderer never redraws while idle: once the reveal settles, a
// frame tick schedules nothing. Only the nebula keeps a clock.
func TestCardsNeverRedrawWhileIdle(t *testing.T) {
	t.Setenv("CXX_REDUCED_MOTION", "")
	for _, engines := range [][]Engine{{claudeFleet()}, allEngines()} {
		caps := terminalui.Caps{IsTTY: true, UTF8: true, Palette: terminalui.RichPalette(colorprofile.ANSI256)}
		p := newPicker(engines, nil, caps)
		p.useProfile(colorprofile.ANSI256)
		p.Update(tea.WindowSizeMsg{Width: 132, Height: 36})
		if p.idles() {
			t.Fatalf("%d engines: 256 colours idle like the nebula", len(engines))
		}
		frames(p)
		if _, cmd := p.Update(frameMsg{gen: p.gen}); cmd != nil {
			t.Fatalf("%d engines: settled cards scheduled another frame", len(engines))
		}
	}
	// A truecolor terminal too small for the nebula shows cards and sleeps
	// too; growing it to the nebula's size starts the clock again.
	caps := terminalui.Caps{IsTTY: true, UTF8: true, Palette: terminalui.RichPalette(colorprofile.TrueColor)}
	p := newPicker([]Engine{claudeFleet()}, nil, caps)
	p.useProfile(colorprofile.TrueColor)
	p.Update(tea.WindowSizeMsg{Width: 70, Height: 20})
	frames(p)
	if p.nebula() || p.idles() {
		t.Fatal("70x20 truecolor idles like the nebula")
	}
	if _, cmd := p.Update(frameMsg{gen: p.gen}); cmd != nil {
		t.Fatal("small truecolor cards scheduled another frame")
	}
	if _, cmd := p.Update(tea.WindowSizeMsg{Width: 132, Height: 36}); cmd == nil || !p.idles() {
		t.Fatal("growing into the nebula did not start its clock")
	}
	if _, cmd := p.Update(tea.WindowSizeMsg{Width: 140, Height: 40}); cmd != nil {
		t.Fatal("a resize inside the nebula started a second clock")
	}
}
