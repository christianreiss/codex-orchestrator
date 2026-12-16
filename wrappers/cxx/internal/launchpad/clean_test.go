package launchpad

import (
	"fmt"
	"math"
	"strconv"
	"strings"
	"testing"

	tea "charm.land/bubbletea/v2"
	"github.com/charmbracelet/colorprofile"
	"github.com/charmbracelet/x/ansi"

	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/terminalui"
)

// The card renderer's rules (docs/terminal-design.md, "Launchpad"): no
// decoration, a sentence-case title, every text cell readable on its own
// background, warnings in glyph and word, the arrow keys where their cards
// are, and a full canvas rectangle. A truecolor terminal with room wears the
// nebula instead (nebula_test.go holds its rules); the "truecolor cards"
// variant is the card renderer in 24-bit colour, as such a terminal draws it
// wherever the nebula is off (too small, tmux without Tc).

type lpVariant struct {
	name    string
	caps    terminalui.Caps
	profile colorprofile.Profile
}

func lpVariants() []lpVariant {
	return []lpVariant{
		{"truecolor cards", terminalui.Caps{IsTTY: true, UTF8: true, Palette: terminalui.RichPalette(colorprofile.TrueColor)}, colorprofile.ANSI256},
		{"256", terminalui.Caps{IsTTY: true, UTF8: true, Palette: terminalui.RichPalette(colorprofile.ANSI256)}, colorprofile.ANSI256},
		{"16", terminalui.Caps{IsTTY: true, UTF8: true, Palette: terminalui.RichPalette(colorprofile.ANSI)}, colorprofile.ANSI},
		{"no colour", terminalui.Caps{IsTTY: true, UTF8: true, NoColor: true}, colorprofile.NoTTY},
		{"minimal", terminalui.MinimalCaps(terminalui.Caps{}), colorprofile.NoTTY},
	}
}

var lpSizes = [][2]int{{132, 36}, {100, 30}, {80, 24}, {60, 18}, {40, 6}}

// lpScreens renders the hub and every engine's grid, with a disabled engine,
// a notice and a pending save among them.
// withFleet gives every engine a known fleet default, as a live fleet does:
// each compass card then carries its ★ line and is a row taller.
func withFleet(p *picker) {
	p.defaults = &defaultsFake{}
	for _, e := range p.engines {
		if len(e.Models) > 0 {
			p.fleet[e.Name] = &fleetState{generation: 1, value: &FleetDefault{Engine: e.Name, Model: e.Models[0].ID}}
		}
	}
}

func lpScreens(v lpVariant, size [2]int) map[string]string {
	out := map[string]string{}
	for n := 1; n <= 4; n++ {
		engines := allEngines()[:n]
		if n == 3 {
			engines[1].Disabled = "not installed"
		}
		p := newPicker(engines, nil, v.caps)
		p.useProfile(v.profile)
		withFleet(p)
		p.Update(tea.WindowSizeMsg{Width: size[0], Height: size[1]})
		out[fmt.Sprintf("hub n=%d", n)] = p.render()
		for slot, keys := range slotKeys[:n] {
			q := newPicker(engines, nil, v.caps)
			q.useProfile(v.profile)
			withFleet(q)
			q.Update(tea.WindowSizeMsg{Width: size[0], Height: size[1]})
			q.key(keys[0])
			frames(q)
			out[fmt.Sprintf("grid n=%d slot=%d", n, slot)] = q.render()
			q.notice = "Fleet default unavailable for this engine"
			out[fmt.Sprintf("notice n=%d slot=%d", n, slot)] = q.render()
		}
	}
	// One engine with a ranked catalog: the model cross, each slot selected.
	for slot, keys := range slotKeys {
		q := newPicker([]Engine{claudeFleet()}, nil, v.caps)
		q.useProfile(v.profile)
		withFleet(q)
		q.Update(tea.WindowSizeMsg{Width: size[0], Height: size[1]})
		q.key(keys[0])
		out[fmt.Sprintf("cross slot=%d", slot)] = q.render()
		q.notice = "Fleet default unavailable for this engine"
		out[fmt.Sprintf("cross notice slot=%d", slot)] = q.render()
	}
	return out
}

