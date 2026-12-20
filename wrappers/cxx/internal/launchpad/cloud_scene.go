package launchpad

import (
	"math"
	"strings"

	"github.com/charmbracelet/x/ansi"
)

// The model clouds in the nebula (docs/terminal-design.md §8). One engine's
// models stand as soft clouds around a centre, each showing only its name; the
// centre says what enter starts. An arrow lets the cloud on that side grow:
// its words give way to the model's settings. The opposite arrow shrinks it
// again.
//
// The stage is cut into zones of equal height: ↑ above, ← the centre → in the
// band, ↓ below. A cloud's closed name sits in the middle of its zone and its
// open block fills the zone, so no two things ever share a cell: only the
// side names share a row with the centre, and the gate (cloudTier) measures
// that for the whole catalog before the nebula takes the cross at all.

const (
	// cloudGap is the space kept between a closed name and its neighbour.
	cloudGap = 2
	// minOpenWidth is the narrowest open cloud: its name, the key and a
	// windowed effort strip still fit.
	minOpenWidth = 30
	// cloudZoneRows is the least height of a zone: an open cloud's name,
	// tier line, two rows of bars and the effort strip.
	cloudZoneRows = 5
	// cloudStarWidth is what a bare ★ behind a closed name takes: a space and
	// the mark. The cells are reserved whether the star shows or not, so a name
	// never moves when the fleet default's mark comes and goes.
	cloudStarWidth = 2
)

// cloudText is words on one layer, faded by alpha: a closed name while its
// cloud is small, the open cloud's words once it has grown, the centre while
// no cloud is open.
type cloudText struct {
	alpha float64
	block block
}

// cloudScene is everything the clouds draw, in stage coordinates.
type cloudScene struct {
	texts  []cloudText
	clouds []cloud
	pills  []pill
	// bolt is the Mythos storm's lightning while it strikes, drawn in boltInk
	// into empty sky only (mythos.go).
	bolt    []threadCell
	boltInk rgb
}

// cloudGeo is where the clouds' parts stand on the stage.
type cloudGeo struct {
	zone, bars, rows int    // a zone's height, bar rows, rows of an open cloud
	nameY, blockY    [4]int // per slot: the closed name's row, the open block's top
	centreY          int    // the centre block's top row
	factsY           int    // the engine's facts row
	x0, w, pad       int    // the clouds' stage: left edge, width, margin of the side clouds
	tier             nameTier
}

// cloudWidth is the width the clouds spread over: a wide terminal does not
// pull ← and → to its far edges.
func cloudWidth(w int) int { return min(w, 104) }

// cloudPad is the margin the side clouds keep from the edge of their stage.
func cloudPad(w int) int { return 2 + max(0, w-74)/12 }

// cloudZones is how many zones the cross needs: the band, plus one for ↑ and
// one for ↓ when the catalog fills them. The slots fill by rank, so the count
// depends on the catalog alone, never on which model sits where.
func (p *picker) cloudZones() int {
	zones := 1
	if p.slots[3] >= 0 {
		zones++
	}
	if p.slots[2] >= 0 {
		zones++
	}
	return zones
}

// cloudRows lists the menu rows that may take a cloud.
func (p *picker) cloudRows() []int {
	var rows []int
	for i, m := range p.current().Models {
		if crossEligible(m) && i < len(p.titles) {
			rows = append(rows, i)
		}
	}
	return rows
}

// widestName is the widest closed name any model of the catalog can have.
func (p *picker) widestName(tier nameTier) int {
	w := 0
	for _, i := range p.cloudRows() {
		w = max(w, p.titles[i].width(tier))
	}
	return w
}

// centreThird is the centre's row that shares a line with the side names:
// the effort the start launches with, and the key that starts it.
func (p *picker) centreThird(effort string) string {
	start := p.bold(p.paint(p.caps.Palette.Text, p.enterKey())) + p.dim(" start")
	if effort == "" {
		return start
	}
	return p.paint(p.accent(p.current().Name), effort) + p.dim(" "+p.glyphs().dot+" ") + start
}

// centreThirdMax is the widest that row can be for any model and effort.
func (p *picker) centreThirdMax() int {
	w := ansi.StringWidth(p.centreThird(""))
	models := p.current().Models
	for _, i := range p.cloudRows() {
		for _, effort := range models[i].Efforts {
			w = max(w, ansi.StringWidth(p.centreThird(effort)))
		}
	}
	return w
}

