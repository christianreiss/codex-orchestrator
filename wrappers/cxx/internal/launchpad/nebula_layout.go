package launchpad

import (
	"fmt"
	"math"

	"github.com/charmbracelet/x/ansi"
)

// Layout of the nebula skin, in stage coordinates: x from the stage's left
// edge, y from the first body row. renderNebula shifts both scenes by the
// camera and composes them.

// nebStage is where the nebula's content sits on the screen. The clouds and
// the sky cover the whole terminal; the words stay inside the stage.
type nebStage struct {
	x0, y0  int // screen position of the body's top-left cell
	w, body int // stage width and body rows
	title   int // screen row of the title
	foot    int // screen row of the footer's first line
}

func (p *picker) stageGeometry() nebStage {
	w := min(132, p.width-2)
	body := min(22, p.height-2-footerRows)
	top := max(0, (p.height-(2+body+footerRows))/3)
	return nebStage{x0: (p.width - w) / 2, y0: top + 2, w: w, body: body, title: top, foot: top + 2 + body}
}

type point struct{ x, y int }

// block is text with its place.
type block struct {
	x, y  int
	lines []string
}

// pill is a key cap's light: a few cells glowing in tint behind the key.
type pill struct {
	x, y, w int
	tint    rgb
	gain    float64
	owner   int // engine index
}

// thread is a filament of light, cells ordered from its source outward, so a
// pulse can travel along it.
type thread struct {
	alpha    float64 // set per frame: how visible the filament's scene is
	cells    []threadCell
	from, to rgb
	phase    float64
}

type threadCell struct {
	x, y  int
	glyph string
}

// hubScene is the compass: one block of text per engine around a centre
// star, faint model trees below the blocks, a cloud behind each engine and
// a filament from the star to each block.
type hubScene struct {
	star   point
	blocks []block
	trees  []block
	clouds []cloud
	pills  []pill
	thread []thread
	halo   cloud
	// below holds what stands under the model cross: the engine's facts and
	// the effort strip, with the strip's glow in belowClouds.
	below       []block
	belowClouds []cloud
}

