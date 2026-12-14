package launchpad

import (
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
			if p.nebula() {
				continue // paints a background into every cell itself
			}
			for i, line := range strings.Split(p.render(), "\n") {
				if strings.Contains(line, "\x1b[") && !strings.HasPrefix(line, pal.Canvas) {
					t.Fatalf("%v %dx%d line %d is coloured without the canvas: %q", profile, size[0], size[1], i+1, line)
				}
			}
		}
	}
}