// cloudTier chooses how the names are set: the widest style whose closed
// names leave the centre's row alone and still leave a side's open cloud its
// room beside the other side's name. It looks at the whole catalog and the
// terminal's width, never at the current slots, so the type does not change
// while the operator browses. ok is false when not even the plain id fits.
func (p *picker) cloudTier(stage int) (tier nameTier, ok bool) {
	w := cloudWidth(stage)
	pad := cloudPad(w)
	third := p.centreThirdMax()
	for _, tier := range []nameTier{nameSpaced, namePlain, nameRaw} {
		name := p.widestName(tier) + cloudStarWidth
		if pad+name+cloudGap > (w-third)/2 {
			continue
		}
		if p.slots[0] >= 0 && w-2*pad-cloudGap-name < minOpenWidth {
			continue
		}
		return tier, true
	}
	return nameRaw, false
}

// modelSceneFits reports whether the terminal has room for the clouds: the
// zones one above the other and a name style that fits the width.
func (p *picker) modelSceneFits() bool {
	st := p.stageGeometry()
	if st.body < p.cloudZones()*cloudZoneRows+1 {
		return false
	}
	_, ok := p.cloudTier(st.w)
	return ok
}

// cloudGeometry places the zones. The facts take the last body row; the zones
// share the rest and the slack goes above and below.
func (p *picker) cloudGeometry(st nebStage) cloudGeo {
	g := cloudGeo{w: cloudWidth(st.w)}
	g.x0, g.pad = (st.w-g.w)/2, cloudPad(g.w)
	g.tier, _ = p.cloudTier(st.w)
	g.zone = max(cloudZoneRows, (st.body-1)/3)
	g.bars = 2
	if g.zone >= 6 {
		g.bars = 3
	}
	g.rows = 3 + g.bars
	g.factsY = st.body - 1
	y := max(0, (st.body-1-p.cloudZones()*g.zone)/2)
	zoneTop := map[int]int{}
	if p.slots[3] >= 0 {
		zoneTop[3] = y
		y += g.zone
	}
	band := y
	zoneTop[0], zoneTop[1] = band, band
	y += g.zone
	if p.slots[2] >= 0 {
		zoneTop[2] = y
	}
	for slot, top := range zoneTop {
		g.nameY[slot] = top + g.zone/2
		g.blockY[slot] = top + (g.zone-g.rows)/2
	}
	g.centreY = band + g.zone/2 - 2
	return g
}

// cloudRoom is the width an open cloud may take: the whole stage inside the
// margins, less the other side's closed name for a side cloud.
func (p *picker) cloudRoom(slot int, g cloudGeo) int {
	room := g.w - 2*g.pad
	if slot < 2 {
		room -= cloudGap + p.widestName(g.tier) + cloudStarWidth
	}
	return room
}

// breathe is a cloud's slow swell, so a still screen is not dead.
func breathe(td float64, i int) float64 {
	return 1 + 0.07*math.Sin(2*math.Pi*td/7+float64(i)*1.7)
}

