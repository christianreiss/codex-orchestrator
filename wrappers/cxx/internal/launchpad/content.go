package launchpad

import (
	"fmt"
	"strings"

	"github.com/charmbracelet/x/ansi"
)

// Content of the cards. Builders style the foreground only; the card adds
// its own surfaces.

var (
	slotArrows = [4]string{"←", "→", "↓", "↑"}
	slotWords  = [4]string{"left", "right", "down", "up"}
	barBlocks  = [9]string{" ", "▁", "▂", "▃", "▄", "▅", "▆", "▇", "█"}
)

// slotKey names the key that opens compass slot i.
func (p *picker) slotKey(i int) string {
	if p.richCards() {
		return slotArrows[i]
	}
	return slotWords[i]
}

// enterKey is the mark on the engine that enter, c and r start.
func (p *picker) enterKey() string {
	if p.richCards() {
		return "↵"
	}
	return "enter"
}

// launchable reports whether engine i can start at all.
func (p *picker) launchable(i int) bool {
	e := p.engines[i]
	return e.Disabled == "" && len(e.Models) > 0
}

// engineHeading is a compass block's first row: the key that opens the
// engine, its name and, on the engine enter starts, the ↵ mark at the far
// edge. Every engine gets the same treatment; only ↵ tells the target apart.
// key styles a key cap: cards raise it as a chip.
func (p *picker) engineHeading(i, width int, key func(k string, live bool) string) string {
	e := p.engines[i]
	name := p.bold(p.paint(p.accent(e.Name), e.Label()))
	if e.Disabled != "" {
		name = p.dim(e.Label())
	}
	left := key(p.slotKey(i), true) + " " + name
	if i != p.focus || len(p.engines) < 2 {
		return left
	}
	return joinSides(left, key(p.enterKey(), p.launchable(i)), width)
}

// engineLines follow the heading: the choice the engine opens with, weekly
// usage and, when defaults are on, the fleet default. Every block shows the
// same rows, so the blocks keep one height whichever one enter starts.
func (p *picker) engineLines(i, width int) []string {
	e := p.engines[i]
	lines := []string{p.fit(p.paint(p.caps.Palette.Text, ansi.Strip(p.summary(i))), width), p.quotaBar(i, width)}
	if e.Disabled != "" {
		lines = []string{p.fit(p.warn(e.Disabled), width), ""}
	}
	if p.defaults != nil && !p.everyCardAtDefault() {
		// Reserved even while unknown, so every block keeps one height.
		lines = append(lines, p.hubDefault(i, width, true))
	}
	return lines
}

// everyCardAtDefault is true when every compass card would only say "fleet
// default": the line then tells the cards apart from nothing, so none shows it.
func (p *picker) everyCardAtDefault() bool {
	if len(p.engines) < 2 {
		return false
	}
	for i, e := range p.engines {
		if e.Disabled != "" || p.fleetValue(i) == nil || !p.isDefaultPair(i) {
			return false
		}
	}
	return true
}

// ghostTree previews, faintly, the models engine i opens into: the branch
// its arrow leads to. The current choice is in plain text, the fleet
// default carries ★, and a menu longer than rows ends in "+N more".
func (p *picker) ghostTree(i, width, rows int) []string {
	e := p.engines[i]
	if e.Disabled != "" || len(e.Models) == 0 || rows < 1 {
		return nil
	}
	n := len(e.Models)
	shown, start := n, 0
	if n > rows {
		shown = max(1, rows-1)
		start = max(0, min(p.cursors[i].model-shown/2, n-shown))
	}
	more := n - shown
	branch := p.paint(p.caps.Palette.Border, "├┄")
	elbow := p.paint(p.caps.Palette.Border, "└┄")
	star := p.defaultRow(i)
	var out []string
	for j := start; j < start+shown; j++ {
		glyph := branch
		if more == 0 && j == n-1 {
			glyph = elbow
		}
		mark := ""
		if j == star {
			mark = " " + p.paint(p.accent(e.Name), p.glyphs().star)
		}
		name := p.fit(modelName(e.Models[j].ID), width-3-ansi.StringWidth(mark))
		if j == p.cursors[i].model {
			name = p.paint(p.caps.Palette.Text, name)
		} else {
			name = p.dim(name)
		}
		out = append(out, glyph+" "+name+mark)
	}
	if more > 0 {
		out = append(out, elbow+" "+p.dim(fmt.Sprintf("+%d more", more)))
	}
	return out
}

// modelTree is the grid's MODEL branch over rows visible rows. The trunk is
// lit (heavy, accent) from the top down to the chosen model, whose branch is
// heavy and marked ▸; the models below hang off a light trunk. The fleet
// default carries ★. Heavy against light keeps the path readable without
// colour.
func (p *picker) modelTree(width, rows int) []string {
	e := p.current()
	c := p.cursors[p.focus]
	accent, light := p.accent(e.Name), p.caps.Palette.Border
	star := p.defaultRow(p.focus)
	var out []string
	for i := c.offset; i < min(len(e.Models), c.offset+rows); i++ {
		last := i == len(e.Models)-1
		mark := ""
		if i == star {
			mark = " " + p.paint(accent, p.glyphs().star)
		}
		name := p.fit(modelName(e.Models[i].ID), width-5-ansi.StringWidth(mark))
		switch {
		case i < c.model:
			out = append(out, p.paint(accent, "┠")+p.paint(light, "─")+"   "+p.dim(name)+mark)
		case i == c.model:
			branch := "┡━"
			if last {
				branch = "┗━"
			}
			out = append(out, p.paint(accent, branch)+" "+p.bold(p.paint(accent, "▸ "+name))+mark)
		default:
			branch := "├─"
			if last {
				branch = "└─"
			}
			out = append(out, p.paint(light, branch)+"   "+p.dim(name)+mark)
		}
	}
	return out
}

