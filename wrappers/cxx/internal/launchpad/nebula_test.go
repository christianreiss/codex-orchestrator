package launchpad

import (
	"fmt"
	"io"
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

// frames renders the picker until its motion settles, one frame at a time.
func frames(p *picker) []string {
	out := []string{p.render()}
	for i := 0; i < 64 && p.moving(); i++ {
		p.Update(frameMsg{gen: p.gen})
		out = append(out, p.render())
	}
	return out
}

func allEngines() []Engine {
	return []Engine{codexEngine(), claudeEngine(), grokEngine(), kimiEngine()}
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

// A truecolor profile found by Bubble Tea (tmux info, terminfo) upgrades a
// palette the environment alone resolved more cautiously.
func TestTrueColorProfileUpgradesThePalette(t *testing.T) {
	caps := terminalui.Caps{IsTTY: true, UTF8: true, Palette: terminalui.RichPalette(colorprofile.ANSI256)}
	p := newPicker([]Engine{codexEngine(), claudeEngine()}, nil, caps)
	p.Update(tea.ColorProfileMsg{Profile: colorprofile.TrueColor})
	p.Update(tea.WindowSizeMsg{Width: 132, Height: 36})
	if !p.nebula() || !strings.Contains(p.render(), "48;2;") {
		t.Fatal("truecolor profile did not reach the nebula")
	}
	plain := newPicker([]Engine{codexEngine()}, nil, terminalui.Caps{IsTTY: true, UTF8: true, NoColor: true})
	plain.Update(tea.ColorProfileMsg{Profile: colorprofile.TrueColor})
	if plain.caps.Palette.Reset != "" {
		t.Fatal("truecolor profile painted a NO_COLOR picker")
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
	for _, keys := range [][]string{nil, {"left"}, {"right", "right", "down"}} {
		p, clk := nebulaPicker(t, []Engine{codexEngine(), claudeEngine()}, 132, 36)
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
	for _, keys := range [][]string{nil, {"left"}} {
		p, clk := nebulaPicker(t, []Engine{codexEngine(), claudeEngine()}, 132, 36)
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

// Inside tmux, truecolor from the environment alone is not enough: tmux
// itself must pass 24-bit colour on, or the picker stays with the cards.
func TestTmuxNeedsItsOwnTrueColor(t *testing.T) {
	detect, probe := detectProfile, tmuxProfile
	t.Cleanup(func() { detectProfile, tmuxProfile = detect, probe })
	detectProfile = func(io.Writer, []string) colorprofile.Profile { return colorprofile.TrueColor }
	const sock = "TMUX=/tmp/tmux-1000/default,1234,0"
	for _, tc := range []struct {
		env  []string
		tmux colorprofile.Profile
		want colorprofile.Profile
	}{
		{[]string{"COLORTERM=truecolor"}, colorprofile.NoTTY, colorprofile.TrueColor},
		{[]string{"COLORTERM=truecolor", sock}, colorprofile.TrueColor, colorprofile.TrueColor},
		{[]string{"COLORTERM=truecolor", sock}, colorprofile.ANSI256, colorprofile.ANSI256},
		{[]string{"COLORTERM=truecolor", "TMUX="}, colorprofile.ANSI256, colorprofile.TrueColor},
	} {
		tmuxProfile = func([]string) colorprofile.Profile { return tc.tmux }
		if got := terminalProfile(io.Discard, tc.env); got != tc.want {
			t.Errorf("env %v, tmux %v: profile %v, want %v", tc.env, tc.tmux, got, tc.want)
		}
	}
	detectProfile = func(io.Writer, []string) colorprofile.Profile { return colorprofile.ANSI256 }
	tmuxProfile = func([]string) colorprofile.Profile {
		t.Fatal("tmux probed without a truecolor claim")
		return colorprofile.Unknown
	}
	if got := terminalProfile(io.Discard, []string{sock}); got != colorprofile.ANSI256 {
		t.Fatalf("256-colour terminal in tmux became %v", got)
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