func TestCardRendererHasNoDecorativeSkin(t *testing.T) {
	for _, v := range lpVariants() {
		for _, size := range lpSizes {
			for name, screen := range lpScreens(v, size) {
				plain := ansi.Strip(screen)
				for _, banned := range []string{"L A U N C H P A D", "C O D E X", "LAUNCHPAD", "✦", "✧", "⋆", "∙"} {
					if strings.Contains(plain, banned) {
						t.Fatalf("%s %v %s draws %q:\n%s", v.name, size, name, banned, plain)
					}
				}
			}
		}
	}
	p := newPicker(allEngines(), nil, lpVariants()[0].caps)
	p.useProfile(lpVariants()[0].profile)
	p.Update(tea.WindowSizeMsg{Width: 132, Height: 36})
	if !strings.Contains(ansi.Strip(p.render()), "cxx / launchpad") {
		t.Fatalf("the title is not sentence case:\n%s", ansi.Strip(p.render()))
	}
}

// Up is the top card and down the bottom card, in every variant that lists
// more than one engine: the cross, the compact list, with or without colour.
func TestArrowKeysMatchCardPositions(t *testing.T) {
	for _, v := range lpVariants() {
		for _, size := range lpSizes[:4] {
			for n := 3; n <= 4; n++ {
				p := newPicker(allEngines()[:n], nil, v.caps)
				p.useProfile(v.profile)
				p.Update(tea.WindowSizeMsg{Width: size[0], Height: size[1]})
				lines := strings.Split(ansi.Strip(p.render()), "\n")
				rowOf := func(slot int) int {
					label := p.engines[slot].Label()
					for i, line := range lines {
						if strings.Contains(line, label) && !strings.Contains(line, "continue") && !strings.Contains(line, slotKey(p, 0)+" "+p.engines[0].Label()) {
							return i
						}
					}
					t.Fatalf("%s %v: %s not drawn:\n%s", v.name, size, label, strings.Join(lines, "\n"))
					return -1
				}
				left, right, down := rowOf(0), rowOf(1), rowOf(2)
				if down <= left || down <= right {
					t.Fatalf("%s %v n=%d: ↓ %s is not the bottom entry:\n%s", v.name, size, n, p.engines[2].Label(), strings.Join(lines, "\n"))
				}
				if n == 4 {
					if up := rowOf(3); up >= left || up >= right {
						t.Fatalf("%s %v: ↑ %s is not the top entry:\n%s", v.name, size, p.engines[3].Label(), strings.Join(lines, "\n"))
					}
				}
				for slot, keys := range slotKeys[:n] {
					q := newPicker(allEngines()[:n], nil, v.caps)
					q.key(keys[0])
					if q.focus != slot {
						t.Fatalf("%s opened slot %d, want %d", keys[0], q.focus, slot)
					}
				}
			}
		}
	}
}

// slotKey is the navigation line's text for slot i, so the label search
// above skips that line.
func slotKey(p *picker, i int) string { return p.slotKey(i) }

// A warning carries its glyph and its words in every variant; colour alone
// never says "warning".
func TestLaunchpadWarningsCarryAGlyph(t *testing.T) {
	for _, v := range lpVariants() {
		for _, size := range lpSizes {
			for name, screen := range lpScreens(v, size) {
				plain := ansi.Strip(screen)
				for _, words := range []string{"not installed", "Fleet default unavailable"} {
					for _, line := range strings.Split(plain, "\n") {
						at := strings.Index(line, words)
						if at < 0 {
							continue
						}
						if !strings.Contains(line[:at], "! ") {
							t.Fatalf("%s %v %s: %q has no warning glyph: %q", v.name, size, name, words, line)
						}
					}
				}
			}
		}
	}
}

// A coloured launchpad paints one full rectangle: every row of the terminal,
// every column of each row, the canvas behind all of it.
func TestLaunchpadPaintsAFullCanvasRectangle(t *testing.T) {
	for _, v := range lpVariants()[:3] {
		for _, size := range lpSizes {
			for name, screen := range lpScreens(v, size) {
				lines := strings.Split(screen, "\n")
				if len(lines) != size[1] {
					t.Fatalf("%s %v %s: %d rows on a %d-row terminal", v.name, size, name, len(lines), size[1])
				}
				for i, line := range lines {
					if !strings.HasPrefix(line, v.caps.Palette.Canvas) || ansi.StringWidth(line) != size[0] {
						t.Fatalf("%s %v %s: row %d is not a full canvas row (%d cells): %q", v.name, size, name, i+1, ansi.StringWidth(line), line)
					}
				}
			}
		}
	}
}

