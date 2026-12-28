// Package terminalui provides one terminal visual system for both engines.
// Capability detection, text safety, layout, and colors live here so the two
// launchers cannot drift as new status and control surfaces are added.
//
// Output goes to stderr — stdout is reserved for upstream Codex passthrough.
package terminalui

import (
	"image/color"
	"io"
	"os"
	"strings"
	"sync"
	"sync/atomic"
	"unicode"

	"charm.land/lipgloss/v2"
	"github.com/charmbracelet/colorprofile"
	"github.com/charmbracelet/x/ansi"
	"golang.org/x/term"
)

// Theme governs the banner colour. The hint comes from the baked config.
// The slots are named after the engine whose persona colour they carry:
// ThemeCodex (teal), ThemeViolet Claude, ThemeGrok (olive), ThemeKimi
// (magenta). ThemePink is the admin's opt-in override of the Codex colour.
type Theme int

const (
	ThemeAuto Theme = iota
	ThemeCodex
	ThemePink
	ThemeViolet
	ThemeGreen
	ThemeGrok
	ThemeKimi
)

// Palette is the resolved ANSI colour table. All fields are valid escape
// strings (or empty when colour is disabled).
type Palette struct {
	Canvas        string
	Shadow        string
	Surface       string
	SurfaceActive string
	Text          string
	Border        string
	Bold          string
	Dim           string
	Reset         string
	Green         string
	Yellow        string
	Orange        string
	Pink          string
	Violet        string
	Amber         string
	Cyan          string
	Blue          string
	Magenta       string
	Red           string
	// Status colours (success, warning, failure, information) come from the
	// console's dark design tokens and are drawn on the canvas only. The
	// hues above stay persona accents (Green is also an accent theme).
	OK        string
	Warn      string
	Fail      string
	Info      string
	ClearLine string
}

// Caps describes terminal capabilities relevant to rendering.
type Caps struct {
	IsTTY   bool
	NoColor bool
	Dumb    bool
	UTF8    bool
	// TrueColor reports a 24-bit colour terminal (tmux only with RGB): the
	// card then wears the nebula skin. Never set without a palette.
	TrueColor bool
	Columns   int
	Rows      int // measured height of the terminal; 0 when unknown
	Theme     Theme
	Palette   Palette
	BannerSym BannerGlyphs
}

// BannerGlyphs swaps the box/bar glyphs to ASCII on dumb terminals.
type BannerGlyphs struct {
	Fill     string // █
	Empty    string // ░
	BoxTL    string // ╭
	BoxTR    string // ╮
	BoxBL    string // ╰
	BoxBR    string // ╯
	BoxH     string // ─
	BoxV     string // │
	BarFill  string // █
	BarEmpty string // ░
	DotOK    string // ●
	DotWarn  string // ●
	DotFail  string // ●
	DotUp    string // ↑ (this run synced)
	IconOK   string // ✓ (ASCII ok)
	IconWarn string // ! (ASCII warn)
	IconFail string // × (ASCII FAIL)
}

// forceMinimal is the process-wide --minimal switch. The flag is parsed once
// per invocation, but notices and prompts detect capabilities deep inside
// lifecycle and quota code that never sees the flag.
var forceMinimal atomic.Bool

// SetForceMinimal applies (or clears) explicit --minimal for every later
// DetectCaps/DetectCapsFor call in this process.
func SetForceMinimal(on bool) { forceMinimal.Store(on) }

// DetectCaps inspects stderr + env to resolve the colour palette and glyphs.
// adminTheme is the hint baked into config (auto, auto-pink, light, dark,
// bright-pink, dark-pink — anything else falls back to auto).
func DetectCaps(adminTheme string) Caps {
	return detectCaps(int(os.Stderr.Fd()), adminTheme)
}

// DetectCapsFor resolves capabilities for the stream that will actually be
// rendered. This keeps `status >file` and tests from inheriting stderr's TTY
// state while preserving DetectCaps for stderr-only progress paths.
func DetectCapsFor(w io.Writer, adminTheme string) Caps {
	if f, ok := w.(*os.File); ok {
		return detectCaps(int(f.Fd()), adminTheme)
	}
	// A generic writer has no terminal descriptor. Treat it as redirected
	// output instead of accidentally inheriting stderr's TTY state.
	return detectCaps(-1, adminTheme)
}

