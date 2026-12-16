package launchpad

import (
	"fmt"
	"sort"
	"strings"
	"time"

	"github.com/charmbracelet/x/ansi"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/config"
)

// Placements are composed in terminal cells, never byte offsets. Every piece is
// clipped to its allocated rectangle before composition; ANSI remains intact.
type placement struct {
	x    int
	text string
}
type scene [][]placement

func (s scene) put(x, y int, text string) {
	if y >= 0 && y < len(s) {
		s[y] = append(s[y], placement{x, text})
	}
}
func (s scene) panel(x, y int, lines []string) {
	for i, line := range lines {
		s.put(x, y+i, line)
	}
}
func (s scene) lines(width int) []string {
	out := make([]string, len(s))
	for y, pieces := range s {
		sort.SliceStable(pieces, func(i, j int) bool { return pieces[i].x < pieces[j].x })
		for _, piece := range pieces {
			col := ansi.StringWidth(out[y])
			if piece.x < col || piece.x >= width {
				continue
			}
			out[y] += strings.Repeat(" ", piece.x-col) + ansi.Truncate(piece.text, width-piece.x, "")
		}
	}
	return out
}

func (p *picker) richCards() bool { return p.caps.UTF8 && !p.caps.Dumb }
func (p *picker) ellipsis() string {
	if p.richCards() {
		return "…"
	}
	return "..."
}
func (p *picker) fit(text string, width int) string {
	tail := "…"
	if !p.richCards() {
		tail = "~"
	}
	return ansi.Truncate(text, max(0, width), tail)
}
func (p *picker) surface(text string, active bool) string {
	pal := p.caps.Palette
	bg := pal.Surface
	if active {
		bg = pal.SurfaceActive
	}
	if bg == "" {
		return text
	}
	// Foreground spans reset themselves; restore the panel surface after them.
	return bg + pal.Text + strings.ReplaceAll(text, pal.Reset, pal.Reset+bg+pal.Text) + pal.Reset
}

// pair is "model · effort", the way every screen names a selection.
func (p *picker) pair(model, effort string) string {
	if effort == "" {
		return modelName(model)
	}
	return modelName(model) + " " + p.glyphs().dot + " " + effort
}

// joinSides puts right at the far edge of width when both fit, else drops it.
func joinSides(left, right string, width int) string {
	gap := width - ansi.StringWidth(left) - ansi.StringWidth(right)
	if right == "" || gap < 2 {
		return left
	}
	return left + strings.Repeat(" ", gap) + right
}