// cloudScene composes the clouds for the current frame: every cloud at its
// own size between closed and open, the words of whichever is more than half
// way, the centre while none is.
func (p *picker) cloudScene(st nebStage, t, td float64) cloudScene {
	var s cloudScene
	e := p.current()
	g := p.cloudGeometry(st)
	tint := engineRGB(e.Name)
	white := rgb{R: 255, G: 255, B: 255}
	mid := g.x0 + g.w/2
	starRow := p.defaultRow(p.focus)
	flash, strike := p.lightning(t)
	var grown float64 // how far the most open cloud has grown
	for slot, row := range p.slots {
		if row < 0 {
			continue
		}
		gr := float64(p.grow[slot]) / growFrames
		grown = max(grown, gr)
		title := p.titles[row]
		nw := title.width(g.tier)
		storm := p.mythosRow(row)
		// The cloud's name, with a bare ★ when this model is the fleet
		// default and nothing else says so (the centre says it for the start
		// model, an open cloud for itself).
		name := p.modelCloudName(row, g.tier, tint, false, flash)
		starred := starRow == row && slot != p.open && !(p.open < 0 && row == p.homeRow)
		if starred {
			name += " " + p.paint(p.accent(e.Name), p.glyphs().star)
			// The grid's own navigation row has no star to explain while the
			// camera pans there.
			p.legend = p.legend || p.stage == stageModels
		}
		// The name stands where its width puts it; the star's cells hang
		// behind it and stay reserved when it is not drawn.
		x := mid - nw/2
		switch slot {
		case 0:
			x = g.x0 + g.pad
		case 1:
			x = g.x0 + g.w - g.pad - nw - cloudStarWidth
		}
		small := cloud{x: float64(x) + float64(nw)/2, y: float64(g.nameY[slot]) + 0.5, rx: float64(nw)/2 + 9, ry: 2.4, tint: tint.Mix(white, 0.08), gain: 0.16, wisp: 1}
		light := small
		k := 0.0 // how far the cloud is on its way to open, eased
		if gr > 0 {
			open := p.openCloud(row, g, p.cloudRoom(slot, g), tint, flash)
			ox := mid - open.w/2
			switch slot {
			case 0:
				ox = g.x0 + g.pad
			case 1:
				ox = g.x0 + g.w - g.pad - open.w
			}
			big := cloud{x: float64(ox) + float64(open.w)/2, y: float64(g.blockY[slot]) + float64(g.rows)/2, rx: float64(open.w)/2 + 10, ry: float64(g.rows)/2 + 3, tint: small.tint, gain: 0.34, wisp: 1}
			k = ease(gr)
			light = cloud{
				x: lerp(small.x, big.x, k), y: lerp(small.y, big.y, k),
				rx: lerp(small.rx, big.rx, k), ry: lerp(small.ry, big.ry, k),
				tint: small.tint, gain: lerp(small.gain, big.gain, k), wisp: 1,
			}
			if a := clamp01(2*gr - 1); a > 0 {
				s.texts = append(s.texts, cloudText{alpha: a, block: block{x: ox, y: g.blockY[slot], lines: open.lines}})
				s.pills = append(s.pills, pill{x: ox + open.w - 3, y: g.blockY[slot], w: 3, tint: nebText, gain: 0.3 * a, owner: slot})
			}
			if open.heat > 0 {
				// The effort glows under the bars, warmer the higher the
				// effort; a change charges it up. It grows with the cloud.
				heat := open.heat
				if row == p.cursors[p.focus].model && p.charge < chargeFrames {
					heat *= float64(p.charge+1) / float64(chargeFrames+1)
				}
				barsY := g.blockY[slot] + 2 + g.bars
				ember := tint // the storm's effort glows like embers
				if storm {
					ember = stormBlood
				}
				glow := cloud{x: float64(ox) + open.hotX + 0.5, y: float64(barsY) - 0.5, rx: open.spanW/2 + 6, ry: 1.4 + 1.4*heat, tint: ember.Mix(nebWarm, 0.12+0.45*heat), gain: (0.1 + 0.2*heat) * k * p.flicker(t), wisp: 0.8, flame: true}
				s.clouds = append(s.clouds, glow)
			}
		}
		if storm {
			s.clouds = append(s.clouds, stormClouds(light, k, stormSwell(td, slot), flash)...)
			if gr < 0.5 && flash >= 0.5 {
				// The bolt hangs from a closed storm's name through the rest
				// of its zone, only while a pulse is lit.
				zoneEnd := g.nameY[slot] - g.zone/2 + g.zone
				s.bolt = append(s.bolt, stormBolt(x+nw/2, g.nameY[slot]+1, zoneEnd-g.nameY[slot]-1, strike^uint32(slot*7919))...)
				s.boltInk = stormFlash.Mix(rgb{R: 255, G: 255, B: 255}, 0.5*flash)
			}
		} else {
			light.gain *= breathe(td, slot)
			s.clouds = append(s.clouds, light)
		}
		if a := clamp01(1 - 2*gr); a > 0 {
			s.texts = append(s.texts, cloudText{alpha: a, block: block{x: x, y: g.nameY[slot], lines: []string{name}}})
		}
	}
	// The centre: what enter starts, while no cloud is open.
	if a := clamp01(1 - 2*grown); a > 0 {
		lines := p.centreRows(p.homeRow)
		for i, line := range lines {
			x := mid - ansi.StringWidth(line)/2
			s.texts = append(s.texts, cloudText{alpha: a, block: block{x: x, y: g.centreY + i, lines: []string{line}}})
		}
		s.clouds = append(s.clouds, cloud{x: float64(mid) + 0.5, y: float64(g.centreY) + 2, rx: 11, ry: 3.4, tint: nebText, gain: 0.13 * a * (1 + 0.3*math.Sin(2*math.Pi*td/5)), wisp: 1})
	}
	facts := p.cloudFacts(g.w)
	s.texts = append(s.texts, cloudText{alpha: 1, block: block{x: max(0, mid-ansi.StringWidth(facts)/2), y: g.factsY, lines: []string{facts}}})
	return s
}