// MinimalCaps forces the deterministic, portable rendering path even when the
// destination is an otherwise capable TTY. Explicit --minimal must be stronger
// than terminal auto-detection: no colour, Unicode glyphs, or framed cards.
func MinimalCaps(caps Caps) Caps {
	caps.IsTTY = false
	caps.NoColor = true
	caps.Dumb = true
	caps.UTF8 = false
	caps.TrueColor = false
	caps.Palette = Palette{}
	return caps
}

func detectCaps(fd int, adminTheme string) Caps {
	caps := detectTerminalCaps(fd, adminTheme)
	if forceMinimal.Load() {
		return MinimalCaps(caps)
	}
	return caps
}

func detectTerminalCaps(fd int, adminTheme string) Caps {
	noColor := os.Getenv("NO_COLOR") != ""
	termEnv := strings.ToLower(os.Getenv("TERM"))
	dumb := termEnv == "dumb" || termEnv == ""
	isTTY := term.IsTerminal(fd)
	utf8 := looksUTF8()
	cols, rows := 80, 0
	measuredWidth := false
	if isTTY {
		if w, h, err := term.GetSize(fd); err == nil && w > 0 {
			cols, rows = w, h
			measuredWidth = true
		}
	}
	if v := os.Getenv("COLUMNS"); v != "" && !measuredWidth {
		// COLUMNS is a fallback for redirected/test writers. A measured PTY
		// width always wins because shell metadata can be stale after resize.
		if n := atoiSafe(v); n > 0 {
			cols = n
		}
	}

	pal := Palette{}
	trueColor := false
	if isTTY && !noColor && !dumb {
		profile := colourProfile()
		pal = richPalette(profile)
		trueColor = profile == colorprofile.TrueColor
	}

	theme := resolveTheme(adminTheme)

	return Caps{
		IsTTY: isTTY, NoColor: noColor, Dumb: dumb, UTF8: utf8, TrueColor: trueColor,
		Columns: cols, Rows: rows, Theme: theme, Palette: pal, BannerSym: bannerGlyphs(dumb || !utf8),
	}
}

// bannerGlyphs is the frame and bar glyph set: Unicode, or the ASCII one for a
// dumb terminal or a locale without UTF-8.
func bannerGlyphs(ascii bool) BannerGlyphs {
	if ascii {
		return BannerGlyphs{
			Fill: "#", Empty: "-",
			BoxTL: "+", BoxTR: "+", BoxBL: "+", BoxBR: "+", BoxH: "-", BoxV: "|",
			BarFill: "#", BarEmpty: "-",
			DotOK: "*", DotWarn: "*", DotFail: "*",
			DotUp:  "^",
			IconOK: "ok", IconWarn: "warn", IconFail: "FAIL",
		}
	}
	return BannerGlyphs{
		Fill: "█", Empty: "░",
		BoxTL: "╭", BoxTR: "╮", BoxBL: "╰", BoxBR: "╯", BoxH: "─", BoxV: "│",
		BarFill: "━", BarEmpty: "─",
		DotOK: "●", DotWarn: "●", DotFail: "●",
		DotUp:  "↑",
		IconOK: "✓", IconWarn: "!", IconFail: "×",
	}
}

// Design tokens. One colour table serves both engines; each value is authored
// as 24-bit and downsampled to what the terminal advertises, so a 256- or
// 16-colour terminal gets the nearest match instead of a different palette.
const (
	hexGreen   = "#34D399"
	hexYellow  = "#FBBF24"
	hexOrange  = "#FF8A3D"
	hexPink    = "#F472B6"
	hexViolet  = "#A78BFA"
	hexAmber   = "#f59e0b"
	hexCyan    = "#22D3EE"
	hexBlue    = "#60A5FA"
	hexMagenta = "#E879F9"
	hexRed     = "#F87171"
	hexMuted   = "#8B90A5"
)

// Persona tokens: the one identity colour of each engine, shared with the
// console and the phone app (docs/terminal-design.md). The card draws them
// on its own dark canvas, so only the dark-theme value is ever shown. They
// stay at least ΔE2000 15 away from every status token, from the muted ink
// and from each other, and under a colour-vision simulation 8 from warning
// and danger and 6 from success, primary, the muted ink and each other;
// persona_palette_test.go holds the numbers. The values equal the dark column
// of docs/contracts/status-terms.json.
const (
	hexPersonaCodex  = "#3FC4DE" // teal
	hexPersonaClaude = "#9D74FB" // violet
	hexPersonaGrok   = "#9B9931" // olive
	hexPersonaKimi   = "#CD79C2" // magenta
)

