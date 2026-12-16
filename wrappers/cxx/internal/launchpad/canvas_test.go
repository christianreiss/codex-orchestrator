package launchpad

import (
	"io"
	"regexp"
	"strings"
	"testing"

	tea "charm.land/bubbletea/v2"
	"github.com/charmbracelet/colorprofile"

	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/terminalui"
)

// FR-01: the launchpad's colours are chosen for its canvas. Every layout,
// down to the compact and tiny ones and the frame drawn before the first
// size report, paints that canvas behind each coloured line, so a light
// terminal never shows yellow or cyan text on white.
func TestEveryLaunchpadLayoutPaintsItsCanvas(t *testing.T) {
	for _, profile := range []colorprofile.Profile{colorprofile.TrueColor, colorprofile.ANSI256} {
		pal := terminalui.RichPalette(profile)
		caps := terminalui.Caps{IsTTY: true, UTF8: true, Palette: pal}
		for _, size := range [][2]int{{0, 0}, {40, 6}, {60, 20}, {80, 24}, {132, 36}} {
			p := newPicker(allEngines(), &Selection{Engine: "claude"}, caps)
			p.useProfile(profile)
			if size[0] > 0 {
				p.Update(tea.WindowSizeMsg{Width: size[0], Height: size[1]})
			}
			// The nebula lights every cell from its field, the canvas where no
			// cloud reaches: each line opens on a 24-bit background.
			opens := func(line string) bool { return strings.HasPrefix(line, pal.Canvas) }
			if p.nebula() {
				opens = nebulaBackground.MatchString
			}
			for i, line := range strings.Split(p.render(), "\n") {
				if strings.Contains(line, "\x1b[") && !opens(line) {
					t.Fatalf("%v %dx%d line %d is coloured without the canvas: %q", profile, size[0], size[1], i+1, line)
				}
			}
		}
	}
}

// nebulaBackground is a line whose first escape sets a 24-bit background.
var nebulaBackground = regexp.MustCompile(`^\x1b\[[0-9;]*48;2;`)

// frames renders until the reveal settles.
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

// A truecolor profile found by Bubble Tea (tmux info, terminfo) upgrades a
// palette the environment alone resolved more cautiously, and a truecolor
// terminal with room wears the nebula.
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