// effortSpan is one effort's column in the windowed strip.
type effortSpan struct{ index, x, w int }

// effortWindow lays out the effort strip around the selected effort and
// returns each shown effort's column, so a skin can stand bars on top. hi
// styles the selected segment. The selected value is always shown, even when
// the whole strip does not fit.
func (p *picker) effortWindow(width int, hi func(string) string) (string, []effortSpan) {
	c := p.cursors[p.focus]
	return p.effortWindowAt(c.model, c.effort, width, hi)
}

// effortWindowAt is effortWindow for the model in row with effort selected:
// a cloud that is closing still shows its own model's strip.
func (p *picker) effortWindowAt(row, effort, width int, hi func(string) string) (string, []effortSpan) {
	efforts := p.current().Models[row].Efforts
	accent := p.accent(p.current().Name)
	starred := p.defaultEffort(p.focus, row)
	star := p.paint(accent, p.glyphs().star)
	segment := func(i int) string {
		if i == effort {
			// The raised surface, the brackets and bold mark the choice; the
			// surface's own text colour keeps it readable at every depth.
			s := hi(p.bold("[" + efforts[i] + "]"))
			if efforts[i] == starred {
				s += star
			}
			return s
		}
		if efforts[i] == starred {
			return p.dim(" "+efforts[i]) + star
		}
		return p.dim(" " + efforts[i] + " ")
	}
	start, end := effort, effort+1
	total := ansi.StringWidth(segment(effort))
	for {
		changed := false
		if start > 0 && total+ansi.StringWidth(segment(start-1))+1 <= width-4 {
			start--
			total += ansi.StringWidth(segment(start)) + 1
			changed = true
		}
		if end < len(efforts) && total+ansi.StringWidth(segment(end))+1 <= width-4 {
			total += ansi.StringWidth(segment(end)) + 1
			end++
			changed = true
		}
		if !changed {
			break
		}
	}
	left, right := "  ", "  "
	if start > 0 {
		left = "< "
	}
	if end < len(efforts) {
		right = " >"
	}
	var b strings.Builder
	b.WriteString(left)
	x := 2
	var spans []effortSpan
	for i := start; i < end; i++ {
		if i > start {
			b.WriteString(" ")
			x++
		}
		s := segment(i)
		spans = append(spans, effortSpan{index: i, x: x, w: ansi.StringWidth(s)})
		b.WriteString(s)
		x += ansi.StringWidth(s)
	}
	b.WriteString(right)
	return p.fit(b.String(), width), spans
}

// barLevel is how high effort i of n stands, in eighths of a row per row:
// levels rise with the effort and never drop below ▂, so a lit bar always
// differs from an unlit ▁ by its glyph.
func barLevel(i, n, rows int) int {
	if n <= 0 {
		return 2
	}
	return max(2, min(8*rows, ((i+1)*8*rows+n-1)/n))
}

// effortBars stands a bar on each shown effort. Bars up to the selected
// effort are lit and rise with the level; the rest lie flat (▁). lit is how
// many bars are lit while the meter charges up after a change. rows is one
// or two; color picks each bar's colour by index and whether it is lit.
func (p *picker) effortBars(spans []effortSpan, n, rows, lit int, color func(i int, on bool) string) []string {
	// One width for every bar, so only height and light tell them apart.
	narrow := 0
	for i, s := range spans {
		if i == 0 || s.w < narrow {
			narrow = s.w
		}
	}
	bw := min(3, max(1, narrow-2))
	out := make([]string, rows)
	for r := range out {
		var b strings.Builder
		col := 0
		for _, s := range spans {
			x := s.x + (s.w-bw)/2
			b.WriteString(strings.Repeat(" ", max(0, x-col)))
			on := s.index < lit
			glyph := " "
			if on {
				// Row r counts from the top; the bottom row fills first.
				level := barLevel(s.index, n, rows) - 8*(rows-1-r)
				glyph = barBlocks[max(0, min(8, level))]
			} else if r == rows-1 {
				glyph = barBlocks[1]
			}
			b.WriteString(p.paint(color(s.index, on), strings.Repeat(glyph, bw)))
			col = x + bw
		}
		out[r] = b.String()
	}
	return out
}

// effortRows is the EFFORT section: bars above the windowed strip. A model
// without efforts says so instead.
func (p *picker) effortRows(width, rows, lit int, hi func(string) string, color func(i int, on bool) string) []string {
	c := p.cursors[p.focus]
	if len(p.current().Models) == 0 {
		return append(make([]string, rows), p.dim(noModelsReason))
	}
	efforts := p.current().Models[c.model].Efforts
	if len(efforts) == 0 {
		return append(make([]string, rows), p.dim("no effort setting"))
	}
	line, spans := p.effortWindow(width, hi)
	return append(p.effortBars(spans, len(efforts), rows, lit, color), line)
}
