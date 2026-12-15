package terminalui

import (
	"fmt"
	"io"
	"strings"
	"unicode"
)

const maxCardWidth = 92

// card is the small responsive frame shared by the boot screen and doctor.
// Its helpers are ANSI-width aware and never print beyond the detected width.
type card struct {
	w      io.Writer
	target io.Writer
	caps   Caps
	width  int
	inner  int
	// neb carries the truecolor skin; rows then buffers every content line
	// so the frame can be shaded once the card's height is known.
	neb     *nebula
	rows    *[]string
	animate bool
}

// Frames are assembled in memory and emitted with one write, preventing a
// partial redraw from interleaving with a background status message.
func newFrame(w io.Writer, caps Caps) card {
	buf := &strings.Builder{}
	c := newCard(buf, caps)
	buf.Grow(c.width * 32)
	c.target = w
	return c
}

// newNebulaFrame is newFrame wearing the truecolor skin when caps allow it.
// Only the startup/status card uses it; doctor, help, footers and approval
// boxes keep the plain frame.
func newNebulaFrame(w io.Writer, caps Caps) card {
	c := newFrame(w, caps)
	if c.neb = newNebula(caps); c.neb != nil {
		c.rows = &[]string{}
	}
	return c
}

func newCard(w io.Writer, caps Caps) card {
	width := caps.Columns - 2
	if width > maxCardWidth {
		width = maxCardWidth
	}
	if width < 4 {
		width = 4
	}
	return card{w: w, caps: caps, width: width, inner: width - 4}
}

func (c card) top() {
	if c.neb != nil {
		return // drawn by bottom, which knows the height
	}
	c.edge(c.caps.BannerSym.BoxTL, c.caps.BannerSym.BoxTR)
}

func (c card) bottom() {
	if c.neb != nil {
		c.shadeFrame()
	} else {
		c.edge(c.caps.BannerSym.BoxBL, c.caps.BannerSym.BoxBR)
	}
	if c.target != nil {
		frame := c.w.(*strings.Builder).String()
		if c.animate && c.neb != nil && warpAllowed() {
			playWarp(c.target, frame, c.width)
			return
		}
		_, _ = io.WriteString(c.target, frame)
	}
}

// shadeFrame writes the buffered rows inside a glowing frame.
func (c card) shadeFrame() {
	g := c.caps.BannerSym
	fmt.Fprintln(c.w, onCanvas(c.caps, c.neb.edge(g.BoxTL, g.BoxH, g.BoxTR, c.width)))
	rows := *c.rows
	for _, content := range rows {
		left, right := c.neb.sides()
		fmt.Fprintln(c.w, onCanvas(c.caps, paint(left, g.BoxV)+" "+content+" "+paint(right, g.BoxV)))
	}
	fmt.Fprintln(c.w, onCanvas(c.caps, c.neb.edge(g.BoxBL, g.BoxH, g.BoxBR, c.width)))
}

func (c card) edge(left, right string) {
	p := c.caps.Palette.Dim
	r := c.caps.Palette.Reset
	accentWidth := 3
	if c.width-2 < accentWidth {
		accentWidth = c.width - 2
	}
	fmt.Fprintln(c.w, onCanvas(c.caps, c.caps.BannerColor()+left+strings.Repeat(c.caps.BannerSym.BoxH, accentWidth)+r+p+strings.Repeat(c.caps.BannerSym.BoxH, c.width-2-accentWidth)+right+r))
}

// sectionLabel is a section name in sentence case: "Needs you", "Quota".
func sectionLabel(label string) string {
	label = CleanInline(label)
	if label == "" {
		return ""
	}
	r := []rune(label)
	r[0] = unicode.ToUpper(r[0])
	return string(r)
}

func (c card) divider(label string) {
	label = sectionLabel(label)
	c.line("")
	if c.neb != nil && strings.TrimSpace(label) != "" {
		c.line(c.neb.divider(label, c.inner, c.caps))
		return
	}
	if strings.TrimSpace(label) != "" {
		// A labelled rule: the section name, then a quiet line to the edge.
		label = TruncateText(CleanInline(label), c.inner-2, c.caps)
		rule := strings.Repeat(c.caps.BannerSym.BoxH, c.inner-VisibleWidth(label)-1)
		ruleColor := c.caps.Palette.Border
		if ruleColor == "" {
			ruleColor = c.caps.Palette.Dim
		}
		c.line(c.caps.Palette.Text + label + c.caps.Palette.Reset + " " + ruleColor + rule + c.caps.Palette.Reset)
	}
}

