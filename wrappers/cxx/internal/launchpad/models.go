package launchpad

import (
	"fmt"
	"slices"
	"sort"
	"strings"

	"github.com/charmbracelet/x/ansi"
)

// The single-engine model cross (docs/terminal-design.md §8). With exactly
// one engine on the host, its models take the compass slots the engines take
// on a multi-engine host: the arrows select a model, enter launches it. The
// models and their tiers come from the signed catalog; a catalog without
// tiers (an older server) or with fewer than two ranked models keeps the
// single model card.

// rankSlots places the cross's models by rank: the highest tier on top (↑),
// the second on the right (→), the third on the left (←), the lowest at the
// bottom (↓). Values are compass slots in slotKeys order (←, →, ↓, ↑).
var rankSlots = [4]int{3, 1, 0, 2}

// crossEligible reports whether a model may take a slot: it is ranked and
// launchable. A placeholder for a selection the catalog lacks has no tier.
func crossEligible(m Model) bool {
	return m.ID != "" && m.Tier >= 1 && m.Tier <= 5 && m.Unavailable == ""
}

// modelCross picks up to four of models for the cross and returns, per
// compass slot, the model's index or -1. ok is false when the cross does not
// apply: the anchor (the model enter launches without moving) is not
// eligible, or fewer than two models are.
//
// One model per tier comes first, highest tiers first, so a catalog that
// lists three versions of the top family still shows the families below it;
// the anchor represents its own tier, so it is always on the cross. Fewer
// than four tiers leave room for the next-ranked models. The picks are then
// placed by tier (catalog order within a tier) through rankSlots.
//
// Within a tier a Claude Mythos model ranks ahead of the others (mythos.go):
// the catalog carries Mythos only while the fleet has access, and then the
// newest Mythos takes the place the newest Fable took. A start model of that
// tier still stands for it.
func modelCross(engine string, models []Model, anchor int) (slots [4]int, ok bool) {
	slots = [4]int{-1, -1, -1, -1}
	if anchor < 0 || anchor >= len(models) || !crossEligible(models[anchor]) {
		return slots, false
	}
	var ranked []int
	for i, m := range models {
		if crossEligible(m) {
			ranked = append(ranked, i)
		}
	}
	if len(ranked) < 2 {
		return slots, false
	}
	byRank := func(list []int) {
		sort.SliceStable(list, func(a, b int) bool {
			ma, mb := models[list[a]], models[list[b]]
			if ma.Tier != mb.Tier {
				return ma.Tier > mb.Tier
			}
			if xa, xb := isMythosModel(engine, ma.ID), isMythosModel(engine, mb.ID); xa != xb {
				return xa
			}
			return list[a] < list[b]
		})
	}
	byRank(ranked)
	var picked []int
	seen := map[int]bool{}
	for _, i := range ranked {
		tier := models[i].Tier
		if seen[tier] {
			continue
		}
		seen[tier] = true
		if models[anchor].Tier == tier {
			i = anchor
		}
		picked = append(picked, i)
	}
	if len(picked) > 4 {
		picked = picked[:4]
		if !slices.Contains(picked, anchor) {
			picked[3] = anchor
		}
	}
	for _, i := range ranked {
		if len(picked) == 4 {
			break
		}
		if !slices.Contains(picked, i) {
			picked = append(picked, i)
		}
	}
	byRank(picked)
	for rank, i := range picked {
		slots[rankSlots[rank]] = i
	}
	return slots, true
}

// crossOrder lists the filled slots in screen order: ↑, ←, →, ↓.
func (p *picker) crossOrder() []int {
	var order []int
	for _, slot := range []int{3, 0, 1, 2} {
		if p.slots[slot] >= 0 {
			order = append(order, slot)
		}
	}
	return order
}

// openCross switches to the model cross around the focused cursor. It
// reports false, and changes nothing, when the cross does not apply.
func (p *picker) openCross() bool {
	if len(p.engines) != 1 || p.current().Disabled != "" {
		return false
	}
	slots, ok := modelCross(p.current().Name, p.current().Models, p.cursors[p.focus].model)
	if !ok {
		return false
	}
	// A model chosen in the full grid that is already on the cross keeps the
	// cross where it was, so the cards do not move under the operator.
	if !p.crossReady || !slices.Contains(p.slots[:], p.cursors[p.focus].model) {
		p.slots = slots
	}
	p.crossReady = true
	p.stage = stageModels
	return true
}

// escToCross reports whether esc in the full grid returns to the cross:
// only when the cross can hold the model chosen there. Otherwise esc quits,
// as it did on a one-engine host before, and the grid does not say "back".
func (p *picker) escToCross() bool {
	if !p.crossReady || p.stage != stageGrid {
		return false
	}
	_, ok := modelCross(p.current().Name, p.current().Models, p.cursors[p.focus].model)
	return ok
}