func (p *picker) renderObsidian() string {
	width, height := max(1, p.width-2), max(1, p.height)
	if width < 74 || height < 23 || !p.richCards() {
		return p.renderCompact(width, height)
	}
	width = min(132, width)
	bodyHeight := min(22, height-2-footerRows)
	if (p.stage == stageHub && bodyHeight < p.crossRows()) || (p.stage == stageModels && bodyHeight < p.modelCrossRows()) {
		// The cross does not fit: the compact list keeps the same order. An
		// opened grid is one card and needs no cross.
		return p.renderCompact(width, height)
	}
	body := make(scene, bodyHeight)
	mid := width / 2
	panelWidth := mid - 7
	nodeRow := 1
	// One origin is shared by all branches and every frame of a stage.
	if p.stage == stageHub {
		nodeRow = p.hubCards(body, mid, panelWidth)
	} else if p.stage == stageModels {
		nodeRow = p.modelCrossCards(body, mid, panelWidth)
	} else {
		x, y, w := 0, 0, panelWidth
		switch {
		case len(p.engines) == 1:
			w = min(76, width)
			x = (width - w) / 2
		case p.downward():
			w = min(76, width)
			x = (width - w) / 2
			y = 4
			for r := 2; r < y; r++ {
				color := p.caps.Palette.Border
				if (r-2)*6 < (y-2)*p.transition {
					color = p.accent(p.current().Name)
				}
				body.put(mid, r, p.paint(color, "│"))
			}
		case p.upward():
			// ↑ opens above the centre, mirroring ↓: the card on top, its
			// stem running down to the origin.
			w = min(76, width)
			x = (width - w) / 2
			card := p.modelCard(w, len(body)-5)
			nodeRow = len(card) + 3
			for r := len(card) + 1; r < nodeRow; r++ {
				color := p.caps.Palette.Border
				if (nodeRow-1-r)*6 < (nodeRow-1-len(card))*p.transition {
					color = p.accent(p.current().Name)
				}
				body.put(mid, r, p.paint(color, "│"))
			}
		case p.leftward():
			p.path(body, panelWidth, mid, nodeRow, false, p.focus)
		default:
			x = mid + 7
			p.path(body, mid+1, x, nodeRow, true, p.focus)
		}
		if p.upward() {
			p.placeCard(body, x, y, p.modelCard(w, len(body)-5), false)
		} else {
			p.placeCard(body, x, y, p.modelCard(w, len(body)-y-1), false)
		}
	}
	body.put(mid, nodeRow, p.bold(p.paint(p.accent(p.current().Name), "●")))
	footer := p.footerLines(width) // after the cards: they decide p.legend
	indent := max(0, (p.width-width)/2)
	lines := []string{centerIn(p.compactTitle(), width), ""}
	// The footer follows the content instead of sitting below empty body rows.
	// The total stays fixed, so the title and origin never move.
	rows := body.lines(width)
	used := len(rows)
	for used > 0 && strings.TrimSpace(ansi.Strip(rows[used-1])) == "" {
		used--
	}
	lines = append(lines, rows[:used]...)
	for _, line := range footer {
		lines = append(lines, centerIn(line, width))
	}
	for len(lines) < 2+bodyHeight+len(footer) {
		lines = append(lines, "")
	}
	for i, line := range lines {
		lines[i] = strings.Repeat(" ", indent) + p.fit(line, width)
	}
	top := max(0, (height-len(lines))/3)
	lines = append(make([]string, top), lines...)
	for len(lines) < height {
		lines = append(lines, "")
	}
	return strings.Join(p.onCanvas(lines), "\n")
}

// onCanvas paints the canvas behind every line, padded to the terminal
// width, and gives unstyled runs the card text colour. Every layout does
// this: its colours are chosen for the canvas, and on a light terminal they
// would otherwise land on white.
func (p *picker) onCanvas(lines []string) []string {
	base := p.caps.Palette.Canvas
	if base == "" {
		return lines
	}
	base += p.caps.Palette.Text
	reset := p.caps.Palette.Reset
	for i, line := range lines {
		lines[i] = base + strings.ReplaceAll(padRight(line, p.width), reset, reset+base) + reset
	}
	return lines
}

// hubCards lays out the compass as a cross, so every card sits where its
// arrow points: ← left and → right beside the origin, ↓ below it and, with
// four engines, ↑ above it. The cards are equals: arrows open them directly,
// so none is drawn as if it had a cursor. With one row of cards, each card's
// models hang below it as a faint tree. It returns the origin's row.
func (p *picker) hubCards(body scene, mid, panelWidth int) int {
	cards := make([][]string, len(p.engines))
	trees := make([][]string, len(p.engines))
	widths := make([]int, len(p.engines))
	for i := range p.engines {
		widths[i] = p.cardWidth(i, panelWidth, mid*2)
		cards[i] = p.engineCard(i, widths[i])
		if len(p.engines) < 3 {
			trees[i] = p.ghostTree(i, panelWidth-4, len(body)-len(cards[i])-1)
		}
	}
	stem := p.caps.Palette.Border
	top := 0 // the row of the left and right cards
	if len(p.engines) > 3 {
		// ↑ is the top card; its stem runs down to the origin.
		p.placeCard(body, mid-widths[3]/2, 0, cards[3], false)
		top = len(cards[3]) + 1
	}
	nodeRow := top + 1
	for y := max(0, top-1); y < nodeRow && len(p.engines) > 3; y++ {
		body.put(mid, y, p.paint(stem, "│"))
	}
	x := []int{0, mid + 7}
	for i := 0; i < min(2, len(p.engines)); i++ {
		if len(trees[i]) > 0 {
			// The tree's stem leaves the card under its key cap.
			cards[i][len(cards[i])-1] = p.paint(p.caps.Palette.Border, "╰──┬"+strings.Repeat("─", panelWidth-5)+"╯")
		}
		p.placeCard(body, x[i], top, cards[i], len(trees[i]) > 0)
		body.panel(x[i]+3, top+len(cards[i])+1, trees[i])
	}
	p.path(body, panelWidth, mid, nodeRow, false, 0)
	if len(p.engines) > 1 {
		p.path(body, mid+1, mid+7, nodeRow, true, 1)
	}
	if len(p.engines) < 3 {
		return nodeRow
	}
	// ↓ is the bottom card, below the origin.
	row := top + len(cards[0]) + 1 // below the side cards' shadow
	for y := nodeRow + 1; y < row; y++ {
		body.put(mid, y, p.paint(stem, "│"))
	}
	p.placeCard(body, mid-widths[2]/2, row, cards[2], false)
	return nodeRow
}

