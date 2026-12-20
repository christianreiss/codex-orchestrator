package launchpad

import (
	"image/color"
	"math"
	"strings"

	"github.com/charmbracelet/colorprofile"
	uv "github.com/charmbracelet/ultraviolet"
	"github.com/charmbracelet/x/ansi"

	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/config"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/terminalui"
)

// The nebula is the launchpad's truecolor skin: no boxes, every engine a
// soft cloud of light in its own colour, joined to a centre star by thin
// filaments, under a sparse sky. Text is placed first; every cell it leaves
// without a background then takes its colour from the field, so the clouds
// lie behind the words and never stamp rectangles around them.

// nebula reports whether the truecolor skin runs: Bubble Tea emits 24-bit
// colour, colour and Unicode are on, and the rich layout fits. Everything
// else keeps the cards or the compact layout.
func (p *picker) nebula() bool {
	if !p.nebulaCapable() || p.width-2 < 74 || p.height < 23 {
		return false
	}
	// The model cross keeps its cards where the sky has no room for its clouds.
	return !p.nebulaCross() || p.modelSceneFits()
}

// nebulaCross reports whether the nebula's centre is the model cross (one
// engine whose catalog the cross applies to) rather than the engine compass.
func (p *picker) nebulaCross() bool {
	return len(p.engines) == 1 && p.crossReady
}

// nebulaCapable is nebula without the room: the terminal can carry the skin
// at some size.
func (p *picker) nebulaCapable() bool {
	return p.profile == colorprofile.TrueColor && p.caps.Palette.Reset != "" && !p.caps.NoColor && p.richCards()
}

type rgb = terminalui.RGB

func hexRGB(h string) rgb { return terminalui.HexRGB(h) }

func clamp01(t float64) float64 { return terminalui.Clamp01(t) }

// rgbOf reads a cell colour back.
func rgbOf(c color.Color) rgb {
	r, g, b, _ := c.RGBA()
	return rgb{R: float64(r >> 8), G: float64(g >> 8), B: float64(b >> 8)}
}

// fg is c as a foreground escape for the shared text builders.
func fg(c rgb) string { return c.FG() }

var (
	nebCanvas = hexRGB(terminalui.HexCanvas)
	nebText   = hexRGB(terminalui.HexText)
	nebBorder = hexRGB(terminalui.HexBorder)
	nebWarm   = rgb{R: 255, G: 236, B: 210} // the white-hot end of the effort glow
	nebStar   = rgb{R: 200, G: 212, B: 240}
)

func engineRGB(engine string) rgb {
	switch engine {
	case config.EngineClaude:
		return hexRGB(terminalui.HexClaude)
	case config.EngineGrok:
		return hexRGB(terminalui.HexGrok)
	case config.EngineKimi:
		return hexRGB(terminalui.HexKimi)
	}
	return hexRGB(terminalui.HexCodex)
}

// hash2 is a deterministic hash of a cell; the same sky and the same mist
// come back every frame and every run.
func hash2(x, y int) uint32 {
	h := uint32(int32(x))*0x27d4eb2d ^ uint32(int32(y))*0x165667b1
	h ^= h >> 15
	h *= 0x2c1b3c6d
	h ^= h >> 12
	h *= 0x297a2d39
	h ^= h >> 15
	return h
}

func unit(h uint32) float64 { return float64(h&0xffffff) / float64(0xffffff) }

// vnoise is smooth value noise in [0, 1].
func vnoise(x, y float64) float64 {
	fx, fy := math.Floor(x), math.Floor(y)
	ix, iy := int(fx), int(fy)
	tx, ty := x-fx, y-fy
	tx, ty = tx*tx*(3-2*tx), ty*ty*(3-2*ty)
	a, b := unit(hash2(ix, iy)), unit(hash2(ix+1, iy))
	c, d := unit(hash2(ix, iy+1)), unit(hash2(ix+1, iy+1))
	return a + (b-a)*tx + (c-a)*ty + (a-b-c+d)*tx*ty
}

// fbm layers three octaves of noise into the mist's texture.
func fbm(x, y float64) float64 {
	return 0.55*vnoise(x, y) + 0.3*vnoise(x*2.1+13.7, y*2.1-7.1) + 0.15*vnoise(x*4.3-21.3, y*4.3+3.9)
}