// selectSlot moves the selection to the model in slot.
func (p *picker) selectSlot(slot int) { p.moveCursor(p.slots[slot]) }

// moveCursor moves the selection to the model in row. Each model keeps the
// effort it was last shown with; a model not yet selected starts at its own
// default effort.
func (p *picker) moveCursor(row int) {
	c := &p.cursors[p.focus]
	if row < 0 || row == c.model {
		return
	}
	if p.picked == nil {
		p.picked = map[int]int{}
	}
	p.picked[c.model] = c.effort
	if p.idles() {
		p.bandFrom, p.band, p.charge = c.model, 0, 0
	}
	c.model = row
	m := p.current().Models[row]
	p.notice = m.Unavailable
	if effort, ok := p.picked[row]; ok {
		c.effort = effort
		return
	}
	c.effort = 0
	want := snapEffort(m, "")
	for i, effort := range m.Efforts {
		if effort == want {
			c.effort = i
		}
	}
}

// stepEffort moves the selected model's effort and stops at both ends; a
// model without the setting keeps none. No reveal replays: the cross stays
// still.
func (p *picker) stepEffort(delta int) {
	c := &p.cursors[p.focus]
	next := c.effort + delta
	if next >= 0 && next < len(p.current().Models[c.model].Efforts) {
		c.effort = next
		if p.idles() {
			p.charge = 0 // the nebula's strip charges up; the cards stay still
		}
	}
}

const crossEffortLabel = "Effort"

// crossEffortLine is the selected model's effort strip.
func (p *picker) crossEffortLine(width int) string {
	strip := p.effortSegments(width - len(crossEffortLabel))
	c := p.cursors[p.focus]
	// The strip brings its own two-cell margin, except without a setting;
	// a scrolled one fills it with "<" and needs the gap after the label.
	switch {
	case len(p.current().Models[c.model].Efforts) == 0:
		strip = "  " + strip
	case strings.HasPrefix(ansi.Strip(strip), "<"):
		strip = " " + strip
	}
	return p.fit(p.dim(crossEffortLabel)+strip, width)
}

// crossEffortWidth is the widest effort line any model on the cross can
// show, so the line keeps its place while the selection moves.
func (p *picker) crossEffortWidth() int {
	// A cross without any effort setting still says so uncut.
	widest := ansi.StringWidth("  no effort setting")
	for _, row := range p.slots {
		if row < 0 {
			continue
		}
		// Each value in its brackets and one space between, inside the
		// two-cell scroll margins; one more cell for the default's star.
		strip := 4
		for _, effort := range p.current().Models[row].Efforts {
			strip += ansi.StringWidth(effort) + 3
		}
		widest = max(widest, strip)
	}
	return len(crossEffortLabel) + widest
}

// crossEffort is the effort the model in row launches with.
func (p *picker) crossEffort(row int) string {
	m := p.current().Models[row]
	c := p.cursors[p.focus]
	index, ok := c.effort, row == c.model
	if !ok {
		index, ok = p.picked[row]
	}
	if ok && index < len(m.Efforts) {
		return m.Efforts[index]
	}
	if ok {
		return ""
	}
	return snapEffort(m, "")
}

// tierLine is a model card's second row: the tier and the effort it
// launches with.
func (p *picker) tierLine(row int) string {
	parts := []string{fmt.Sprintf("Tier %d", p.current().Models[row].Tier)}
	if effort := p.crossEffort(row); effort != "" {
		parts = append(parts, effort)
	}
	return strings.Join(parts, " "+p.glyphs().dot+" ")
}

// crossStar marks the card of the fleet-default model, and only that card:
// one star tells the cards apart. The default is a pair, so a card that
// launches with another effort names the default's.
func (p *picker) crossStar(row int) string {
	d := p.fleetValue(p.focus)
	e := p.current()
	if d == nil || e.Models[row].ID != d.Model {
		return ""
	}
	if d.Effort == "" || d.Effort == p.crossEffort(row) {
		return p.starred(e.Name, "fleet default")
	}
	return p.starred(e.Name, "fleet default "+p.glyphs().dot+" "+d.Effort)
}

// crossDefaultOnCard reports whether the fleet-default model has a card.
func (p *picker) crossDefaultOnCard() bool {
	d := p.fleetValue(p.focus)
	if d == nil {
		return false
	}
	for _, row := range p.slots {
		if row >= 0 && p.current().Models[row].ID == d.Model {
			return true
		}
	}
	return false
}