func (p *picker) hubScene(st nebStage) hubScene {
	n := len(p.engines)
	mid := st.w / 2
	bw := min(34, mid-9)
	s := hubScene{blocks: make([]block, n), trees: make([]block, n), clouds: make([]cloud, n), thread: make([]thread, n)}
	for i := range p.engines {
		s.blocks[i].lines = append([]string{p.engineHeading(i, bw, p.lightKey)}, p.engineLines(i, bw)...)
	}
	bh := len(s.blocks[0].lines)
	spread := max(0, (mid-10-bw)/3)
	lx := max(1, mid-9-bw-spread)
	rx := st.w - lx - bw
	treeRows := 0
	if n <= 2 {
		for _, e := range p.engines {
			treeRows = max(treeRows, min(len(e.Models), 6))
		}
		treeRows = max(0, min(treeRows, st.body-bh-3))
		top := max(0, (st.body-(bh+1+treeRows))/2)
		s.star = point{mid, top}
		s.blocks[0].x, s.blocks[0].y = lx, top
		if n > 1 {
			s.blocks[1].x, s.blocks[1].y = rx, top
		}
		for i := range p.engines {
			s.trees[i] = block{x: s.blocks[i].x + 1, y: top + bh + 1, lines: p.ghostTree(i, bw-2, treeRows)}
		}
	} else {
		up := 0
		if n == 4 {
			up = bh + 2
		}
		top := max(0, (st.body-(up+bh+2+bh))/2)
		my := top + up
		s.star = point{mid, my}
		s.blocks[0].x, s.blocks[0].y = lx, my
		s.blocks[1].x, s.blocks[1].y = rx, my
		s.blocks[2].x, s.blocks[2].y = mid-bw/2, my+bh+2
		if n == 4 {
			s.blocks[3].x, s.blocks[3].y = mid-bw/2, top
		}
	}
	for i, e := range p.engines {
		b := s.blocks[i]
		tint, gain := engineRGB(e.Name), 0.3
		if e.Disabled != "" {
			tint, gain = nebBorder, 0.14
		}
		// The cloud sits on what the block actually shows, tree included.
		depth, cw := bh, 0
		for _, line := range b.lines {
			cw = max(cw, ansi.StringWidth(line))
		}
		if t := s.trees[i]; len(t.lines) > 0 {
			depth = t.y - b.y + len(t.lines)
			for _, line := range t.lines {
				cw = max(cw, 1+ansi.StringWidth(line))
			}
		}
		s.clouds[i] = cloud{x: float64(b.x) + float64(cw)/2, y: float64(b.y) + float64(depth)/2, rx: float64(cw)/2 + 10, ry: float64(depth)/2 + 3, tint: tint.Mix(rgb{R: 255, G: 255, B: 255}, 0.08), gain: gain, wisp: 1}
		s.pills = append(s.pills, pill{x: b.x, y: b.y, w: 3, tint: tint, gain: 0.5, owner: i})
		if i == p.focus && n > 1 {
			glow, g := nebText, 0.3
			if !p.launchable(i) {
				glow, g = nebBorder, 0.16
			}
			s.pills = append(s.pills, pill{x: b.x + bw - 3, y: b.y, w: 3, tint: glow, gain: g, owner: i})
		}
		th := thread{from: nebText, to: tint, phase: float64(i) * 0.83}
		switch i {
		case 0:
			for x := mid - 2; x > b.x+bw; x-- {
				th.cells = append(th.cells, threadCell{x, s.star.y, "─"})
			}
		case 1:
			for x := mid + 2; x < b.x-1; x++ {
				th.cells = append(th.cells, threadCell{x, s.star.y, "─"})
			}
		case 2:
			for y := s.star.y + 1; y < b.y; y++ {
				th.cells = append(th.cells, threadCell{mid, y, "│"})
			}
		case 3:
			for y := s.star.y - 1; y >= b.y+bh; y-- {
				th.cells = append(th.cells, threadCell{mid, y, "│"})
			}
		}
		s.thread[i] = th
	}
	s.halo = cloud{x: float64(mid) + 0.5, y: float64(s.star.y) + 0.5, rx: 8, ry: 3.2, tint: nebText, gain: 0.13}
	return s
}