// Status tokens, converted from the console's dark theme
// (frontend/src/lib/styles/tokens.css) so the terminal and the console say
// "warning" in the same colour. They are drawn on the card canvas, which is
// the console's dark surface, never on the terminal's own background.
const (
	hexStatusOK   = "#2FC666" // .dark --success     142 62% 48%
	hexStatusWarn = "#FABD42" // .dark --warning      40 95% 62%
	hexStatusFail = "#ED7878" // .dark --destructive   0 76% 70%
	hexStatusInfo = "#61A6FA" // .dark --info        213 94% 68%

	// hexPromptMuted is the one grey that reads at 4.5:1 on white and on
	// black, for prompt text drawn on the terminal's own background.
	hexPromptMuted = "#767676"
	// hexPromptMutedOnCanvas is the same role for a prompt drawn on the card
	// canvas: 4.5:1 and better on HexCanvas.
	hexPromptMutedOnCanvas = "#9AA3B5"
)

// Exported design tokens for renderers that blend colours per cell, such as
// the launchpad's nebula. richPalette draws from the same values.
const (
	HexCanvas = "#0B0E14"
	HexText   = "#E5E9F0"
	HexBorder = "#485367"
	HexCodex  = hexPersonaCodex
	HexClaude = hexPersonaClaude
	HexGrok   = hexPersonaGrok
	HexKimi   = hexPersonaKimi
)

// tmuxProfile asks tmux whether it forwards RGB; replaceable in tests. It
// runs `tmux info`, so a process asks once (caps are detected many times).
var (
	tmuxProfile     = colorprofile.Tmux
	tmuxProfileOnce sync.Once
	tmuxProfileMemo colorprofile.Profile
)

func memoTmuxProfile(env []string) colorprofile.Profile {
	tmuxProfileOnce.Do(func() { tmuxProfileMemo = tmuxProfile(env) })
	return tmuxProfileMemo
}

// RichPalette is the colour table for an output known to render profile p.
// The launchpad learns the profile from Bubble Tea, which also asks terminfo
// and tmux, so it can be deeper than the environment check behind DetectCaps.
func RichPalette(p colorprofile.Profile) Palette { return richPalette(p) }

// colourProfile resolves colour depth only. Whether colour is used at all is
// decided by detectCaps (TTY, TERM, NO_COLOR, --minimal) and never delegated,
// so the wrapper and the prompt library cannot disagree about plain output.
func colourProfile() colorprofile.Profile {
	env := os.Environ()
	p := TmuxTrueColorGuard(colorprofile.Env(env), env, memoTmuxProfile)
	if p < colorprofile.ANSI {
		p = colorprofile.ANSI
	}
	return p
}

func richPalette(p colorprofile.Profile) Palette {
	if p <= colorprofile.ANSI {
		return ansi16Palette()
	}
	fg := func(hex string) string { return sgrForeground(p, lipgloss.Color(hex)) }
	bg := func(hex string) string { return ansi.Style{}.BackgroundColor(p.Convert(lipgloss.Color(hex))).String() }
	return Palette{
		Canvas: bg(HexCanvas), Shadow: fg("#05070B"),
		Surface: bg("#141820"), SurfaceActive: bg("#252B38"),
		Text: fg(HexText), Border: fg(HexBorder),
		Bold:      "\033[1m",
		Dim:       fg(hexMuted),
		Reset:     "\033[0m",
		Green:     fg(hexGreen),
		Yellow:    fg(hexYellow),
		Orange:    fg(hexPersonaCodex),
		Pink:      fg(hexPink),
		Violet:    fg(hexPersonaClaude),
		Cyan:      fg(hexPersonaGrok),
		Amber:     fg(hexPersonaKimi),
		Blue:      fg(hexBlue),
		Magenta:   fg(hexMagenta),
		Red:       fg(hexRed),
		OK:        fg(hexStatusOK),
		Warn:      fg(hexStatusWarn),
		Fail:      fg(hexStatusFail),
		Info:      fg(hexStatusInfo),
		ClearLine: "\033[K",
	}
}

