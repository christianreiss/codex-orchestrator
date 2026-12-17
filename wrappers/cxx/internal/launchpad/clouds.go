package launchpad

// The model clouds' state (docs/terminal-design.md §8). On the nebula the
// one-engine cross has no filaments and no centre star: you start in the
// centre, where what enter launches stands, and no model is open. An arrow
// opens the cloud of the model on that side; the opposite arrow closes it and
// returns to the centre.
//
// The cursor keeps meaning what enter launches: in the centre the start model
// (homeRow), in an open cloud its model. Launching, saving the fleet default
// and the full grid therefore work as they do on the cards.

// growFrames is how many 30 fps frames a cloud takes to open or to close.
const growFrames = 8

// oppositeSlot is the key that closes a cloud: ← closes →, ↑ closes ↓. Slots
// are in slotKeys order (←, →, ↓, ↑).
var oppositeSlot = [4]int{1, 0, 3, 2}

// cloudSkin reports whether the model cross is drawn as clouds. The cards and
// the compact list keep the cross's old selection: the start model is
// selected and an arrow selects another.
func (p *picker) cloudSkin() bool { return p.stage == stageModels && p.nebula() }

// cloudSlotOf is the compass slot of the cloud showing the model in row, or
// -1 when the cross does not hold it.
func (p *picker) cloudSlotOf(row int) int {
	for slot, r := range p.slots {
		if r >= 0 && r == row {
			return slot
		}
	}
	return -1
}

// growTarget is what a cloud's openness heads for: fully open, or closed.
func (p *picker) growTarget(slot int) int {
	if slot == p.open {
		return growFrames
	}
	return 0
}

// growing reports whether a cloud still opens or closes.
func (p *picker) growing() bool {
	for slot, g := range p.grow {
		if g != p.growTarget(slot) {
			return true
		}
	}
	return false
}

// stepGrow moves every cloud one frame toward its target. A change of mind
// mid-flight turns around from where the cloud is.
func (p *picker) stepGrow() {
	for slot := range p.grow {
		switch target := p.growTarget(slot); {
		case p.grow[slot] < target:
			p.grow[slot]++
		case p.grow[slot] > target:
			p.grow[slot]--
		}
	}
}

// snapGrow puts every cloud on its target at once.
func (p *picker) snapGrow() {
	for slot := range p.grow {
		p.grow[slot] = p.growTarget(slot)
	}
}

// setOpen opens the cloud in slot (-1: none, the centre). Only the nebula
// animates it; the cards, and reduced motion, jump, so the cards never tick.
func (p *picker) setOpen(slot int) {
	p.open = slot
	if !p.idles() {
		p.snapGrow()
	}
}

// cloudArrow is a compass key on the cloud skin. In the centre it opens the
// cloud on that side. In an open cloud the opposite key closes it, back to the
// centre, and a key to the side opens the cloud there. An empty slot, and the
// key of the cloud that is open already, do nothing.
func (p *picker) cloudArrow(slot int) {
	switch {
	case slot == p.open:
	case p.open >= 0 && slot == oppositeSlot[p.open]:
		p.moveCursor(p.homeRow)
		p.setOpen(-1)
	case p.slots[slot] >= 0:
		p.moveCursor(p.slots[slot])
		p.setOpen(slot)
	}
}

// keepSelectionOnCross is for a terminal that falls back to the cards. The
// clouds' centre launches the start model, which a model chosen in the grid
// can have displaced from the cross; the cards select what enter launches, so
// the cross is placed around it again and its card is the open one.
func (p *picker) keepSelectionOnCross() {
	if p.stage != stageModels || p.nebula() || p.cloudSlotOf(p.cursors[p.focus].model) >= 0 {
		return
	}
	if p.openCross() {
		p.open = p.cloudSlotOf(p.cursors[p.focus].model)
		p.snapGrow()
	}
}

// returnToCross decides which cloud stands open when esc leaves the full
// grid: the state it was entered from when the model there is still the
// chosen one (the centre stays the centre), otherwise the cloud of the model
// chosen in the grid. The camera carries the change, so nothing animates.
func (p *picker) returnToCross() {
	model := p.cursors[p.focus].model
	open := p.cloudSlotOf(model)
	if model == p.tabModel && (p.tabOpen < 0 || p.slots[p.tabOpen] == model) {
		open = p.tabOpen
	}
	p.open = open
	p.snapGrow()
}

// effortIndex is the effort the model in row launches with, as an index into
// its efforts; ok is false when the model has none.
func (p *picker) effortIndex(row int) (index int, ok bool) {
	m := p.current().Models[row]
	if len(m.Efforts) == 0 {
		return 0, false
	}
	if c := p.cursors[p.focus]; row == c.model {
		return min(c.effort, len(m.Efforts)-1), true
	}
	if i, shown := p.picked[row]; shown && i < len(m.Efforts) {
		return i, true
	}
	want := snapEffort(m, "")
	for i, effort := range m.Efforts {
		if effort == want {
			return i, true
		}
	}
	return 0, true
}

// defaultPlace says where the fleet default is written. Once per state, never
// twice: the centre, a cloud, or the facts line.
type defaultPlace int

const (
	// defaultInFacts: no model on screen is the default (it has no cloud, or
	// it is not known yet), so the facts line names the pair, or why not.
	defaultInFacts defaultPlace = iota
	// defaultInCentre: the start model is the default; the centre says so.
	defaultInCentre
	// defaultOnCloud: a cloud's model is the default. The open cloud says it in
	// words; a closed one carries a bare ★ and the navigation row the legend.
	defaultOnCloud
)

// cloudDefaultPlace reports where the fleet default is written in the current
// state, and for defaultOnCloud the cloud's slot.
func (p *picker) cloudDefaultPlace() (defaultPlace, int) {
	d := p.defaultRow(p.focus)
	switch {
	case d < 0:
		return defaultInFacts, -1
	case p.open < 0 && d == p.homeRow:
		return defaultInCentre, -1
	}
	if slot := p.cloudSlotOf(d); slot >= 0 {
		return defaultOnCloud, slot
	}
	return defaultInFacts, -1
}

// cloudFacts is the engine's line at the foot of the clouds: its name, weekly
// usage and, when no cloud says it, the fleet-default state.
func (p *picker) cloudFacts(width int) string {
	e := p.current()
	line := p.bold(p.paint(p.accent(e.Name), e.Label())) + "  " + p.quotaBar(p.focus, 28)
	if place, _ := p.cloudDefaultPlace(); place == defaultInFacts && p.defaults != nil {
		line += "   " + p.gridDefault(width, false)
	}
	return p.fit(line, width)
}