// cardWidth is engine i's compass card width. The side cards share panelWidth;
// the cards above and below the origin have free space beside them, so they
// grow to hold their model line instead of cutting it short.
func (p *picker) cardWidth(i, panelWidth, total int) int {
	if i < 2 || len(p.engines) < 3 {
		return panelWidth
	}
	need := ansi.StringWidth(ansi.Strip(p.summary(i)))
	return max(panelWidth, min(need+4, total-2))
}

// spatialOrder lists the compass slots top to bottom as the cross draws
// them: ↑, ←, →, ↓. Every list of engines follows it, so the up key is the
// top entry and the down key the bottom one in every layout.
func (p *picker) spatialOrder() []int {
	var order []int
	for _, slot := range []int{3, 0, 1, 2} {
		if slot < len(p.engines) {
			order = append(order, slot)
		}
	}
	return order
}

// crossRows is the height the compass needs: the side cards, the ↓ card and,
// with four engines, the ↑ card, each with its shadow row; the last shadow
// may fall off the body. The heights are measured from the cards themselves,
// so a card that grows a line moves the fallback to the compact list instead
// of cutting its border off (80x24 holds three engines, not four).
func (p *picker) crossRows() int {
	if len(p.engines) < 3 {
		return 0
	}
	height := func(i int) int { return len(p.engineCard(i, 40)) }
	rows := max(height(0), height(1)) + 1 + height(2)
	if len(p.engines) > 3 {
		rows += height(3) + 1
	}
	return rows
}

// placeCard draws a card with its shadow row; stem keeps the shadow open
// where a ghost tree leaves the card.
func (p *picker) placeCard(body scene, x, y int, lines []string, stem bool) {
	body.panel(x, y, lines)
	if len(lines) == 0 {
		return
	}
	// The row under a card is the canvas itself: a shadow strip darker than
	// the canvas read as a second surface. Only a ghost tree's stem crosses it.
	if stem {
		body.put(x+3, y+len(lines), p.paint(p.caps.Palette.Border, "│"))
	}
}

func (p *picker) path(s scene, from, to, y int, right bool, engine int) {
	n := to - from
	if n <= 0 {
		return
	}
	// The compass paths stay neutral: an arrow opens its engine directly, so
	// no path pretends to be selected. Only an open grid lights its own path.
	active := engine == p.focus && p.stage == stageGrid
	var b strings.Builder
	for i := 0; i < n; i++ {
		color := p.caps.Palette.Border
		step := i
		if !right {
			step = n - 1 - i
		}
		if active && step*6 < n*p.transition {
			color = p.accent(p.engines[engine].Name)
		}
		glyph := "─"
		if active && p.transition < 6 && step == n*p.transition/6 {
			glyph = "━"
		}
		b.WriteString(p.paint(color, glyph))
	}
	s.put(from, y, b.String())
}

// engineCard is one compass card: its key, the engine, the choice it opens
// with, weekly usage and, once known, the engine's fleet default. The engine
// enter starts carries ↵; nothing else sets it apart.
func (p *picker) engineCard(i, width int) []string {
	inner := width - 4
	content := append([]string{p.engineHeading(i, inner, p.chip)}, p.engineLines(i, inner)...)
	return p.card(content, nil, width, false, p.engines[i].Name)
}

// chip draws a key the way the action row does: a raised cap, or brackets
// when there is no colour to raise it with. A dead key is dimmed.
func (p *picker) chip(key string, live bool) string {
	pal := p.caps.Palette
	switch {
	case pal.SurfaceActive == "":
		return "[" + key + "]"
	case !live:
		return p.dim(" " + key + " ")
	}
	return pal.SurfaceActive + pal.Text + pal.Bold + " " + key + " " + pal.Reset
}