// cloud is one soft light in the field. Cells are about twice as tall as
// they are wide, so rx is about twice ry for a round cloud.
type cloud struct {
	x, y, rx, ry float64
	tint         rgb
	gain         float64 // peak opacity over the canvas
	wisp         float64 // how much the mist frays the edge: 0 smooth, 1 ragged
	flame        bool    // flickers like a flame (the effort glow)
	hard         bool    // dense to its edge, which the mist tears (the Mythos storm)
}

// reach is how far, in radii, a cloud can show once frayed.
const reach = 1.5

// at is the cloud's opacity at (x, y), given the mist's noise value n.
func (c cloud) at(x, y, n float64) float64 {
	dx, dy := (x-c.x)/c.rx, (y-c.y)/c.ry
	d := math.Sqrt(dx*dx+dy*dy) - (n-0.5)*c.wisp
	if d >= 1 {
		return 0
	}
	f := 1 - math.Max(0, d)
	if c.hard {
		f = math.Min(1, 2*f)
	}
	f = f * f * (3 - 2*f)
	texture := 1 - c.wisp*0.4 + c.wisp*0.8*n
	return c.gain * f * texture
}

// field is the background light: canvas, mist and clouds.
type field struct {
	clouds []cloud
	drift  float64 // mist offset; moves slowly while animated
}

// at is the light at the centre of cell (x, y).
func (f *field) at(x, y int) (rgb, float64) { return f.atF(float64(x)+0.5, float64(y)+0.5) }

// atF is the light at any point; the sky samples each cell's upper and lower
// half separately to paint the mist at twice the vertical resolution.
func (f *field) atF(fx, fy float64) (rgb, float64) {
	c, total := nebCanvas, 0.0
	n := -1.0
	for _, cl := range f.clouds {
		if cl.gain <= 0 {
			continue
		}
		dx, dy := (fx-cl.x)/cl.rx, (fy-cl.y)/cl.ry
		if dx*dx+dy*dy > reach*reach {
			continue
		}
		if n < 0 {
			n = fbm(fx*0.07+f.drift*0.9, fy*0.14-f.drift*0.55)
		}
		if a := cl.at(fx, fy, n); a > 0 {
			c = c.Mix(cl.tint, a)
			total += a
		}
	}
	return c, total
}

// canvas composes one frame. text marks the cells words occupy: stars and
// filaments never draw over them. clip bounds where scene text may go.
// dim says how far each cell's ink fades into the light behind it: layers
// cross-fade while the camera moves, so the two scenes never read as one.
// solid marks the cells of words and the single spaces between them; the
// longer gaps of a line stay sky-coloured, so a line of text never shows as
// a flat band across the mist.
type canvas struct {
	buf        *uv.Buffer
	text       []bool
	solid      []bool
	dim        []float64
	layerDim   float64
	w, h       int
	clipTop    int
	clipBottom int
}

func newCanvas(w, h int) *canvas {
	return &canvas{buf: uv.NewBuffer(w, h), text: make([]bool, w*h), solid: make([]bool, w*h), dim: make([]float64, w*h), w: w, h: h, clipBottom: h}
}

// layer sets how visible what is drawn next is, and reports whether it is
// worth drawing at all.
func (c *canvas) layer(alpha float64) bool {
	alpha = clamp01(alpha)
	c.layerDim = 1 - alpha
	return alpha > 0.06
}

// put places styled text with its top-left cell at (x, y). Lines are drawn
// cell by cell through textScreen, so a block sliding off the screen is cut
// cleanly at the edge.
func (c *canvas) put(x, y int, s string) {
	for row, line := range strings.Split(s, "\n") {
		if w := ansi.StringWidth(line); w > 0 {
			uv.NewStyledString(line).Draw(textScreen{c}, uv.Rect(x, y+row, w, 1))
			c.markSolid(x, y+row, w)
		}
	}
}

// markSolid finds the words of the line just drawn at (x, y), w cells wide.
func (c *canvas) markSolid(x, y, w int) {
	if y < 0 || y >= c.h {
		return
	}
	blank := func(i int) bool {
		if i < max(0, x) || i >= min(c.w, x+w) {
			return true
		}
		cell := c.buf.CellAt(i, y)
		return cell == nil || cell.Content == " " || cell.Content == ""
	}
	for i := max(0, x); i < min(c.w, x+w); i++ {
		if c.text[y*c.w+i] {
			c.solid[y*c.w+i] = !blank(i) || (!blank(i-1) && !blank(i+1))
		}
	}
}