func (c card) line(content string) {
	content = fitStyled(content, c.inner, c.caps)
	if c.rows != nil {
		*c.rows = append(*c.rows, content)
		return
	}
	p := c.caps.Palette.Dim
	r := c.caps.Palette.Reset
	// The persona rule on the left, the quiet border on the right.
	fmt.Fprintln(c.w, onCanvas(c.caps, c.caps.BannerColor()+c.caps.BannerSym.BoxV+r+" "+content+" "+p+c.caps.BannerSym.BoxV+r))
}

func fitStyled(s string, width int, caps Caps) string {
	if width <= 0 {
		return ""
	}
	if VisibleWidth(s) > width {
		s = TruncateText(CleanInline(s), width, caps)
	}
	return s + strings.Repeat(" ", width-VisibleWidth(s))
}

func joinSides(left, right string, width int, caps Caps) string {
	if width <= 0 {
		return ""
	}
	rightWidth := VisibleWidth(right)
	if rightWidth >= width {
		return TruncateText(CleanInline(right), width, caps)
	}
	leftWidth := width - rightWidth - 1
	if VisibleWidth(left) > leftWidth {
		left = TruncateText(CleanInline(left), leftWidth, caps)
	}
	return left + strings.Repeat(" ", width-VisibleWidth(left)-rightWidth) + right
}

func packPieces(pieces []string, width, gap int) []string {
	if width <= 0 {
		return nil
	}
	separator := strings.Repeat(" ", gap)
	lines := []string{}
	line := ""
	for _, piece := range pieces {
		if strings.TrimSpace(CleanInline(piece)) == "" {
			continue
		}
		candidate := piece
		if line != "" {
			candidate = line + separator + piece
		}
		if line != "" && VisibleWidth(candidate) > width {
			lines = append(lines, line)
			line = piece
			continue
		}
		line = candidate
	}
	if line != "" {
		lines = append(lines, line)
	}
	return lines
}

func packSeparatedPieces(pieces []string, width int, separator string) []string {
	if width <= 0 {
		return nil
	}
	lines := []string{}
	line := ""
	for _, piece := range pieces {
		piece = CleanInline(piece)
		if piece == "" {
			continue
		}
		candidate := piece
		if line != "" {
			candidate = line + separator + piece
		}
		if line != "" && VisibleWidth(candidate) > width {
			lines = append(lines, line)
			line = piece
			continue
		}
		line = candidate
	}
	if line != "" {
		lines = append(lines, line)
	}
	return lines
}

// CleanInline removes terminal escapes and control characters from dynamic
// values before they are placed in a fixed-height layout.
func CleanInline(s string) string {
	if printableASCII(s) && !strings.HasPrefix(s, " ") && !strings.HasSuffix(s, " ") && !strings.Contains(s, "  ") {
		return s
	}
	s = StripANSI(s)
	s = strings.Map(func(r rune) rune {
		if unicode.IsControl(r) {
			return ' '
		}
		if unicode.Is(unicode.Cf, r) {
			return -1
		}
		return r
	}, s)
	return strings.Join(strings.Fields(s), " ")
}

// PlainInline is the portable log form used by compact/non-interactive output.
func PlainInline(s string) string {
	s = CleanInline(s)
	if printableASCII(s) {
		return s
	}
	s = strings.NewReplacer(
		"⚡", "spark", "→", "->", "←", "<-", "—", "-", "–", "-", "…", "...",
		"✓", "OK", "×", "x", "✗", "x", "↑", "^", "⬆", "^", "·", "-",
	).Replace(s)
	return strings.Map(func(r rune) rune {
		if r >= 0x20 && r <= 0x7e {
			return r
		}
		return '?'
	}, s)
}

// printPlainLine renders one logical compact-output record as deterministic,
// ANSI-free ASCII. Pipes, logs and --minimal get the whole record on one
// physical line, never wrapped, so grep and log parsers see it whole. Only a
// real (dumb) terminal display wraps it to the detected width, indenting the
// continuation lines under the record.
func printPlainLine(w io.Writer, caps Caps, text string) {
	printPlainLineLimited(w, caps, text, 0)
}

// printPlainLineLimited is printPlainLine with at most maxLines display lines
// on a terminal; an unwrapped record is never cut.
func printPlainLineLimited(w io.Writer, caps Caps, text string, maxLines int) {
	text = PlainInline(text)
	if !caps.IsTTY {
		fmt.Fprintln(w, text)
		return
	}
	width := caps.Columns
	if width <= 0 {
		width = 80
	}
	plainCaps := caps
	plainCaps.Dumb = true
	plainCaps.UTF8 = false
	lines := limitWrappedLines(hangWrap(text, width, 2), maxLines, width, plainCaps)
	for _, line := range lines {
		fmt.Fprintln(w, line)
	}
}

