package terminalui

import (
	"math"
	"strings"
)

// The card's nebula skin is the launchpad's truecolor look applied to the
// startup and status card: a frame that glows from the engine's colour into
// the border, section rules that fade out, heat-graded quota bars with a
// forecast ghost, and a spaced gradient title. It changes colour and a few
// glyphs only, never the visible width or the number of lines, so every
// layout rule of the plain card still holds. Anything short of 24-bit colour
// with Unicode keeps the plain card.

const nebReset = "\033[0m"

// nebulaOn reports whether caps can carry the skin.
func nebulaOn(caps Caps) bool {
	return caps.TrueColor && caps.IsTTY && !caps.NoColor && !caps.Dumb && caps.UTF8 && caps.Palette.Reset != ""
}

type nebula struct {
	accent, hot, violet, cyan   RGB
	text, muted, border, canvas RGB
	green, teal, yellow, amber  RGB
	orange, red, warm, white    RGB
	pink                        RGB
}

func newNebula(caps Caps) *nebula {
	if !nebulaOn(caps) {
		return nil
	}
	accent := themeRGB(caps.Theme)
	white := RGB{R: 255, G: 255, B: 255}
	return &nebula{
		accent: accent, hot: accent.Mix(white, 0.35),
		violet: HexRGB(hexViolet), cyan: HexRGB(hexCyan), pink: HexRGB(hexPink),
		text: HexRGB(HexText), muted: HexRGB(hexMuted), border: HexRGB(HexBorder), canvas: HexRGB(HexCanvas),
		green: HexRGB(hexGreen), teal: HexRGB(hexGreen).Mix(HexRGB(hexCyan), 0.45),
		yellow: HexRGB(hexYellow), amber: HexRGB(hexAmber), orange: HexRGB(hexOrange), red: HexRGB(hexRed),
		warm:  RGB{R: 255, G: 236, B: 210},
		white: white,
	}
}

func themeRGB(t Theme) RGB {
	switch t {
	case ThemePink:
		return HexRGB(hexPink)
	case ThemeViolet:
		return HexRGB(hexViolet)
	case ThemeGreen:
		return HexRGB(hexGreen)
	case ThemeCyan:
		return HexRGB(hexCyan)
	case ThemeAmber:
		return HexRGB(hexAmber)
	}
	return HexRGB(hexOrange)
}

func paint(c RGB, s string) string { return c.FG() + s + nebReset }

func paintBold(c RGB, s string) string { return "\033[1m" + c.FG() + s + nebReset }

// shade paints every cell of s with its own colour from stops, left to right.
func shade(s string, stops []RGB) string {
	runes := []rune(s)
	if len(runes) == 0 {
		return ""
	}
	var b strings.Builder
	for i, r := range runes {
		t := 0.0
		if len(runes) > 1 {
			t = float64(i) / float64(len(runes)-1)
		}
		b.WriteString(Gradient(stops, t).FG())
		b.WriteRune(r)
	}
	b.WriteString(nebReset)
	return b.String()
}

// edge draws a top or bottom frame edge. The top glows from the engine
// colour at the left into the border; the bottom mirrors it, so the light
// runs diagonally across the card.
func (n *nebula) edge(left, h, right string, width int, top bool) string {
	inner := max(0, width-2)
	stops := []RGB{n.hot, n.accent, n.accent.Mix(n.border, 0.55), n.border.Mix(n.canvas, 0.25)}
	if !top {
		stops = []RGB{n.border.Mix(n.canvas, 0.25), n.accent.Mix(n.border, 0.55), n.accent, n.hot}
	}
	return shade(left+strings.Repeat(h, inner)+right, stops)
}

// sides are the vertical bars of row y of rows: the left bar fades from the
// accent down into the border, the right bar the other way round.
func (n *nebula) sides(y, rows int) (RGB, RGB) {
	t := 0.0
	if rows > 1 {
		t = float64(y) / float64(rows-1)
	}
	left := Gradient([]RGB{n.accent, n.accent.Mix(n.border, 0.6), n.border}, t)
	right := Gradient([]RGB{n.border, n.accent.Mix(n.border, 0.6), n.accent}, t)
	return left, right
}

// divider is a section label behind a small square, then a rule that fades
// from the accent into the canvas.
func (n *nebula) divider(label string, inner int, caps Caps) string {
	label = TruncateText(strings.ToUpper(CleanInline(label)), max(1, inner-4), caps)
	head := paint(n.accent, "▪") + " " + paintBold(n.accent.Mix(n.text, 0.45), label) + " "
	rule := max(0, inner-2-VisibleWidth(label)-1)
	return head + shade(strings.Repeat("─", rule), []RGB{n.accent.Mix(n.border, 0.35), n.border, n.border.Mix(n.canvas, 0.7)})
}