// Every text cell reads at 4.5:1 on its own cell background, on a white and
// on a black terminal (FR-01): the canvas, a card surface or a key cap.
func TestLaunchpadTextReadsOnItsOwnBackground(t *testing.T) {
	for _, v := range lpVariants()[:3] {
		for _, size := range lpSizes {
			for name, screen := range lpScreens(v, size) {
				for _, term := range []struct{ fg, bg terminalui.RGB }{{terminalui.RGB{}, terminalui.RGB{R: 255, G: 255, B: 255}}, {terminalui.RGB{R: 255, G: 255, B: 255}, terminalui.RGB{}}} {
					for y, row := range lpReplay(screen, term.fg, term.bg) {
						for x, cell := range row {
							if lpGraphic(cell.glyph) {
								continue
							}
							if got := lpContrast(cell.fg, cell.bg); got < 4.5 {
								t.Fatalf("%s %v %s: %q at %d,%d is %.2f:1 (%v on %v)", v.name, size, name, cell.glyph, x, y, got, cell.fg, cell.bg)
							}
						}
					}
				}
			}
		}
	}
}

type lpCell struct {
	glyph  string
	fg, bg terminalui.RGB
}

// lpReplay interprets the SGR colour escapes the launchpad writes the way a
// terminal does: 24-bit, 256-colour and 16-colour foreground and background.
func lpReplay(out string, termFG, termBG terminalui.RGB) [][]lpCell {
	var rows [][]lpCell
	for _, line := range strings.Split(out, "\n") {
		var row []lpCell
		fg, bg := termFG, termBG
		for i := 0; i < len(line); {
			if strings.HasPrefix(line[i:], "\x1b[") {
				j := i + 2
				for j < len(line) && (line[j] < 0x40 || line[j] > 0x7e) {
					j++
				}
				if j < len(line) && line[j] == 'm' {
					fg, bg = lpSGR(line[i+2:j], fg, bg, termFG, termBG)
				}
				i = j + 1
				continue
			}
			cluster, width := ansi.FirstGraphemeCluster(line[i:], ansi.GraphemeWidth)
			for k := 0; k < max(1, width); k++ {
				row = append(row, lpCell{glyph: cluster, fg: fg, bg: bg})
			}
			i += len(cluster)
		}
		rows = append(rows, row)
	}
	return rows
}

func lpSGR(params string, fg, bg, termFG, termBG terminalui.RGB) (terminalui.RGB, terminalui.RGB) {
	if params == "" {
		return termFG, termBG
	}
	parts := strings.Split(params, ";")
	for i := 0; i < len(parts); i++ {
		n, _ := strconv.Atoi(parts[i])
		switch {
		case n == 0:
			fg, bg = termFG, termBG
		case n == 39:
			fg = termFG
		case n == 49:
			bg = termBG
		case (n == 38 || n == 48) && i+1 < len(parts):
			var c terminalui.RGB
			if parts[i+1] == "2" && i+4 < len(parts) {
				r, _ := strconv.Atoi(parts[i+2])
				g, _ := strconv.Atoi(parts[i+3])
				b, _ := strconv.Atoi(parts[i+4])
				c, i = terminalui.RGB{R: float64(r), G: float64(g), B: float64(b)}, i+4
			} else if parts[i+1] == "5" && i+2 < len(parts) {
				idx, _ := strconv.Atoi(parts[i+2])
				c, i = lpXterm(idx), i+2
			}
			if n == 38 {
				fg = c
			} else {
				bg = c
			}
		case n >= 30 && n <= 37:
			fg = lpXterm(n - 30)
		case n >= 90 && n <= 97:
			fg = lpXterm(n - 90 + 8)
		case n >= 40 && n <= 47:
			bg = lpXterm(n - 40)
		case n >= 100 && n <= 107:
			bg = lpXterm(n - 100 + 8)
		}
	}
	return fg, bg
}