// crossDefault is the fleet-default line below the cross: why the default
// is not known yet, or the pair when its model has no card. A default on a
// card is said there, once.
func (p *picker) crossDefault(width int) string {
	if p.defaults == nil || p.crossDefaultOnCard() {
		return ""
	}
	return p.gridDefault(width, false)
}

func (p *picker) selectMark() string {
	if p.richCards() {
		return "▸ "
	}
	return "> "
}

// crossHeading is a model card's first row: the key that selects it and the
// model; the selected card marks the model ▸ (> in ASCII) and carries ↵.
// key styles a key cap: cards raise it as a chip, the nebula lights it.
func (p *picker) crossHeading(slot, width int, key func(k string, live bool) string) string {
	e := p.current()
	row := p.slots[slot]
	name := modelName(e.Models[row].ID)
	selected := row == p.cursors[p.focus].model
	if selected {
		name = p.bold(p.paint(p.accent(e.Name), p.selectMark()+name))
	} else {
		// Its own ink: the nebula has no card text colour to inherit.
		name = p.paint(p.caps.Palette.Text, name)
	}
	left := key(p.slotKey(slot), true) + " " + name
	if !selected {
		return left
	}
	return joinSides(left, key(p.enterKey(), true), width)
}

// selectedSlot is the compass slot of the selected model on the cross. The
// cross may not hold it (the clouds' centre launches the start model, which a
// model chosen in the grid can displace); the camera then looks up, where the
// grid's models lead.
func (p *picker) selectedSlot() int {
	if slot := p.cloudSlotOf(p.cursors[p.focus].model); slot >= 0 {
		return slot
	}
	return 3
}

// crossCard is one model card: heading, tier line and, when fleet defaults
// are on, the ★ row, reserved on every card so the cards keep one height.
func (p *picker) crossCard(slot, width int) []string {
	e := p.current()
	row := p.slots[slot]
	inner := width - 4
	content := []string{p.crossHeading(slot, inner, p.chip), p.dim(p.tierLine(row))}
	if p.defaults != nil {
		content = append(content, p.crossStar(row))
	}
	return p.card(content, nil, width, row == p.cursors[p.focus].model, e.Name)
}

// crossCardNeed is the width slot's card needs to show its rows uncut.
func (p *picker) crossCardNeed(slot int) int {
	row := p.slots[slot]
	name := p.selectMark() + modelName(p.current().Models[row].ID)
	need := ansi.StringWidth(p.chip(p.slotKey(slot), true)) + 1 + ansi.StringWidth(name) + 2 + ansi.StringWidth(p.chip(p.enterKey(), true))
	need = max(need, ansi.StringWidth(p.tierLine(row)))
	return max(need, ansi.StringWidth(ansi.Strip(p.crossStar(row))))
}

// crossFacts is the engine's line under the cross: what belongs to the
// engine, not to a model, said once: its name, weekly usage and the
// fleet-default state when no card says it.
func (p *picker) crossFacts(width int) string {
	e := p.current()
	line := p.bold(p.paint(p.accent(e.Name), e.Label())) + "  " + p.quotaBar(p.focus, 28)
	if d := p.crossDefault(width); d != "" {
		line += "   " + d
	}
	return p.fit(line, width)
}

// modelCrossCards lays out the model cross on the shared origin: ↑ above,
// ← and → beside it, ↓ below, the engine's facts and the selected model's
// effort strip under the cross. The stems and paths stay neutral except the
// one leading to the selection. It returns the origin's row.
func (p *picker) modelCrossCards(body scene, mid, panelWidth int) int {
	e := p.current()
	var cards [4][]string
	var widths [4]int
	for slot, row := range p.slots {
		if row < 0 {
			continue
		}
		widths[slot] = panelWidth
		if slot >= 2 {
			widths[slot] = max(panelWidth, min(p.crossCardNeed(slot)+4, mid*2-2))
		}
		cards[slot] = p.crossCard(slot, widths[slot])
	}
	lead := func(slot int) string {
		if p.slots[slot] == p.cursors[p.focus].model {
			return p.accent(e.Name)
		}
		return p.caps.Palette.Border
	}
	p.placeCard(body, mid-widths[3]/2, 0, cards[3], false)
	top := len(cards[3]) + 1 // the row of the side cards
	nodeRow := top + 1
	for y := top - 1; y < nodeRow; y++ {
		body.put(mid, y, p.paint(lead(3), "│"))
	}
	if cards[0] != nil {
		p.placeCard(body, 0, top, cards[0], false)
		body.put(panelWidth, nodeRow, p.paint(lead(0), strings.Repeat("─", mid-panelWidth)))
	}
	p.placeCard(body, mid+7, top, cards[1], false)
	body.put(mid+1, nodeRow, p.paint(lead(1), strings.Repeat("─", 6)))
	bottom := top + len(cards[1])
	if cards[2] != nil {
		row := bottom + 1
		for y := nodeRow + 1; y < row; y++ {
			body.put(mid, y, p.paint(lead(2), "│"))
		}
		p.placeCard(body, mid-widths[2]/2, row, cards[2], false)
		bottom = row + len(cards[2])
	}
	facts := p.crossFacts(mid * 2)
	body.put(max(0, mid-ansi.StringWidth(facts)/2), bottom+1, facts)
	width := min(p.crossEffortWidth(), mid*2)
	body.put(max(0, mid-width/2), bottom+2, p.crossEffortLine(width))
	return nodeRow
}