// textScreen lets ultraviolet draw styled text into the canvas: cells
// outside the screen or the clip are dropped, and every cell drawn is marked
// as words.
type textScreen struct{ c *canvas }

func (s textScreen) Bounds() uv.Rectangle        { return uv.Rect(0, 0, s.c.w, s.c.h) }
func (s textScreen) CellAt(x, y int) *uv.Cell    { return s.c.buf.CellAt(x, y) }
func (s textScreen) WidthMethod() uv.WidthMethod { return ansi.GraphemeWidth }
func (s textScreen) SetCell(x, y int, cell *uv.Cell) {
	c := s.c
	if x < 0 || x >= c.w || y < 0 || y >= c.h || y < c.clipTop || y >= c.clipBottom {
		return
	}
	if cell == nil {
		blank := uv.EmptyCell
		c.buf.SetCell(x, y, &blank)
		return
	}
	if x+max(1, cell.Width) > c.w {
		return
	}
	c.buf.SetCell(x, y, cell)
	for k := 0; k < max(1, cell.Width); k++ {
		c.text[y*c.w+x+k] = true
		c.dim[y*c.w+x+k] = c.layerDim
	}
}

func (c *canvas) block(b block, dx, dy int) {
	for i, line := range b.lines {
		c.put(b.x+dx, b.y+i+dy, line)
	}
}

// glyph places one decorative cell unless words are there.
func (c *canvas) glyph(x, y int, s string, col rgb, bold bool) {
	if x < 0 || y < 0 || x >= c.w || y >= c.h || c.text[y*c.w+x] {
		return
	}
	style := uv.Style{Fg: col.RGBA()}
	if bold {
		style.Attrs = uv.AttrBold
	}
	c.buf.SetCell(x, y, &uv.Cell{Content: s, Width: 1, Style: style})
	c.dim[y*c.w+x] = c.layerDim
}

// nearText reports words within d cells of (x, y) on its row.
func (c *canvas) nearText(x, y, d int) bool {
	for i := max(0, x-d); i <= min(c.w-1, x+d); i++ {
		if c.text[y*c.w+i] {
			return true
		}
	}
	return false
}

func (c *canvas) mark(x, y int) {
	if x >= 0 && y >= 0 && x < c.w && y < c.h {
		c.text[y*c.w+x] = true
	}
}

// nebulaFrame is a composed frame before the sky: the words on the canvas, the
// light field behind them and the key-cap pills. Tests read the words from it.
type nebulaFrame struct {
	cv     *canvas
	f      *field
	pills  []pill
	t      float64
	hubOff point
}

// renderNebula composes the frame, then paints the field and the sky behind
// everything.
func (p *picker) renderNebula() string {
	fr := p.composeNebula()
	p.paintSky(fr.cv, fr.f, fr.pills, fr.t, fr.hubOff)
	return fr.cv.buf.Render()
}