// ansi16Palette names the 16-colour slots directly. Only two of the four
// persona colours fit beside the status colours at 4.5:1 on black (Codex
// cyan, Claude bright magenta). Grok and Kimi fall back to the text colour,
// so their prefix and the word on the card carry the identity: xterm's olive
// slot 33 is the yellow beside the warning slot 93, and no free slot reaches
// 4.5:1 on black (94 is 4.43, 35 is 4.48).
// Converting the 24-bit tokens picks the nearest slot of xterm's default
// table, which turned the card text and the muted grey into blues that are
// unreadable on the black canvas. The terminal's theme decides the exact
// colours of these slots; bright slots on black are the readable pairing in
// common themes.
func ansi16Palette() Palette {
	sgr := func(n string) string { return "\033[" + n + "m" }
	return Palette{
		Canvas: sgr("40"), Shadow: sgr("30"),
		Surface: sgr("40"), SurfaceActive: sgr("44"),
		Text: sgr("97"), Border: sgr("90"),
		Bold: "\033[1m", Dim: sgr("37"), Reset: "\033[0m",
		Green: sgr("92"), Yellow: sgr("93"), Orange: sgr("36"), Pink: sgr("95"),
		Violet: sgr("95"), Cyan: sgr("97"), Amber: sgr("97"), Blue: sgr("94"),
		Magenta: sgr("95"), Red: sgr("91"),
		OK: sgr("92"), Warn: sgr("93"), Fail: sgr("91"), Info: sgr("96"),
		ClearLine: "\033[K",
	}
}

func sgrForeground(p colorprofile.Profile, c color.Color) string {
	c = p.Convert(c)
	if c == nil {
		return ""
	}
	return ansi.Style{}.ForegroundColor(c).String()
}

func resolveTheme(hint string) Theme {
	switch strings.ToLower(strings.TrimSpace(hint)) {
	case "auto-pink", "bright-pink", "dark-pink":
		return ThemePink
	default:
		return ThemeCodex
	}
}

func looksUTF8() bool {
	for _, k := range []string{"LC_ALL", "LC_CTYPE", "LANG"} {
		v := strings.ToLower(os.Getenv(k))
		if v != "" {
			return strings.Contains(v, "utf-8") || strings.Contains(v, "utf8")
		}
	}
	return false
}

// maxAtoiSafe bounds terminal-width overrides. Larger values are almost
// certainly corrupt input and could otherwise drive huge allocations.
const maxAtoiSafe = 1000

func atoiSafe(s string) int {
	n := 0
	for _, c := range s {
		if c < '0' || c > '9' {
			return 0
		}
		n = n*10 + int(c-'0')
		if n > maxAtoiSafe {
			return 0
		}
	}
	return n
}

// StripANSI removes terminal escape sequences, including CSI colour/cursor
// controls and OSC title/hyperlink payloads. Dynamic server values pass
// through this before rendering, so an untrusted label cannot repaint the
// terminal or forge another row.
func StripANSI(s string) string {
	if !strings.ContainsRune(s, '\x1b') {
		return s
	}
	var b strings.Builder
	b.Grow(len(s))
	for i := 0; i < len(s); {
		if s[i] != 0x1b {
			b.WriteByte(s[i])
			i++
			continue
		}
		i++
		if i >= len(s) {
			break
		}
		switch s[i] {
		case '[': // CSI: parameters/intermediates followed by a final byte.
			i++
			for i < len(s) && (s[i] < 0x40 || s[i] > 0x7e) {
				i++
			}
			if i < len(s) {
				i++
			}
		case ']', 'P', 'X', '^', '_': // OSC/DCS/SOS/PM/APC until BEL or ST.
			i++
			for i < len(s) {
				if s[i] == 0x07 {
					i++
					break
				}
				if s[i] == 0x1b && i+1 < len(s) && s[i+1] == '\\' {
					i += 2
					break
				}
				i++
			}
		default:
			// Two-byte escape or a character-set sequence with intermediate
			// bytes. Consume the complete sequence, never its payload text.
			for i < len(s) && s[i] >= 0x20 && s[i] <= 0x2f {
				i++
			}
			if i < len(s) {
				i++
			}
		}
	}
	return b.String()
}