// modelScene is the single-engine model cross in the nebula: the models on
// the compass slots around the centre star (↑ highest tier, → second, ←
// third, ↓ lowest; models.go), one soft cloud each in the engine's colour,
// the engine's facts and the effort strip under the cross. One engine means
// one tint, so the selection is told apart by more than colour: its cloud is
// brighter, its filament lit, and its heading keeps ▸ and ↵.
func (p *picker) modelScene(st nebStage) hubScene {
	e := p.current()
	tint := engineRGB(e.Name)
	mid := st.w / 2
	bw := min(34, mid-9)
	s := hubScene{blocks: make([]block, 4), trees: make([]block, 4), clouds: make([]cloud, 4), thread: make([]thread, 4)}
	bh := p.modelBlockRows()
	for slot, row := range p.slots {
		if row < 0 {
			continue
		}
		lines := []string{p.crossHeading(slot, bw, p.lightKey), p.dim(p.tierLine(row))}
		if p.defaults != nil {
			lines = append(lines, p.crossStar(row))
		}
		s.blocks[slot].lines = lines
	}
	spread := max(0, (mid-10-bw)/3)
	lx := max(1, mid-9-bw-spread)
	rx := st.w - lx - bw
	up := 0
	if p.slots[3] >= 0 {
		up = bh + 2
	}
	top := max(0, (st.body-p.modelSceneRows())/2)
	my := top + up
	s.star = point{mid, my}
	s.blocks[0].x, s.blocks[0].y = lx, my
	s.blocks[1].x, s.blocks[1].y = rx, my
	s.blocks[2].x, s.blocks[2].y = mid-bw/2, my+bh+2
	s.blocks[3].x, s.blocks[3].y = mid-bw/2, top
	selected := p.cursors[p.focus].model
	for slot, row := range p.slots {
		if row < 0 {
			continue
		}
		b := s.blocks[slot]
		on := row == selected
		cw := 0
		for _, line := range b.lines {
			cw = max(cw, ansi.StringWidth(line))
		}
		gain, key := 0.16, 0.3
		if on {
			gain, key = 0.34, 0.5
		}
		s.clouds[slot] = cloud{x: float64(b.x) + float64(cw)/2, y: float64(b.y) + float64(bh)/2, rx: float64(cw)/2 + 10, ry: float64(bh)/2 + 3, tint: tint.Mix(rgb{R: 255, G: 255, B: 255}, 0.08), gain: gain, wisp: 1}
		s.pills = append(s.pills, pill{x: b.x, y: b.y, w: 3, tint: tint, gain: key, owner: slot})
		th := thread{from: nebBorder, to: tint.Mix(nebCanvas, 0.45), phase: float64(slot) * 0.83}
		if on {
			s.pills = append(s.pills, pill{x: b.x + bw - 3, y: b.y, w: 3, tint: nebText, gain: 0.3, owner: slot})
			th.from, th.to = nebText, tint
		}
		switch slot {
		case 0:
			for x := mid - 2; x > b.x+bw; x-- {
				th.cells = append(th.cells, threadCell{x, s.star.y, "─"})
			}
		case 1:
			for x := mid + 2; x < b.x-1; x++ {
				th.cells = append(th.cells, threadCell{x, s.star.y, "─"})
			}
		case 2:
			for y := s.star.y + 1; y < b.y; y++ {
				th.cells = append(th.cells, threadCell{mid, y, "│"})
			}
		case 3:
			for y := s.star.y - 1; y >= b.y+bh; y-- {
				th.cells = append(th.cells, threadCell{mid, y, "│"})
			}
		}
		s.thread[slot] = th
	}
	// Under the cross: the engine's facts, then the selected model's effort
	// strip, glowing warmer the higher the effort; a change charges it up.
	y := my + bh + 1
	if p.slots[2] >= 0 {
		y = s.blocks[2].y + bh + 1
	}
	facts := p.crossFacts(st.w)
	s.below = append(s.below, block{x: max(0, mid-ansi.StringWidth(facts)/2), y: y, lines: []string{facts}})
	width := min(p.crossEffortWidth(), st.w)
	s.below = append(s.below, block{x: max(0, mid-width/2), y: y + 1, lines: []string{p.crossEffortLine(width)}})
	efforts := e.Models[selected].Efforts
	if len(efforts) > 0 {
		heat := float64(p.cursors[p.focus].effort+1) / float64(len(efforts))
		if p.charge < chargeFrames {
			heat *= float64(p.charge+1) / float64(chargeFrames+1)
		}
		s.belowClouds = append(s.belowClouds, cloud{x: float64(mid) + 0.5, y: float64(y+1) + 0.5, rx: float64(width)/2 + 6, ry: 1.4 + heat, tint: tint.Mix(nebWarm, 0.12+0.45*heat), gain: 0.1 + 0.2*heat, wisp: 0.8, flame: true})
	}
	s.halo = cloud{x: float64(mid) + 0.5, y: float64(s.star.y) + 0.5, rx: 8, ry: 3.2, tint: nebText, gain: 0.13}
	return s
}

// modelBlockRows is the height of one model block: heading, tier line and,
// with fleet defaults on, the ★ row.
func (p *picker) modelBlockRows() int {
	if p.defaults != nil {
		return 3
	}
	return 2
}

// modelSceneRows is the height the model cross needs in the nebula: ↑ and
// its stem, the side row, ↓ and its stem, the facts and the effort strip.
func (p *picker) modelSceneRows() int {
	bh := p.modelBlockRows()
	rows := bh + 3
	if p.slots[3] >= 0 {
		rows += bh + 2
	}
	if p.slots[2] >= 0 {
		rows += bh + 1
	}
	return rows
}

// lightKey is the nebula's key cap: the key in bold light text; its glow is
// a pill of light behind it (see hubScene).
func (p *picker) lightKey(key string, live bool) string {
	if !live {
		return p.paint(p.caps.Palette.Dim, " "+key+" ") // muted ink: the border colour draws frames only
	}
	return p.bold(p.paint(p.caps.Palette.Text, " "+key+" "))
}