// modelCrossRows is the height the model cross needs, measured from its
// cards like crossRows: a terminal too short for it gets the compact list.
func (p *picker) modelCrossRows() int {
	height := len(p.crossCard(3, 40))
	rows := height + 1 + height + 3 // ↑, stem, the side row, facts, effort
	if p.slots[2] >= 0 {
		rows += 1 + height
	}
	return rows
}

// compactModels lists the cross's models one per row in screen order, the
// selection marked > and carrying "enter"; the engine's facts head the list
// and the selected model's effort strip follows it.
func (p *picker) compactModels(width, avail int) []string {
	e := p.current()
	c := p.cursors[p.focus]
	header := p.bold(p.paint(p.accent(e.Name), e.Label())) + "  " + p.weeklyNotice(p.focus)
	order := p.crossOrder()
	labels := make([]string, len(order))
	labelWidth := 0
	for i, slot := range order {
		key := slotWords[slot]
		if p.slots[slot] == c.model {
			key += ", enter"
		}
		labels[i] = modelName(e.Models[p.slots[slot]].ID) + " (" + key + ")"
		labelWidth = max(labelWidth, ansi.StringWidth(labels[i]))
	}
	// The default's row says "★ fleet default" itself, as its card does. A
	// row too narrow for the words keeps a bare ★, and the status line
	// above the list names the pair: one statement, never two.
	build := func(words bool) []string {
		var rows []string
		for i, slot := range order {
			row := p.slots[slot]
			label := padRight(labels[i], labelWidth)
			mark := ""
			if star := p.crossStar(row); star != "" {
				mark = "  " + star
				if !words {
					mark = "  " + p.paint(p.accent(e.Name), p.glyphs().star)
				}
			}
			if row == c.model {
				rows = append(rows, p.bold(p.paint(p.accent(e.Name), "> "+label))+"  "+p.tierLine(row)+mark)
			} else {
				rows = append(rows, "  "+p.dim(label)+"  "+p.dim(p.tierLine(row))+mark)
			}
		}
		return rows
	}
	rows := build(true)
	status := p.crossDefault(width)
	for _, row := range rows {
		if ansi.StringWidth(row) > width {
			rows = build(false)
			if p.defaults != nil {
				status = p.gridDefault(width, false)
			}
			break
		}
	}
	showTitle, showHeader, showStatus, showBlank := true, true, status != "", true
	count := func() int {
		n := len(rows) + 1 // models and the effort strip
		for _, on := range []bool{showTitle, showHeader, showStatus, showBlank} {
			if on {
				n++
			}
		}
		return n
	}
	// The models and the effort strip are never dropped; the rest goes least
	// useful first.
	for count() > avail {
		switch {
		case showBlank:
			showBlank = false
		case showTitle:
			showTitle = false
		case showStatus:
			showStatus = false
		case showHeader:
			showHeader = false
		default:
			avail = count()
		}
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
	lines = append(lines, rows...)
	lines = append(lines, p.crossEffortLine(width))
	if showBlank {
		lines = append(lines, "")
	}
	return lines
}

// crossNav is the navigation row of the model cross: the live arrows, the
// effort keys when the selected model has a choice, then the way to the full
// grid for the models beyond the cross.
func (p *picker) crossNav() string {
	var keys []string
	for _, slot := range p.crossOrder() {
		keys = append(keys, p.slotKey(slot))
	}
	sep, effortKeys := " ", "- +"
	if !p.richCards() {
		sep, effortKeys = "/", "-/+"
	}
	nav := strings.Join(keys, sep) + " model"
	if p.cloudSkin() && p.open >= 0 {
		// The way back to the centre is the key opposite the open cloud.
		nav += "   " + slotArrows[oppositeSlot[p.open]] + " back"
	}
	if len(p.current().Models[p.cursors[p.focus].model].Efforts) > 1 {
		nav += "   " + effortKeys + " effort"
	}
	return nav + "   tab all models"
}