// composeNebula places the scenes the camera sees, filaments and the HUD
// (title and footer) on a canvas, and gathers the clouds' light.
func (p *picker) composeNebula() nebulaFrame {
	p.legend = false // the clouds say whether a bare ★ needs its legend
	st := p.stageGeometry()
	cv := newCanvas(p.width, p.height)
	t := p.ambient()
	// The mist moves in half-second steps: slow, and cheap to redraw.
	td := math.Floor(t*2) / 2
	f := &field{drift: td * 0.045}
	var pills []pill
	var threads []thread

	cam := p.camera()
	slot := p.panSlot
	hubOff, pageOff := panOffsets(slot, cam, p.width, p.height)
	travelling := cam > 0 && cam < 1
	cv.clipTop, cv.clipBottom = st.y0, st.foot
	shift := func(b block, o point) block {
		b.x += st.x0 + o.x
		b.y += st.y0 + o.y
		return b
	}
	moveCloud := func(c cloud, o point) cloud {
		c.x += float64(st.x0 + o.x)
		c.y += float64(st.y0 + o.y)
		return c
	}

	var hub hubScene
	var page pageScene
	// The scenes cross-fade: the compass is gone by mid-pan, the page's words
	// come up over the second half. Only the travelling engine stays solid.
	hubAlpha := 1 - ease(clamp01(cam*2))
	pageAlpha := ease(clamp01((cam - 0.4) / 0.6))
	cross := p.nebulaCross()
	// On the compass the opened engine travels to the head of its page; the
	// model cross cross-fades into the grid instead.
	carry := travelling && !cross
	showHub := cam < 1 && (len(p.engines) > 1 || cross)
	if showHub && cross {
		// The model clouds: no filaments, no star; the words fade with the
		// camera like the compass's.
		scene := p.cloudScene(st, t, td)
		for _, tx := range scene.texts {
			if cv.layer(tx.alpha * hubAlpha) {
				cv.block(shift(tx.block, hubOff), 0, 0)
			}
		}
		for _, c := range scene.clouds {
			c = moveCloud(c, hubOff)
			c.gain *= 1 - 0.75*cam
			f.clouds = append(f.clouds, c)
		}
		for _, pl := range scene.pills {
			pl.x += st.x0 + hubOff.x
			pl.y += st.y0 + hubOff.y
			pl.gain *= hubAlpha
			pills = append(pills, pl)
		}
		// The storm's bolt keeps to empty sky, a cell clear of every word.
		if len(scene.bolt) > 0 && cv.layer(hubAlpha) {
			for _, c := range scene.bolt {
				x, y := c.x+st.x0+hubOff.x, c.y+st.y0+hubOff.y
				if y >= cv.clipTop && y < cv.clipBottom && !cv.nearText(x, y, 1) {
					cv.glyph(x, y, c.glyph, scene.boltInk, true)
				}
			}
		}
	} else if showHub {
		hub = p.hubScene(st)
		fade := 1 - 0.75*cam
		for i := range hub.blocks {
			if carry && i == slot {
				continue
			}
			if cv.layer(hubAlpha) {
				cv.block(shift(hub.blocks[i], hubOff), 0, 0)
				cv.block(shift(hub.trees[i], hubOff), 0, 0)
			}
			c := moveCloud(hub.clouds[i], hubOff)
			c.gain *= fade * breathe(td, i)
			f.clouds = append(f.clouds, c)
			th := hub.thread[i]
			th.cells = offsetCells(th.cells, st.x0+hubOff.x, st.y0+hubOff.y)
			th.alpha = hubAlpha
			threads = append(threads, th)
		}
		for _, pl := range hub.pills {
			if carry && pl.owner == slot {
				continue
			}
			pl.x += st.x0 + hubOff.x
			pl.y += st.y0 + hubOff.y
			pl.gain *= hubAlpha
			pills = append(pills, pl)
		}
		halo := moveCloud(hub.halo, hubOff)
		halo.gain *= fade * (1 + 0.3*math.Sin(2*math.Pi*td/5))
		f.clouds = append(f.clouds, halo)
		sx, sy := st.x0+hub.star.x+hubOff.x, st.y0+hub.star.y+hubOff.y
		if sy >= cv.clipTop && sy < cv.clipBottom && cv.layer(hubAlpha) {
			cv.glyph(sx, sy, "●", nebText.Mix(rgb{R: 255, G: 255, B: 255}, 0.4), true)
			cv.mark(sx, sy)
		}
	}
	if cam > 0 {
		page = p.pageScene(st)
		if cv.layer(pageAlpha) {
			for _, b := range []block{page.label, page.tree, page.effort} {
				cv.block(shift(b, pageOff), 0, 0)
			}
			if !carry {
				cv.block(shift(page.head, pageOff), 0, 0)
			}
		}
		for i, c := range page.clouds {
			if carry && i == 0 {
				continue // the engine's own cloud travels with its block
			}
			c = moveCloud(c, pageOff)
			c.gain *= math.Min(1, cam*1.4)
			if c.flame {
				c.gain *= p.flicker(t)
			}
			f.clouds = append(f.clouds, c)
		}
		th := page.thread
		th.cells = offsetCells(th.cells, st.x0+pageOff.x, st.y0+pageOff.y)
		th.alpha = pageAlpha
		threads = append(threads, th)
	}
	cv.layer(1)
	if carry && showHub {
		// The chosen engine is one object on its way from the compass to the
		// head of its page; its cloud stretches along the way it travels.
		from, to := hub.blocks[slot], page.head
		x := lerpInt(from.x, to.x, cam)
		y := lerpInt(from.y, to.y, cam)
		lines := from.lines
		if cam >= 0.5 {
			lines = to.lines
		} else {
			pills = append(pills, pill{x: st.x0 + x, y: st.y0 + y, w: 3, tint: engineRGB(p.engines[slot].Name), gain: 0.5})
		}
		cv.block(block{x: st.x0 + x, y: st.y0 + y, lines: lines}, 0, 0)
		a, b := hub.clouds[slot], page.clouds[0]
		c := cloud{x: lerp(a.x, b.x, cam), y: lerp(a.y, b.y, cam), rx: lerp(a.rx, b.rx, cam), ry: lerp(a.ry, b.ry, cam), tint: a.tint.Mix(b.tint, cam), gain: lerp(a.gain, b.gain, cam), wisp: 1}
		if slot < 2 {
			c.rx *= 1 + 0.7*p.panSpeed()
		} else {
			c.ry *= 1 + 0.7*p.panSpeed()
		}
		f.clouds = append(f.clouds, moveCloud(c, point{}))
	}

	// HUD: the title and the footer stay put while the camera moves.
	cv.clipTop, cv.clipBottom = 0, p.height
	cv.put(st.x0+max(0, (st.w-ansi.StringWidth("cxx  /  L A U N C H P A D"))/2), st.title, p.nebulaTitle(t))
	for i, line := range p.footerLines(st.w) {
		cv.put(st.x0+max(0, (st.w-ansi.StringWidth(line))/2), st.foot+i, line)
	}
	for _, th := range threads {
		if cv.layer(th.alpha) {
			p.drawThread(cv, th, t)
		}
	}
	cv.layer(1)
	return nebulaFrame{cv: cv, f: f, pills: pills, t: t, hubOff: hubOff}
}