// hubDefault names engine i's fleet default on its compass card. When the
// card's choice already is that default, the line only says so.
func (p *picker) hubDefault(i, width int, narrow bool) string {
	d := p.fleetValue(i)
	e := p.engines[i]
	if d == nil || e.Disabled != "" {
		return ""
	}
	if p.isDefaultPair(i) {
		return p.starred(e.Name, "fleet default")
	}
	return p.starredPair(e.Name, p.pair(d.Model, d.Effort), width, narrow)
}

// gridDefault is the model card's line for the fleet default: the confirmed
// pair, or why it is not known yet.
func (p *picker) gridDefault(width int, narrow bool) string {
	e := p.current()
	if d := p.fleetValue(p.focus); d != nil {
		return p.starredPair(e.Name, p.pair(d.Model, d.Effort), width, narrow)
	}
	state := p.fleet[e.Name]
	switch {
	case state != nil && state.unavailable:
		return p.starred(e.Name, "fleet default  unavailable")
	case state != nil && state.loading:
		return p.starred(e.Name, "fleet default  loading"+p.ellipsis())
	}
	return p.starred(e.Name, "fleet default  unknown")
}

func (p *picker) starred(engine, text string) string {
	return p.paint(p.accent(engine), p.glyphs().star) + " " + p.dim(text)
}

// starredPair writes "★ fleet default  model · effort". A narrow card that
// cannot hold the words keeps the whole pair behind a bare ★ instead, and the
// navigation row then explains the star (p.legend).
func (p *picker) starredPair(engine, pair string, width int, narrow bool) string {
	for _, text := range []string{"fleet default  " + pair, "fleet default " + pair} {
		if 2+ansi.StringWidth(text) <= width || !narrow {
			return p.starred(engine, text)
		}
	}
	p.legend = true
	return p.starred(engine, pair)
}

// cardRule turns a content row into a section divider: ├─ MODEL ──── 2 / 9 ─┤.
type cardRule struct{ title, right string }

func (p *picker) card(content []string, rules map[int]cardRule, width int, active bool, engine string) []string {
	inner := max(1, width-4)
	color := p.caps.Palette.Border
	if active {
		color = p.accent(engine)
	}
	// The active edge lights up once, with the reveal; nothing travels along
	// it afterwards.
	var edge strings.Builder
	for i := 0; i < width-2; i++ {
		c := color
		step := i
		if p.stage == stageGrid && p.leftward() {
			step = width - 3 - i
		}
		if active && p.transition < 6 && step*6 > (width-2)*p.transition {
			c = p.caps.Palette.Border
		}
		edge.WriteString(p.paint(c, "─"))
	}
	lines := []string{p.paint(color, "╭") + edge.String() + p.paint(color, "╮")}
	for i, line := range content {
		edgeColor := color
		if active && p.transition < 6 && i*6 > len(content)*p.transition {
			edgeColor = p.caps.Palette.Border
		}
		if r, ok := rules[i]; ok {
			lines = append(lines, p.ruleLine(r, width, edgeColor))
			continue
		}
		text := padRight(p.fit(line, inner), inner)
		lines = append(lines, p.paint(edgeColor, "│")+p.surface(" "+text+" ", false)+p.paint(edgeColor, "│"))
	}
	lines = append(lines, p.paint(color, "╰"+strings.Repeat("─", width-2)+"╯"))
	return lines
}

func (p *picker) ruleLine(r cardRule, width int, color string) string {
	right := ""
	if r.right != "" {
		right = p.dim(" "+r.right+" ") + p.paint(color, "─")
	}
	title := p.dim(" " + r.title + " ")
	fill := max(0, width-3-ansi.StringWidth(title)-ansi.StringWidth(right))
	return p.paint(color, "├─") + title + p.paint(color, strings.Repeat("─", fill)) + right + p.paint(color, "┤")
}