// centreRows is the centre block: the mark you stand on, the exact model
// enter starts, its effort with the key, and the fleet-default note when it
// is the default pair.
func (p *picker) centreRows(row int) []string {
	m := p.current().Models[row]
	white := rgb{R: 255, G: 255, B: 255}
	rows := []string{
		p.bold(p.paint(fg(nebText.Mix(white, 0.4)), p.glyphs().node)),
		p.bold(p.paint(p.caps.Palette.Text, modelName(m.ID))),
		p.centreThird(p.crossEffort(row)),
	}
	if star := p.crossStar(row); star != "" {
		rows = append(rows, star)
	}
	return rows
}

// openedCloud is an open cloud's words and where its effort glows.
type openedCloud struct {
	lines       []string
	w           int     // the block's width
	hotX, spanW float64 // the selected bar's column and the strip's span, from the block's left edge
	heat        float64 // how high the effort stands, 0 without a setting
}

// openCloud is the settings of the model in row: its name, the exact id and
// the key that starts it; its tier, effort and the fleet-default note; and
// the effort as bars over a strip. Everything is the model's own, so a cloud
// that is closing keeps showing what it showed. A Mythos cloud writes its name
// in the storm's ink, which flash bleaches, and its bars run from blood red.
func (p *picker) openCloud(row int, g cloudGeo, room int, tint rgb, flash float64) openedCloud {
	e := p.current()
	m := e.Models[row]
	title := p.titles[row]
	label := ansi.StringWidth(crossEffortLabel)
	left := p.modelCloudName(row, g.tier, tint, true, flash)
	if p.mythosRow(row) {
		tint = stormBlood
	}
	if !title.raw && g.tier != nameRaw {
		left += "  " + p.dim(modelName(m.ID))
	}
	key := p.lightKey(p.enterKey(), true)
	tier := p.dim(p.tierLine(row))
	if star := p.crossStar(row); star != "" {
		tier += "   " + star
	}
	index, has := p.effortIndex(row)
	same := func(s string) string { return s }
	natural := max(ansi.StringWidth(left)+cloudGap+ansi.StringWidth(key), ansi.StringWidth(tier))
	if has {
		full, _ := p.effortWindowAt(row, index, 1<<10, same)
		natural = max(natural, label+ansi.StringWidth(full))
	} else {
		natural = max(natural, label+2+ansi.StringWidth("no effort setting"))
	}
	w := min(natural, room)
	out := openedCloud{w: w}
	out.lines = append(out.lines, joinSides(p.fit(left, w-cloudGap-ansi.StringWidth(key)), key, w), p.fit(tier, w))
	if !has {
		for i := 0; i < g.bars; i++ {
			out.lines = append(out.lines, "")
		}
		out.lines = append(out.lines, p.dim(crossEffortLabel)+"  "+p.dim("no effort setting"))
		return out
	}
	line, spans := p.effortWindowAt(row, index, w-label, same)
	lit := index + 1
	if row == p.cursors[p.focus].model && p.charge < chargeFrames {
		lit = max(1, int(math.Ceil(float64(index+1)*float64(p.charge+1)/float64(chargeFrames+1))))
	}
	n := len(m.Efforts)
	color := func(i int, on bool) string {
		if !on {
			return p.caps.Palette.Border
		}
		return fg(tint.Mix(nebWarm, 0.6*float64(i+1)/float64(max(1, n))))
	}
	for _, bar := range p.effortBars(spans, n, g.bars, lit, color) {
		out.lines = append(out.lines, strings.Repeat(" ", label)+bar)
	}
	out.lines = append(out.lines, p.dim(crossEffortLabel)+line)
	out.heat = float64(index+1) / float64(n)
	out.hotX = float64(label)
	if len(spans) > 0 {
		first, last := spans[0], spans[len(spans)-1]
		out.spanW = float64(last.x + last.w - first.x)
		for _, sp := range spans {
			if sp.index == index {
				out.hotX = float64(label+sp.x) + float64(sp.w)/2
			}
		}
	}
	return out
}