// pageScene is one engine's page, the same for every engine: the head with
// usage and fleet default, the MODEL tree on the left and the EFFORT meter
// in its own glowing cloud on the right, joined by a filament from the
// chosen model.
type pageScene struct {
	head, label, tree, effort block
	clouds                    []cloud
	thread                    thread
	sel                       int // stage row of the chosen model
}

func (p *picker) pageScene(st nebStage) pageScene {
	e := p.current()
	accent := engineRGB(e.Name)
	lw := min(58, st.w/2-2)
	ex := max(lw+8, st.w*56/100)
	ew := min(46, st.w-ex-1)
	var s pageScene
	title := p.bold(p.paint(p.accent(e.Name), e.Label()))
	if e.Disabled != "" {
		title += "  " + p.paint(p.caps.Palette.Yellow, e.Disabled)
	}
	head := []string{joinSides(title, p.quotaBar(p.focus, min(34, lw-ansi.StringWidth(title)-2)), lw)}
	if len(e.Models) == 0 {
		s.head = block{x: 2, y: 0, lines: append(head, p.emptyState()...)}
		s.clouds = []cloud{{x: 2 + float64(lw)/2, y: 2, rx: float64(lw)/2 + 9, ry: 5, tint: nebBorder, gain: 0.12, wisp: 1}}
		return s
	}
	head = append(head, p.fit(p.paint(p.caps.Palette.Text, ansi.Strip(p.summary(p.focus))), lw), "")
	if p.defaults != nil && e.Disabled == "" {
		head[2] = p.gridDefault(lw, false)
	}
	rows := min(len(e.Models), max(1, st.body-5))
	p.scroll(rows)
	c := p.cursors[p.focus]
	top := max(0, min(2, (st.body-5-rows)/2))
	s.head = block{x: 2, y: top, lines: head}
	label := p.dim("MODEL")
	if len(e.Models) > rows {
		label = joinSides(label, p.dim(fmt.Sprintf("%d / %d", c.model+1, len(e.Models))), lw)
	}
	s.label = block{x: 2, y: top + 4, lines: []string{label}}
	s.tree = block{x: 2, y: top + 5, lines: p.modelTree(lw-2, rows)}
	s.sel = top + 5 + c.model - c.offset

	// EFFORT: header, two rows of bars, the strip. Heat follows the level.
	efforts := e.Models[c.model].Efforts
	heat := 0.0
	if len(efforts) > 0 {
		heat = float64(c.effort+1) / float64(len(efforts))
	}
	lit := c.effort + 1
	if p.charge < chargeFrames {
		lit = max(1, int(math.Ceil(float64(c.effort+1)*float64(p.charge+1)/float64(chargeFrames+1))))
	}
	color := func(i int, on bool) string {
		if !on {
			return p.caps.Palette.Border
		}
		return fg(accent.Mix(nebWarm, 0.6*float64(i+1)/float64(max(1, len(efforts)))))
	}
	head2 := p.dim("EFFORT")
	if len(efforts) > 0 {
		head2 = joinSides(head2, p.dim(fmt.Sprintf("%d / %d", c.effort+1, len(efforts))), ew)
	}
	barRows := 2
	if st.body >= 18 {
		barRows = 3
	}
	meter := append([]string{head2}, p.effortRows(ew, barRows, lit, func(s string) string { return s }, color)...)
	s.effort = block{x: ex, y: top + 4, lines: meter}

	// The chosen model's name ends here; the filament leaves from there and
	// enters the effort cloud at the foot of its bars.
	nameEnd := 2 + ansi.StringWidth(s.tree.lines[c.model-c.offset])
	barsY := top + 4 + barRows
	hot := float64(ex) + float64(ew)/2
	if len(efforts) > 0 {
		_, spans := p.effortWindow(ew, func(s string) string { return s })
		for _, sp := range spans {
			if sp.index == c.effort {
				hot = float64(ex) + float64(sp.x) + float64(sp.w)/2
			}
		}
	}
	s.thread = p.routeThread(nameEnd+2, s.sel, ex-1, barsY, accent)

	// The glow band lies under the chosen model and slides when it changes.
	from := top + 5 + max(0, min(rows-1, p.bandFrom-c.offset))
	bandY := float64(from) + (float64(s.sel)-float64(from))*ease(float64(p.band)/bandFrames)
	s.clouds = []cloud{
		{x: 2 + float64(lw)/2, y: float64(top) + float64(5+rows)/2, rx: float64(lw)/2 + 10, ry: float64(5+rows)/2 + 3, tint: accent.Mix(rgb{R: 255, G: 255, B: 255}, 0.08), gain: 0.22, wisp: 1},
		{x: 1 + float64(nameEnd)/2, y: bandY + 0.5, rx: float64(nameEnd)/2 + 4, ry: 0.95, tint: accent, gain: 0.34},
		{x: float64(ex) + float64(ew)/2, y: float64(barsY) - 0.5, rx: float64(ew)/2 + 8, ry: 3.6 + 1.8*heat, tint: accent.Mix(nebWarm, 0.12+0.45*heat), gain: 0.16 + 0.2*heat, wisp: 0.8, flame: true},
		{x: hot, y: float64(barsY) - 0.5, rx: 5 + 3*heat, ry: 1.6 + heat, tint: accent.Mix(nebWarm, 0.3+0.5*heat), gain: 0.12 + 0.22*heat, flame: true},
	}
	return s
}