func (p *picker) quotaBar(i, width int) string {
	e := p.engines[i]
	if e.Name == config.EngineGrok {
		return p.dim("usage not reported")
	}
	text, fresh := weeklyText(e.Weekly, time.Now())
	if text == "week --" {
		return p.dim(text)
	}
	// Weekly usage resets by itself: it is information in the engine's own
	// colour at every level, never a warning (docs/terminal-design.md).
	color := p.accent(e.Name)
	if !fresh {
		color = p.caps.Palette.Dim
	}
	n := min(12, max(0, width-ansi.StringWidth(text)-2))
	if n < 3 {
		return p.paint(color, text)
	}
	fill := n * (*e.Weekly.Used) / 100
	bar, track := p.barGlyphs()
	return p.paint(color, strings.Repeat(bar, fill)) + p.dim(strings.Repeat(track, n-fill)) + "  " + p.paint(color, text)
}

// barGlyphs are the fill and track of the weekly bar: a thin fill told apart
// by colour, a full block when there is no colour to tell them apart, and
// "#" and "-" on ASCII terminals.
func (p *picker) barGlyphs() (string, string) {
	switch {
	case !p.caps.UTF8 || p.caps.Dumb:
		return "#", "-"
	case p.caps.Palette.Reset == "":
		return "█", "─"
	}
	return "━", "─"
}

// modelCard is the grid: header, then two sections divided by rules: the
// MODEL tree, whose lit trunk leads to the chosen model, and the EFFORT
// meter, bars standing on the windowed strip. ★ marks the fleet-default model
// and, on that model, its effort.
func (p *picker) modelCard(width, height int) []string {
	e := p.current()
	inner := width - 4
	accent := p.accent(e.Name)
	title := p.bold(p.paint(accent, e.Label()))
	if len(e.Models) == 0 {
		return p.card(append([]string{title, ""}, p.emptyState()...), nil, width, true, e.Name)
	}
	if e.Disabled != "" {
		title += "  " + p.warn(e.Disabled)
	}
	c := &p.cursors[p.focus]
	content := []string{title, p.quotaBar(p.focus, inner)}
	if p.defaults != nil && e.Disabled == "" {
		content = append(content, p.gridDefault(inner, true))
	}
	// Borders, two rules, the bar row and the strip.
	rows := min(len(e.Models), max(1, height-6-len(content)))
	p.scroll(rows)
	right := ""
	if len(e.Models) > rows {
		right = fmt.Sprintf("%d / %d", c.model+1, len(e.Models))
	}
	rules := map[int]cardRule{len(content): {"MODEL", right}}
	content = append(append(content, ""), p.modelTree(inner, rows)...)
	rules[len(content)] = cardRule{"EFFORT", ""}
	content = append(content, "")
	hi := func(s string) string { return p.surface(s, true) }
	color := func(_ int, on bool) string {
		if on {
			return accent
		}
		return p.caps.Palette.Border
	}
	content = append(content, p.effortRows(inner, 1, c.effort+1, hi, color)...)
	return p.card(content, rules, width, true, e.Name)
}

// emptyState explains an engine without a menu, once, with where to fix it.
func (p *picker) emptyState() []string {
	reason := p.current().Disabled
	if reason == "" {
		reason = noModelsReason
	}
	lines := []string{p.warn(reason)}
	if reason == noModelsReason {
		lines = append(lines, p.dim("Check Engines in the admin console."))
	}
	return lines
}

func (p *picker) scroll(rows int) {
	c := &p.cursors[p.focus]
	if c.model < c.offset {
		c.offset = c.model
	}
	if c.model >= c.offset+rows {
		c.offset = c.model - rows + 1
	}
	c.offset = max(0, min(c.offset, max(0, len(p.current().Models)-rows)))
}

// effortSegments is the windowed effort strip on its own, for the compact
// layouts. The selected value is always rendered.
func (p *picker) effortSegments(width int) string {
	c := p.cursors[p.focus]
	if len(p.current().Models) == 0 {
		return p.dim(noModelsReason)
	}
	if len(p.current().Models[c.model].Efforts) == 0 {
		return p.dim("no effort setting")
	}
	line, _ := p.effortWindow(width, func(s string) string { return p.surface(s, true) })
	return line
}

// keyAction is one entry of the actions row. live=false dims the key: it is
// shown for orientation but does nothing useful right now.
type keyAction struct {
	key, label, short string
	live              bool
}

