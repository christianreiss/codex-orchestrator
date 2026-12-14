package terminalui

import (
	"math"
	"strings"
)

// The card's truecolor skin (docs/terminal-design.md): a neutral frame whose
// left rule and prefix carry the engine persona colour and nothing else does,
// section rules in the border colour, and quota bars coloured by consequence
// (room is the primary blue at every level; only a window at its limit with
// no account left to switch to is the failure colour) with a forecast ghost. Status colours are the console's
// dark tokens. It changes colour and a few glyphs only, never the visible
// width or the number of lines, so every layout rule of the plain card still
// holds. Anything short of 24-bit colour with Unicode keeps the plain card.

const nebReset = "\033[0m"

// nebulaOn reports whether caps can carry the skin.
func nebulaOn(caps Caps) bool {
	return caps.TrueColor && caps.IsTTY && !caps.NoColor && !caps.Dumb && caps.UTF8 && caps.Palette.Reset != ""
}

type nebula struct {
	accent                      RGB // the engine persona colour
	text, muted, border, canvas RGB
	ok, warn, fail, info        RGB // the console's status tokens
	white                       RGB
}

func newNebula(caps Caps) *nebula {
	if !nebulaOn(caps) {
		return nil
	}
	accent := themeRGB(caps.Theme)
	white := RGB{R: 255, G: 255, B: 255}
	return &nebula{
		accent: accent,
		text:   HexRGB(HexText), muted: HexRGB(hexMuted), border: HexRGB(HexBorder), canvas: HexRGB(HexCanvas),
		ok: HexRGB(hexStatusOK), warn: HexRGB(hexStatusWarn), fail: HexRGB(hexStatusFail), info: HexRGB(hexStatusInfo),
		white: white,
	}
}

func themeRGB(t Theme) RGB {
	switch t {
	case ThemePink:
		return HexRGB(hexPink)
	case ThemeViolet:
		return HexRGB(hexPersonaClaude)
	case ThemeGreen:
		return HexRGB(hexGreen)
	case ThemeCyan:
		return HexRGB(hexPersonaGrok)
	case ThemeAmber:
		return HexRGB(hexPersonaKimi)
	}
	return HexRGB(hexPersonaCodex)
}

func paint(c RGB, s string) string { return c.FG() + s + nebReset }

func paintBold(c RGB, s string) string { return "\033[1m" + c.FG() + s + nebReset }

// edge draws a top or bottom frame edge: the neutral border colour with the
// persona colour on the corner where the left rule starts or ends.
func (n *nebula) edge(left, h, right string, width int) string {
	inner := max(0, width-2)
	return paintBold(n.accent, left) + paint(n.border, strings.Repeat(h, inner)+right)
}

// sides are the vertical bars of every row: the persona rule on the left,
// the neutral border on the right.
func (n *nebula) sides() (RGB, RGB) { return n.accent, n.border }

// divider is a section label in sentence case, then a quiet rule to the edge.
func (n *nebula) divider(label string, inner int, caps Caps) string {
	label = TruncateText(CleanInline(label), max(1, inner-4), caps)
	rule := max(0, inner-VisibleWidth(label)-1)
	return paintBold(n.text, label) + " " + paint(n.border, strings.Repeat("─", rule))
}

// meta paints a dim context line with muted separators.
func (n *nebula) meta(line string) string { return paint(n.muted, line) }

// consequence is the colour a quota bar takes for its tone: room left is the
// primary blue, a hot window the warning colour, the limit the failure colour.
func (n *nebula) consequence(t Tone) RGB {
	switch t {
	case ToneFail:
		return n.fail
	case ToneWarn:
		return n.warn
	}
	return n.info
}

// nebulaBarSpec is everything one heat bar needs.
type nebulaBarSpec struct {
	Used      int
	Width     int
	Elapsed   float64 // pace position 0..1, or -1 without a pace marker
	Projected int     // forecast % at reset, 0 = none
	Tone      Tone    // tone of the forecast ghost
	Level     Tone    // consequence of the used share; colours the fill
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
		ghost = n.warn
	case ToneFail:
		ghost = n.fail
	}
	level := s.Level
	if s.AtLimit {
		level = ToneFail
	}
	fill := n.consequence(level)
	var b strings.Builder
	for i := 0; i < width; i++ {
		col := fill
		if level == ToneOK && s.Elapsed >= 0 && i > tick && i < full {
			// Ahead of the pace: the overspent stretch takes the warning colour.
			col = n.warn
		}
		if s.Stale {
			col = n.muted.Mix(n.border, 0.3)
		}
		glyph, c := "", col
		switch {
		case i == tick:
			glyph, c = "┃", n.text
		case i < full:
			glyph = "█"
		case i == full && part > 0:
			glyph = eighths[part]
		case i < ghostEnd:
			glyph, c = "░", ghost.Mix(n.canvas, 0.35)
			if overflow && i == width-1 {
				glyph, c = "▸", n.fail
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