// routeThread runs a filament from (x0, y0) to (x1, y1): across, down or up
// through a corner column just short of the target, and across again.
func (p *picker) routeThread(x0, y0, x1, y1 int, tint rgb) thread {
	th := thread{from: tint.Mix(nebText, 0.35), to: tint.Mix(nebWarm, 0.4), phase: 0.4}
	xm := max(x0+1, x1-3)
	if y0 == y1 || xm >= x1 {
		for x := x0; x < x1; x++ {
			th.cells = append(th.cells, threadCell{x, y0, "─"})
		}
		return th
	}
	for x := x0; x < xm; x++ {
		th.cells = append(th.cells, threadCell{x, y0, "─"})
	}
	step, in, out := 1, "╮", "╰"
	if y1 < y0 {
		step, in, out = -1, "╯", "╭"
	}
	th.cells = append(th.cells, threadCell{xm, y0, in})
	for y := y0 + step; y != y1; y += step {
		th.cells = append(th.cells, threadCell{xm, y, "│"})
	}
	th.cells = append(th.cells, threadCell{xm, y1, out})
	for x := xm + 1; x < x1; x++ {
		th.cells = append(th.cells, threadCell{x, y1, "─"})
	}
	return th
}

// panOffsets moves the two scenes for the camera at cam (0 compass, 1
// page) toward slot: ← pans left, so the world slides right and the page
// comes in from the left; ↓ pans down, and so on.
func panOffsets(slot int, cam float64, w, h int) (hub, page point) {
	dx, dy := 0, 0
	switch slot {
	case 0:
		dx = 1
	case 1:
		dx = -1
	case 2:
		dy = -1
	case 3:
		dy = 1
	}
	in := func(span int, f float64) int { return int(math.Round(f * float64(span))) }
	hub = point{dx * in(w, cam), dy * in(h, cam)}
	page = point{-dx * in(w, 1-cam), -dy * in(h, 1-cam)}
	return hub, page
}

func ease(t float64) float64 {
	t = clamp01(t)
	return t * t * (3 - 2*t)
}

// camera is how far the view has turned from the compass (0) to the open
// engine's page (1).
func (p *picker) camera() float64 {
	t := ease(float64(p.pan) / panFrames)
	if p.panIn {
		return t
	}
	return 1 - t
}

// panSpeed is the camera's speed, 0 at rest and 1.5 at its fastest.
func (p *picker) panSpeed() float64 {
	if p.pan >= panFrames {
		return 0
	}
	u := float64(p.pan) / panFrames
	return 6 * u * (1 - u)
}