// VisibleWidth approximates the printed column width of s, treating the
// engine spark glyph and emoji-like wide glyphs as width 2 and ANSI as 0.
func VisibleWidth(s string) int {
	s = StripANSI(s)
	if printableASCII(s) {
		return len(s)
	}
	runes := []rune(s)
	width := 0
	for i := 0; i < len(runes); {
		next, cells := nextCluster(runes, i)
		width += cells
		i = next
	}
	return width
}

// Most status fields are printable ASCII. Keep their width and sanitization
// paths allocation-free while Unicode and terminal controls retain the full
// grapheme-aware validation below.
func printableASCII(s string) bool {
	for i := 0; i < len(s); i++ {
		if s[i] < 0x20 || s[i] > 0x7e {
			return false
		}
	}
	return true
}

func isWide(r rune) bool {
	if r >= 0x1100 && r <= 0x115F {
		return true
	}
	if r >= 0x2E80 && r <= 0x9FFF {
		return true
	}
	if r >= 0xAC00 && r <= 0xD7A3 {
		return true
	}
	if r >= 0xF900 && r <= 0xFAFF {
		return true
	}
	if r >= 0xFE30 && r <= 0xFE4F {
		return true
	}
	if r >= 0xFF00 && r <= 0xFF60 {
		return true
	}
	if r >= 0x1F300 && r <= 0x1FAFF {
		return true
	}
	return false
}

// nextCluster returns the next printable cluster boundary and its terminal
// cell width. It covers combining marks, variation selectors, emoji modifiers,
// regional-indicator flags, and ZWJ emoji sequences without pulling a large
// Unicode dependency into the static wrappers.
func nextCluster(runes []rune, start int) (int, int) {
	if start >= len(runes) {
		return start, 0
	}
	r := runes[start]
	if isZeroWidthRune(r) || unicode.IsControl(r) {
		return start + 1, 0
	}
	width := baseRuneWidth(r)
	i := start + 1
	if isRegionalIndicator(r) && i < len(runes) && isRegionalIndicator(runes[i]) {
		return i + 1, 2
	}
	for i < len(runes) {
		switch {
		case isVariationSelector(runes[i]):
			if runes[i] == 0xfe0f && width < 2 {
				width = 2
			}
			i++
		case isCombiningRune(runes[i]) || isEmojiModifier(runes[i]):
			i++
		case runes[i] == 0x200d && i+1 < len(runes):
			// A ZWJ joins the next base into this same displayed glyph.
			i += 2
			if width < 2 {
				width = 2
			}
		default:
			return i, width
		}
	}
	return i, width
}

func baseRuneWidth(r rune) int {
	if r == '⚡' || isWide(r) || isRegionalIndicator(r) {
		return 2
	}
	return 1
}

func isZeroWidthRune(r rune) bool {
	return r == 0 || r == 0x200d || isCombiningRune(r) || isVariationSelector(r) || isEmojiModifier(r)
}

func isCombiningRune(r rune) bool {
	return unicode.Is(unicode.Mn, r) || unicode.Is(unicode.Mc, r) || unicode.Is(unicode.Me, r)
}

func isVariationSelector(r rune) bool {
	return (r >= 0xfe00 && r <= 0xfe0f) || (r >= 0xe0100 && r <= 0xe01ef)
}

func isEmojiModifier(r rune) bool { return r >= 0x1f3fb && r <= 0x1f3ff }

func isRegionalIndicator(r rune) bool { return r >= 0x1f1e6 && r <= 0x1f1ff }

// PadRight pads s with spaces on the right so its visible width reaches width.
func PadRight(s string, width int) string {
	w := VisibleWidth(s)
	if w >= width {
		return s
	}
	return s + strings.Repeat(" ", width-w)
}

// BannerColor picks the banner colour based on theme. Falls back to bold-only
// when colour is disabled.
func (c Caps) BannerColor() string {
	switch c.Theme {
	case ThemePink:
		return c.Palette.Pink + c.Palette.Bold
	case ThemeViolet:
		return c.Palette.Violet + c.Palette.Bold
	case ThemeGreen:
		return c.Palette.Green + c.Palette.Bold
	case ThemeKimi:
		return c.Palette.Amber + c.Palette.Bold
	case ThemeGrok:
		return c.Palette.Cyan + c.Palette.Bold
	default:
		return c.Palette.Orange + c.Palette.Bold
	}
}