func (p *picker) keyActions() []keyAction {
	quit := keyAction{key: "q", label: "quit", short: "quit", live: true}
	label, short, live := p.defaultAction()
	if p.saving {
		return []keyAction{{key: "d", label: label, short: short}, quit}
	}
	e := p.current()
	launch := e.Disabled == "" && len(e.Models) > 0
	newLabel := "new"
	if p.stage == stageHub {
		newLabel = "new " + e.Label() // the ↵ engine, said in words
	}
	keys := []keyAction{{"enter", newLabel, "new", launch}, {"c", "continue", "continue", launch}}
	if e.CanPick() {
		keys = append(keys, keyAction{"r", "resume", "resume", launch})
	}
	if label != "" {
		keys = append(keys, keyAction{"d", label, short, live})
	}
	return append(keys, quit)
}

// actionsLine renders the key chips, degrading from full labels to bare keys
// so every key, including d, survives on narrow terminals.
func (p *picker) actionsLine(width int) string {
	keys := p.keyActions()
	line := ""
	// Widest first: padded chips, then shorter labels and gaps, then bare keys.
	for _, level := range []struct {
		padded bool
		labels int // 0 none, 1 short, 2 full
		gap    string
	}{{true, 2, "   "}, {true, 2, "  "}, {true, 1, "  "}, {false, 1, "  "}, {false, 1, " "}, {true, 0, " "}, {false, 0, " "}} {
		parts := make([]string, len(keys))
		for i, k := range keys {
			chip := k.key
			if level.padded {
				chip = " " + k.key + " "
			}
			if k.live {
				chip = p.surface(chip, true)
			} else {
				// A dead key keeps readable ink; it only loses its raised cap.
				chip = p.dim(chip)
			}
			label := k.label
			if level.labels == 1 {
				label = k.short
			}
			switch {
			case level.labels == 0:
			default:
				chip += " " + p.dim(label)
			}
			parts[i] = chip
		}
		line = strings.Join(parts, level.gap)
		if ansi.StringWidth(line) <= width {
			break
		}
	}
	return line
}

// navLine lists the movement keys; nothing moves while a save is in flight.
// It also explains a bare ★ when a narrow card had no room for the words.
func (p *picker) navLine() string {
	if p.saving {
		return ""
	}
	legend := ""
	if p.legend {
		legend = "   " + p.glyphs().star + " fleet default"
	}
	if p.stage == stageHub {
		// Each key next to the engine it opens: these keys act at once.
		var keys []string
		for _, i := range p.spatialOrder() {
			keys = append(keys, p.slotKey(i)+" "+p.engines[i].Label())
		}
		return p.dim(strings.Join(keys, "   ") + legend)
	}
	if p.stage == stageModels {
		return p.dim(p.crossNav() + legend)
	}
	var nav []string
	if len(p.current().Models) > 0 {
		// Spaced pairs: some fonts fuse ←→ into one arrow.
		nav = append(nav, "↑ ↓ model", "← → effort")
		if !p.richCards() {
			nav = []string{"up/down model", "left/right effort"}
		}
	}
	if len(p.engines) > 1 || p.escToCross() {
		nav = append(nav, "esc back")
	}
	return p.dim(strings.Join(nav, "   ") + legend)
}

// warn writes a warning the way every surface does: the glyph, then the
// words, in the warning colour. Colour is never the only signal.
func (p *picker) warn(text string) string {
	if text == "" {
		return ""
	}
	return p.paint(p.caps.Palette.Yellow, "! "+text)
}

// noticeLine styles a notice: progress and confirmations are plain words,
// anything else the operator has to act on is a warning.
func (p *picker) noticeLine(text string) string {
	switch {
	case text == "":
		return ""
	case text == savingNotice, strings.HasPrefix(text, "Fleet default saved"), strings.Contains(text, "has no session picker"):
		return text
	}
	return p.warn(text)
}

// noticeText is the current notice, minus the saving notice the d key's own
// label already carries.
func (p *picker) noticeText() string {
	if p.saving && p.notice == savingNotice {
		return ""
	}
	return p.notice
}

// footerRows is the fixed height of the rich footer: spacer, actions,
// navigation, notice, spacer.
const footerRows = 5

