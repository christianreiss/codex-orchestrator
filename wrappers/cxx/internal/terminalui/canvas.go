package terminalui

import "strings"

// The wrapper's colours are authored for one dark surface, the card canvas
// (HexCanvas). A terminal's own background is unknown: macOS Terminal, GNOME's
// light profiles and Solarized Light are white or cream, and asking the
// terminal (OSC 11) can block or leave a late answer in the engine's input. So
// every coloured line paints the canvas behind itself instead. Contrast then
// depends only on the pair the wrapper chose, which passes WCAG AA, and the
// output reads the same on a white and on a black terminal. Plain output
// (NO_COLOR, --minimal, pipes) has no palette and is never painted.

const sgrReset = "\x1b[0m"

// onCanvas paints the canvas behind one physical line and gives its unstyled
// runs the card's text colour, so a light terminal's dark default text never
// lands on the dark canvas. Every reset inside the line re-applies both, and
// the line ends with a full reset: the background never crosses a newline or
// an erase, where a terminal would fill the rest of the row with it.
func onCanvas(caps Caps, line string) string {
	p := caps.Palette
	if p.Canvas == "" || line == "" || !paintsCanvas(caps) {
		return line
	}
	base := p.Canvas + p.Text
	line = strings.ReplaceAll(line, sgrReset, sgrReset+base)
	line = strings.ReplaceAll(line, "\x1b[m", "\x1b[m"+base)
	if trimmed, ok := strings.CutSuffix(line, sgrReset+base); ok {
		return base + trimmed + sgrReset
	}
	return base + line + sgrReset
}

// canvasBlock paints every line of s (one or more lines, with or without a
// trailing newline) on the canvas, padded to the widest line so a multi-line
// message reads as one surface. Empty lines stay empty.
func canvasBlock(caps Caps, s string) string {
	return canvasBlockAtLeast(caps, s, 0)
}

// canvasBlockAtLeast is canvasBlock with every line padded to at least minWidth
// columns, so consecutive blocks (notices printed one after another) share one
// right edge instead of each ending at its own longest line.
func canvasBlockAtLeast(caps Caps, s string, minWidth int) string {
	if caps.Palette.Canvas == "" || s == "" || !paintsCanvas(caps) {
		return s
	}
	trailing := strings.HasSuffix(s, "\n")
	lines := strings.Split(strings.TrimSuffix(s, "\n"), "\n")
	widest := minWidth
	for _, line := range lines {
		widest = max(widest, VisibleWidth(line))
	}
	for i, line := range lines {
		if line == "" {
			continue
		}
		lines[i] = onCanvas(caps, line+strings.Repeat(" ", widest-VisibleWidth(line)))
	}
	out := strings.Join(lines, "\n")
	if trailing {
		out += "\n"
	}
	return out
}

// paintsCanvas is false wherever colour is off, whatever palette a caller
// left behind: plain output never carries a background.
func paintsCanvas(caps Caps) bool {
	return caps.IsTTY && !caps.NoColor && !caps.Dumb
}