func offsetCells(cells []threadCell, dx, dy int) []threadCell {
	out := make([]threadCell, len(cells))
	for i, c := range cells {
		out[i] = threadCell{c.x + dx, c.y + dy, c.glyph}
	}
	return out
}

func lerp(a, b, t float64) float64 { return a + (b-a)*t }
func lerpInt(a, b int, t float64) int {
	return int(math.Round(lerp(float64(a), float64(b), t)))
}

// nebulaTitle spreads the present engines' colours across the title.
func (p *picker) nebulaTitle(t float64) string {
	var accents []rgb
	for _, e := range p.engines {
		accents = append(accents, engineRGB(e.Name))
	}
	word := "L A U N C H P A D"
	letters := len(strings.ReplaceAll(word, " ", ""))
	var b strings.Builder
	b.WriteString(p.bold(p.paint(p.caps.Palette.Text, "cxx")) + p.dim("  /  "))
	li := 0
	for _, r := range word {
		if r == ' ' {
			b.WriteByte(' ')
			continue
		}
		col := gradient(accents, float64(li)/float64(letters-1)).Mix(nebText, 0.25)
		if p.animate {
			// Now and then a glint runs along the title.
			glint := math.Mod(t, 9)/1.6*float64(letters+4) - 2
			d := float64(li) - glint
			col = col.Mix(rgb{R: 255, G: 255, B: 255}, 0.75*math.Exp(-d*d/1.5))
		}
		b.WriteString(p.paint(fg(col), string(r)))
		li++
	}
	return b.String()
}

func gradient(stops []rgb, t float64) rgb { return terminalui.Gradient(stops, t) }

// drawThread lights a filament: dim, shading from its source colour to its
// target's, with a pulse of light running outward now and then.
func (p *picker) drawThread(cv *canvas, th thread, t float64) {
	n := len(th.cells)
	pos := -10.0
	if p.animate {
		pos = math.Mod(t+th.phase*3.2, 3.2)*30 - 2
	}
	for k, c := range th.cells {
		col := th.from.Mix(th.to, float64(k)/float64(max(1, n-1)))
		d := float64(k) - pos
		boost := math.Exp(-d * d / 2)
		glyph := c.glyph
		if boost > 0.55 && (glyph == "─" || glyph == "│") {
			glyph = map[string]string{"─": "━", "│": "┃"}[glyph]
		}
		cv.glyph(c.x, c.y, glyph, nebCanvas.Mix(col.Mix(rgb{R: 255, G: 255, B: 255}, 0.6*boost), 0.55+0.45*boost), false)
	}
}