func (p *picker) footerLines(width int) []string {
	return []string{"", p.fit(p.actionsLine(width), width), p.fit(p.navLine(), width), p.fit(p.noticeLine(p.noticeText()), width), ""}
}
func ansiStripText(s string) string { return ansi.Strip(s) }

// Plain/minimal and very small terminals share a compact viewport. Navigation
// and notices get space before decorative content; no off-screen selected row.
func (p *picker) renderCompact(width, height int) string {
	if height < 8 {
		return p.renderTiny(width, height)
	}
	// Bottom block: actions always, then navigation and the wrapped notice.
	// The chosen model and effort keep two rows even when a notice is long.
	minimum := min(len(p.engines), height-1) // one row per compass engine
	if p.stage == stageGrid {
		minimum = 1
		if len(p.current().Models) > 0 {
			minimum = 2
		}
	}
	if p.stage == stageModels {
		minimum = len(p.crossOrder()) + 1 // the cross's models and the effort strip
	}
	bottom := []string{p.fit(p.actionsLine(width), width)}
	var notice []string
	if text := p.noticeText(); text != "" {
		notice = strings.Split(ansi.Wrap(p.noticeLine(text), width, ""), "\n")
	}
	if nav := p.navLine(); nav != "" && len(bottom)+len(notice)+1+minimum <= height {
		bottom = append(bottom, p.fit(nav, width))
	}
	bottom = append(bottom, notice[:min(len(notice), max(0, height-minimum-len(bottom)))]...)
	var lines []string
	if p.stage == stageHub {
		lines = p.compactHub(width, height-len(bottom))
	} else if p.stage == stageModels {
		lines = p.compactModels(width, height-len(bottom))
	} else {
		lines = p.compactGrid(width, height-len(bottom))
	}
	lines = append(lines[:min(len(lines), height-len(bottom))], bottom...)
	for i := range lines {
		lines[i] = p.fit(lines[i], width)
	}
	return strings.Join(p.onCanvas(p.fillRows(lines[:min(height, len(lines))])), "\n")
}

func (p *picker) compactTitle() string { return p.bold("cxx") + p.dim(" / launchpad") }

// compactHub lists the engines one per row; usage and fleet default follow on
// a second row when every engine has room for one.
func (p *picker) compactHub(width, avail int) []string {
	labels := make([]string, len(p.engines))
	labelWidth := 0
	for i, e := range p.engines {
		key := slotWords[i]
		if i == p.focus {
			key += ", enter" // the engine enter, c and r start
		}
		labels[i] = e.Label() + " (" + key + ")"
		labelWidth = max(labelWidth, ansi.StringWidth(labels[i]))
	}
	var main, extra []string
	for _, i := range p.spatialOrder() {
		e := p.engines[i]
		// No row is marked as selected: each key opens its engine at once.
		marker, label := "  ", p.paint(p.accent(e.Name), padRight(labels[i], labelWidth))
		detail := ansi.Strip(p.summary(i))
		if e.Disabled != "" {
			detail = p.warn(e.Disabled)
		}
		main = append(main, marker+label+"  "+detail)
		note := ""
		if e.Name != config.EngineGrok && e.Disabled == "" {
			note = p.weeklyNotice(i)
		}
		room := width - 4
		if note != "" {
			room -= ansi.StringWidth(note) + 3
		}
		if p.everyCardAtDefault() {
			// As on the cross: a star on every row tells nothing apart.
		} else if d := p.hubDefault(i, room, false); d != "" {
			note = strings.TrimSpace(note + "   " + d)
		}
		extra = append(extra, note)
	}
	withExtra := 0
	for _, note := range extra {
		if note != "" {
			withExtra++
		}
	}
	showTitle, showBlank, showExtra := true, true, true
	for {
		n := len(main)
		if showExtra {
			n += withExtra
		}
		if showTitle {
			n++
		}
		if showBlank {
			n++
		}
		if n <= avail || (!showTitle && !showBlank && !showExtra) {
			break
		}
		switch {
		case showExtra:
			showExtra = false
		case showBlank:
			showBlank = false
		default:
			showTitle = false
		}
	}
	var lines []string
	if showTitle {
		lines = append(lines, p.compactTitle())
	}
	for i := range main {
		lines = append(lines, main[i])
		if showExtra && extra[i] != "" {
			lines = append(lines, strings.Repeat(" ", 4)+extra[i])
		}
	}
	if showBlank {
		lines = append(lines, "")
	}
	return lines
}