// title spaces a word and runs the engine colour through pink into cyan.
func (n *nebula) title(word string, spaced bool) string {
	if spaced {
		var b strings.Builder
		for i, r := range word {
			if i > 0 {
				b.WriteByte(' ')
			}
			b.WriteRune(r)
		}
		word = b.String()
	}
	stops := []RGB{n.accent, n.pink.Mix(n.accent, 0.35), n.cyan}
	runes := []rune(word)
	letters := 0
	for _, r := range runes {
		if r != ' ' {
			letters++
		}
	}
	var b strings.Builder
	li := 0
	for _, r := range runes {
		if r == ' ' {
			b.WriteByte(' ')
			continue
		}
		t := 0.0
		if letters > 1 {
			t = float64(li) / float64(letters-1)
		}
		b.WriteString(Gradient(stops, t).Mix(n.text, 0.2).FG())
		b.WriteRune(r)
		li++
	}
	b.WriteString(nebReset)
	return b.String()
}

// model renders "model/effort": the model bright, the effort in a warm glow.
func (n *nebula) model(text string) string {
	base, effort, ok := strings.Cut(text, "/")
	if !ok {
		return paintBold(n.white.Mix(n.text, 0.3), text)
	}
	return paintBold(n.white.Mix(n.text, 0.3), base) + paint(n.muted, "/") + paintBold(n.warm.Mix(n.accent, 0.35), effort)
}

// meta paints a dim context line whose separators glow in the accent.
func (n *nebula) meta(line string) string {
	parts := strings.Split(line, "·")
	for i, p := range parts {
		parts[i] = paint(n.muted, p)
	}
	return strings.Join(parts, paint(n.accent.Mix(n.muted, 0.35), "·"))
}

// heat is the colour of a bar cell at position p (0..1) of the bar: cool
// teal through green, then yellow, orange and red towards the full end.
func (n *nebula) heat(p float64) RGB {
	return Gradient([]RGB{n.teal, n.green, n.green, n.yellow, n.orange, n.red}, p)
}

// nebulaBarSpec is everything one heat bar needs.
type nebulaBarSpec struct {
	Used      int
	Width     int
	Elapsed   float64 // pace position 0..1, or -1 without a pace marker
	Projected int     // forecast % at reset, 0 = none
	Tone      Tone    // tone of the forecast ghost
	AtLimit   bool
	Stale     bool
}

var eighths = []string{"", "▏", "▎", "▍", "▌", "▋", "▊", "▉"}

// bar renders a heat-graded block bar with sub-cell precision, the pace
// marker, a forecast ghost up to the projected use and a faint track.
func (n *nebula) bar(s nebulaBarSpec) string {
	width := max(1, s.Width)
	exact := float64(clampPct(s.Used)) / 100 * float64(width)
	full := int(exact)
	part := int(math.Round((exact - float64(full)) * 8))
	if part == 8 {
		full, part = full+1, 0
	}
	full = min(full, width)
	tick := -1
	if s.Elapsed >= 0 {
		tick = max(0, min(width-1, int(math.Round(s.Elapsed*float64(width)))-1))
	}
	ghostEnd := full
	overflow := false
	if s.Projected > s.Used && !s.Stale {
		ghostEnd = min(width, int(math.Round(float64(min(s.Projected, 100))/100*float64(width))))
		overflow = s.Projected > 100
	}
	ghost := n.muted
	switch s.Tone {
	case ToneWarn:
		ghost = n.orange
	case ToneFail:
		ghost = n.red
	}
	var b strings.Builder
	for i := 0; i < width; i++ {
		p := (float64(i) + 0.5) / float64(width)
		col := n.heat(p)
		if s.AtLimit {
			col = n.red.Mix(n.orange, 0.25*(1-p))
		} else if s.Elapsed >= 0 && i > tick && i < full {
			// Ahead of the pace: the overspent stretch runs hot.
			col = col.Mix(n.orange, 0.55)
		}
		if s.Stale {
			col = n.muted.Mix(n.border, 0.3)
		}
		glyph, c := "", col
		switch {
		case i == tick:
			glyph, c = "┃", n.white.Mix(n.text, 0.2)
		case i < full:
			glyph = "█"
			if i == full-1 && part == 0 && !s.Stale {
				c = col.Mix(n.white, 0.25)
			}
		case i == full && part > 0:
			glyph = eighths[part]
			c = col.Mix(n.white, 0.25)
			if s.Stale {
				c = col
			}
		case i < ghostEnd:
			glyph, c = "░", ghost.Mix(n.canvas, 0.35)
			if overflow && i == width-1 {
				glyph, c = "▸", n.red
			}
		default:
			glyph, c = "─", n.border.Mix(n.canvas, 0.35)
		}
		b.WriteString(c.FG())
		b.WriteString(glyph)
	}
	b.WriteString(nebReset)
	return b.String()
}