func limitWrappedLines(lines []string, maxLines, width int, caps Caps) []string {
	if maxLines <= 0 || len(lines) <= maxLines {
		return lines
	}
	lines = append([]string(nil), lines[:maxLines]...)
	last := strings.TrimRight(lines[maxLines-1], " ")
	ellipsis := "…"
	if caps.Dumb || !caps.UTF8 {
		ellipsis = "..."
	}
	if VisibleWidth(last)+VisibleWidth(ellipsis) <= width {
		lines[maxLines-1] = last + ellipsis
	} else {
		available := width - VisibleWidth(ellipsis)
		if available <= 0 {
			lines[maxLines-1] = strings.Repeat(".", width)
		} else {
			prefix, _ := splitVisible(last, available)
			lines[maxLines-1] = strings.TrimRight(prefix, " ") + ellipsis
		}
	}
	return lines
}

// TruncateText clamps plain text to width visible cells and appends an
// ellipsis when possible.
func TruncateText(s string, width int, caps Caps) string {
	s = CleanInline(s)
	if width <= 0 {
		return ""
	}
	if VisibleWidth(s) <= width {
		return s
	}
	ellipsis := "…"
	if caps.Dumb || !caps.UTF8 {
		ellipsis = "..."
	}
	if width <= VisibleWidth(ellipsis) {
		ellipsis = strings.Repeat(".", width)
		return ellipsis
	}
	limit := width - VisibleWidth(ellipsis)
	var b strings.Builder
	used := 0
	runes := []rune(s)
	for i := 0; i < len(runes); {
		next, cells := nextCluster(runes, i)
		if used+cells > limit {
			break
		}
		b.WriteString(string(runes[i:next]))
		used += cells
		i = next
	}
	return strings.TrimRight(b.String(), " ") + ellipsis
}

// WrapText wraps sanitized text without ever exceeding width visible cells.
func WrapText(s string, width int) []string {
	s = CleanInline(s)
	if width <= 0 || s == "" {
		return []string{""}
	}
	words := strings.Fields(s)
	lines := []string{}
	line := ""
	for _, word := range words {
		for VisibleWidth(word) > width {
			if line != "" {
				lines = append(lines, line)
				line = ""
			}
			prefix, rest := splitVisible(word, width)
			lines = append(lines, prefix)
			word = rest
		}
		if word == "" {
			continue
		}
		candidate := word
		if line != "" {
			candidate = line + " " + word
		}
		if VisibleWidth(candidate) > width {
			lines = append(lines, line)
			line = word
		} else {
			line = candidate
		}
	}
	if line != "" {
		lines = append(lines, line)
	}
	if len(lines) == 0 {
		return []string{""}
	}
	return lines
}

func splitVisible(s string, width int) (string, string) {
	if width <= 0 {
		return "", s
	}
	runes := []rune(s)
	used, idx := 0, 0
	for idx < len(runes) {
		next, cells := nextCluster(runes, idx)
		if used+cells > width {
			break
		}
		used += cells
		idx = next
	}
	if idx == 0 && len(runes) > 0 {
		idx = 1
	}
	return string(runes[:idx]), string(runes[idx:])
}

func toneSymbol(caps Caps, tone Tone, updated bool) string {
	if caps.Dumb || !caps.UTF8 {
		if updated {
			return "^"
		}
		switch tone {
		case ToneWarn:
			return "!"
		case ToneFail:
			return "X"
		case ToneDim:
			return "-"
		default:
			return "OK"
		}
	}
	if updated {
		return "↑"
	}
	switch tone {
	case ToneWarn:
		return "!"
	case ToneFail:
		return "×"
	case ToneDim:
		return "·"
	default:
		return "✓"
	}
}

// verdictWord is the sentence-case word a card shows for a verdict. The words
// are the ones the console uses for a session or host that needs the operator.
func verdictWord(tone Tone) string {
	switch tone {
	case ToneWarn:
		return "Needs attention"
	case ToneFail:
		return "Blocked"
	case ToneDim:
		return "Unknown"
	default:
		return "Ready"
	}
}

// toneWord is the stable machine token of a verdict: the status= value of
// --minimal and piped output. It never changes with the display words.
func toneWord(tone Tone) string {
	switch tone {
	case ToneWarn:
		return "attention"
	case ToneFail:
		return "blocked"
	case ToneDim:
		return "unknown"
	default:
		return "ready"
	}
}

func styleTone(caps Caps, tone Tone, text string) string {
	return tonePalette(caps, tone) + text + caps.Palette.Reset
}