// lpXterm is xterm's default 256-colour table.
func lpXterm(i int) terminalui.RGB {
	base := [16][3]float64{{0, 0, 0}, {205, 0, 0}, {0, 205, 0}, {205, 205, 0}, {0, 0, 238}, {205, 0, 205}, {0, 205, 205}, {229, 229, 229},
		{127, 127, 127}, {255, 0, 0}, {0, 255, 0}, {255, 255, 0}, {92, 92, 255}, {255, 0, 255}, {0, 255, 255}, {255, 255, 255}}
	switch {
	case i < 16:
		return terminalui.RGB{R: base[i][0], G: base[i][1], B: base[i][2]}
	case i < 232:
		level := func(v int) float64 {
			if v == 0 {
				return 0
			}
			return float64(55 + 40*v)
		}
		i -= 16
		return terminalui.RGB{R: level(i / 36), G: level(i / 6 % 6), B: level(i % 6)}
	}
	g := float64(8 + 10*(i-232))
	return terminalui.RGB{R: g, G: g, B: g}
}

func lpContrast(a, b terminalui.RGB) float64 {
	lum := func(c terminalui.RGB) float64 {
		lin := func(v float64) float64 {
			v /= 255
			if v <= 0.04045 {
				return v / 12.92
			}
			return math.Pow((v+0.055)/1.055, 2.4)
		}
		return 0.2126*lin(c.R) + 0.7152*lin(c.G) + 0.0722*lin(c.B)
	}
	x, y := lum(a), lum(b)
	return (max(x, y) + 0.05) / (min(x, y) + 0.05)
}

// lpGraphic reports frames, rules, bars and blanks: graphics, not text.
func lpGraphic(glyph string) bool {
	for _, r := range glyph {
		if r == ' ' || (r >= 0x2500 && r <= 0x259F) || r == '●' {
			continue
		}
		return false
	}
	return true
}

// A card is drawn whole or not at all: at every size each opened corner is
// closed, and a hub that cannot hold its cross falls back to the list with
// every engine still named. 80x24 holds three cards high, not four.
func TestLaunchpadNeverCutsACardOff(t *testing.T) {
	for _, v := range lpVariants() {
		for _, size := range lpSizes {
			for name, screen := range lpScreens(v, size) {
				plain := ansi.Strip(screen)
				if open, shut := strings.Count(plain, "╭"), strings.Count(plain, "╰"); open != shut {
					t.Fatalf("%s %v %s: %d card tops, %d bottoms:\n%s", v.name, size, name, open, shut, plain)
				}
				if strings.HasPrefix(name, "grid") && size[0] >= 74 && size[1] >= 23 && v.caps.UTF8 && !strings.Contains(plain, "╭") {
					t.Fatalf("%s %v %s: an opened grid fell back to the list:\n%s", v.name, size, name, plain)
				}
				if !strings.HasPrefix(name, "hub") || size[1] < 8 {
					continue
				}
				for _, label := range []string{"Codex", "Claude", "Grok", "Kimi Code"}[:hubEngines(name)] {
					if !strings.Contains(plain, label) {
						t.Fatalf("%s %v %s: %s is not drawn:\n%s", v.name, size, name, label, plain)
					}
				}
			}
		}
	}
}

func hubEngines(name string) int {
	n := int(name[len("hub n=")] - '0')
	return n
}

// ↑ opens its grid above the centre, not in the right-hand slot of →.
func TestUpGridOpensAboveTheCentre(t *testing.T) {
	v := lpVariants()[0]
	for _, size := range [][2]int{{132, 36}, {100, 30}, {80, 24}} {
		p := newPicker(allEngines(), nil, v.caps)
		p.useProfile(v.profile)
		withFleet(p)
		p.Update(tea.WindowSizeMsg{Width: size[0], Height: size[1]})
		p.key(slotKeys[3][0])
		frames(p)
		lines := strings.Split(ansi.Strip(p.render()), "\n")
		card, node := -1, -1
		for y, line := range lines {
			if card < 0 && strings.Contains(line, "Kimi Code") && strings.Contains(line, "│") {
				card = y
			}
			if strings.Contains(line, "●") {
				node = y
			}
		}
		if card < 0 || node <= card {
			t.Fatalf("%v: the Kimi card must sit above the origin (card row %d, origin row %d):\n%s", size, card, node, strings.Join(lines, "\n"))
		}
		left := strings.Index(lines[card], "│")
		right := len([]rune(strings.TrimRight(lines[card], " ")))
		if left > p.width/2 || right < p.width/2 {
			t.Fatalf("%v: the Kimi card does not span the centre (cols %d-%d of %d):\n%s", size, left, right, p.width, strings.Join(lines, "\n"))
		}
	}
}