// compactGrid keeps the chosen model and its effort strip on screen first,
// then the engine header, the fleet-default legend, further models and the
// title, in that order.
func (p *picker) compactGrid(width, avail int) []string {
	e := p.current()
	header := p.bold(p.paint(p.accent(e.Name), e.Label()))
	if len(e.Models) == 0 {
		lines := append([]string{p.compactTitle(), header}, p.emptyState()...)
		return lines[max(0, len(lines)-max(1, avail)):]
	}
	if e.Disabled != "" {
		header += "  " + p.warn(e.Disabled)
	} else {
		header += "  " + p.weeklyNotice(p.focus)
	}
	status := ""
	if p.defaults != nil && e.Disabled == "" {
		status = p.gridDefault(width, false)
	}
	showTitle, showHeader, showStatus, showBlank := true, true, status != "", true
	rows := len(e.Models)
	count := func() int {
		n := rows + 1 // models and the effort strip
		for _, on := range []bool{showTitle, showHeader, showStatus, showBlank} {
			if on {
				n++
			}
		}
		return n
	}
	// Drop the least useful line until the block fits; the selected row and
	// its effort strip are never dropped.
	for count() > avail {
		switch {
		case rows > min(3, len(e.Models)):
			rows--
		case showBlank:
			showBlank = false
		case showTitle:
			showTitle = false
		case rows > 1:
			rows--
		case showStatus:
			showStatus = false
		case showHeader:
			showHeader = false
		default:
			avail = count() // nothing left to drop
		}
	}
	p.scroll(rows)
	c := p.cursors[p.focus]
	if rows < len(e.Models) {
		header += "  " + p.dim(fmt.Sprintf("%d / %d  more", c.model+1, len(e.Models)))
	}
	var lines []string
	if showTitle {
		lines = append(lines, p.compactTitle())
	}
	if showHeader {
		lines = append(lines, header)
	}
	if showStatus {
		lines = append(lines, status)
	}
	starRow := p.defaultRow(p.focus)
	for i := c.offset; i < min(len(e.Models), c.offset+rows); i++ {
		mark := ""
		if i == starRow {
			mark = " " + p.paint(p.accent(e.Name), p.glyphs().star)
		}
		name := p.fit(modelName(e.Models[i].ID), width-2-ansi.StringWidth(mark))
		if i == c.model {
			lines = append(lines, p.bold(p.paint(p.accent(e.Name), "> "+name))+mark)
		} else {
			lines = append(lines, "  "+p.dim(name)+mark)
		}
	}
	lines = append(lines, p.effortSegments(width))
	if showBlank {
		lines = append(lines, "")
	}
	return lines
}

// renderTiny serves terminals under eight rows: the choice and one action row.
func (p *picker) renderTiny(width, height int) string {
	lines := []string{p.fit(p.current().Label()+" "+ansiStripText(p.summary(p.focus)), width), p.fit("enter new  c continue  q quit", width)}
	if label, _, _ := p.defaultAction(); label != "" {
		lines[1] = p.fit("enter new  d default  q quit", width)
		if p.stage == stageGrid && len(p.current().Models) > 0 {
			c := p.cursors[p.focus]
			action := "d default enter q"
			if p.saving {
				action = "q quit / saving"
			}
			lines = []string{p.fit("> "+modelName(p.current().Models[c.model].ID), width), p.effortSegments(width), p.fit(action, width)}
			if p.isFleetDefault() {
				lines = append(lines, "fleet default")
			}
		}
	}
	if p.notice != "" {
		lines = append(lines, strings.Split(ansi.Wrap(p.noticeLine(p.notice), width, ""), "\n")...)
	}
	return strings.Join(p.onCanvas(p.fillRows(lines[:min(height, len(lines))])), "\n")
}

// fillRows pads a painted layout to the terminal's height, so the canvas is
// one full rectangle and never a strip with the terminal's own colour below.
func (p *picker) fillRows(lines []string) []string {
	if p.caps.Palette.Canvas == "" {
		return lines
	}
	for len(lines) < p.height {
		lines = append(lines, "")
	}
	return lines
}
