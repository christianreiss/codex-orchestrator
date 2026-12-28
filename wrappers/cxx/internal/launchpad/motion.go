package launchpad

import (
	"math"

	uv "github.com/charmbracelet/ultraviolet"
)

// Ambient motion of the nebula. Everything reads the picker's clock, so a
// test can stop or jump time; without animation the time is always zero
// and every frame is the same still image.

// ambient is the time in seconds the effects run on.
func (p *picker) ambient() float64 {
	if !p.animate {
		return 0
	}
	return p.clock().Sub(p.born).Seconds()
}

// standby reports a long quiet spell: the sky livens up until the next key.
func (p *picker) standby() bool {
	return p.animate && p.clock().Sub(p.lastKey) >= standbyAfter
}

// flicker is the effort glow's flame, a few times a second.
func (p *picker) flicker(t float64) float64 {
	if !p.animate {
		return 1
	}
	step := math.Floor(t * 6)
	return 1 + 0.24*(vnoise(step*0.37, 7.7)-0.5)
}

// starAt is the star at sky cell (x, y), if any: glyph, brightness and its
// twinkle phase and rate. Standby lets a few more stars come out.
func starAt(x, y int, standby bool) (glyph string, b, phase, rate float64, ok bool) {
	h := hash2(x*7+3, y*13+5)
	limit := uint32(13)
	if standby {
		limit = 19
	}
	if h%1000 >= limit {
		return "", 0, 0, 0, false
	}
	switch k := (h >> 12) % 24; {
	case k == 0:
		glyph, b = "✦", 0.85
	case k < 6:
		glyph, b = "∙", 0.6
	default:
		glyph, b = "·", 0.4+0.25*unit(h>>3)
	}
	return glyph, b, unit(h >> 7), 0.12 + 0.35*unit(h>>17), true
}

// paintSky gives every cell its background from the field, lights the key
// caps, and puts the sky into the empty cells: stars (drifting with the pan,
// streaking when it is fast) and, in standby, the odd shooting star.
func (p *picker) paintSky(cv *canvas, f *field, pills []pill, t float64, hubOff point) {
	standby := p.standby()
	// The sky moves at a third of the scene's speed: depth.
	sx, sy := -int(math.Round(float64(hubOff.x)*0.35)), -int(math.Round(float64(hubOff.y)*0.35))
	speed := p.panSpeed()
	trail, dx, dy := 0, 0, 0
	if speed > 0.35 && cv.w > 0 {
		trail = int(speed * 2.5)
		// A star's streak trails behind it, against the way it moves.
		switch {
		case hubOff.x > 0 || (p.panSlot == 0):
			dx = 1
		case p.panSlot == 1:
			dx = -1
		case p.panSlot == 2:
			dy = -1
		default:
			dy = 1
		}
		if !p.panIn {
			dx, dy = -dx, -dy
		}
	}
	for y := 0; y < cv.h; y++ {
		lastStar := -2
		for x := 0; x < cv.w; x++ {
			cell := cv.buf.CellAt(x, y)
			if cell == nil {
				continue
			}
			top, _ := f.atF(float64(x)+0.5, float64(y)+0.25)
			bottom, density := f.atF(float64(x)+0.5, float64(y)+0.75)
			if l, ok := cv.marks[y*cv.w+x]; ok {
				tc, bc := top.Mix(l.top.C, l.top.A*l.alpha).RGBA(), bottom.Mix(l.bottom.C, l.bottom.A*l.alpha).RGBA()
				*cell = uv.Cell{Content: "▀", Width: 1, Style: uv.Style{Fg: tc, Bg: bc}}
				continue
			}
			bg := top.Mix(bottom, 0.5)
			for _, pl := range pills {
				if y == pl.y && x >= pl.x && x < pl.x+pl.w {
					bg = bg.Mix(pl.tint, pl.gain)
				}
			}
			if cell.Style.Bg == nil {
				light := bg
				i := y*cv.w + x
				if cv.text[i] && cell.Style.Fg == nil && cell.Content != " " && cell.Content != "" {
					// Words without a colour of their own take the nebula's
					// ink, never the terminal's default foreground.
					cell.Style.Fg = nebText.RGBA()
				}
				if cell.Style.Fg != nil && cv.text[i] && cv.dim[i] == 0 && cell.Content != " " && cell.Content != "" {
					// A word keeps 4.5:1 on the light behind it: the cloud
					// dims toward the canvas under that cell only.
					light = readableBehind(rgbOf(cell.Style.Fg), bg)
				}
				cell.Style.Bg = light.RGBA()
			}
			if d := cv.dim[y*cv.w+x]; d > 0 {
				ink := nebText
				if cell.Style.Fg != nil {
					ink = rgbOf(cell.Style.Fg)
				}
				cell.Style.Fg = ink.Mix(rgbOf(cell.Style.Bg), d).RGBA()
			}
			i := y*cv.w + x
			if cv.solid[i] || (cell.Content != " " && cell.Content != "") {
				continue
			}
			if tc, bc := top.RGBA(), bottom.RGBA(); tc != bc {
				// An empty cell paints the mist as two square pixels: ▀ in the
				// upper half's light over the lower half's.
				*cell = uv.Cell{Content: "▀", Width: 1, Style: uv.Style{Fg: tc, Bg: bc}}
			}
			// Stars keep to open sky: never in a line of text, never within two
			// cells of one, and two stars never stand side by side (a streak
			// may run up to its star).
			if cv.nearText(x, y, 2) {
				continue
			}
			glyph, b, phase, rate, ok := starAt(x+sx, y+sy, standby)
			if ok && lastStar == x-1 {
				ok = false
			}
			star := ok
			if !ok && trail > 0 {
				for k := 1; k <= trail && !ok; k++ {
					if _, sb, _, _, found := starAt(x+sx+k*dx, y+sy+k*dy, standby); found {
						glyph, b, ok = "─", sb*(1-float64(k)/float64(trail+1))*0.55, true
						if dy != 0 {
							glyph = "│"
						}
					}
				}
			} else if ok && p.animate {
				amp := 0.35
				if standby {
					amp = 0.6
				}
				tw := 0.5 + 0.5*math.Sin(2*math.Pi*(t*rate+phase))
				b *= 1 - amp + amp*tw
				b = math.Round(b*8) / 8
			}
			if !ok {
				continue
			}
			b *= 1 - math.Min(0.6, density*1.5)
			*cell = uv.Cell{Content: glyph, Width: 1, Style: uv.Style{Fg: bg.Mix(nebStar, b).RGBA(), Bg: bg.RGBA()}}
			if star {
				lastStar = x
			}
		}
	}
	if standby {
		p.shootingStar(cv, f, t)
	}
}

// shootingStar draws at most one meteor per six-second window in standby:
// a bright head and a fading tail across the sky, never over words.
func (p *picker) shootingStar(cv *canvas, f *field, t float64) {
	const window, flight, length = 6.0, 0.9, 30.0
	k := math.Floor(t / window)
	h := hash2(int(k), 977)
	start := k*window + unit(h)*3
	if t < start || t > start+flight {
		return
	}
	prog := (t - start) / flight
	dir := 1.0
	if h&1 == 1 {
		dir = -1
	}
	x0 := unit(h>>5) * float64(cv.w)
	y0 := unit(h>>11) * float64(cv.h) * 0.5
	hx, hy := x0+dir*length*prog, y0+length*prog*0.22
	fade := math.Sin(math.Pi * prog)
	for i := 0; i < 10; i++ {
		x := int(math.Round(hx - dir*float64(i)))
		y := int(math.Round(hy - float64(i)*0.22))
		if x < 0 || y < 0 || x >= cv.w || y >= cv.h || cv.nearText(x, y, 1) {
			continue
		}
		glyph := "─"
		if i == 0 {
			glyph = "✦"
		}
		bg, _ := f.at(x, y)
		cv.glyph(x, y, glyph, bg.Mix(rgb{R: 255, G: 250, B: 240}, fade*(1-float64(i)/10)), i == 0)
		if cell := cv.buf.CellAt(x, y); cell != nil && !cv.text[y*cv.w+x] {
			cell.Style.Bg = bg.RGBA()
		}
	}
}

// contrast is the WCAG contrast ratio of two colours.
func contrast(a, b rgb) float64 {
	lum := func(c rgb) float64 {
		lin := func(v float64) float64 {
			v /= 255
			if v <= 0.04045 {
				return v / 12.92
			}
			return math.Pow((v+0.055)/1.055, 2.4)
		}
		return 0.2126*lin(c.R) + 0.7152*lin(c.G) + 0.0722*lin(c.B)
	}
	x, y := lum(a), lum(b)
	return (max(x, y) + 0.05) / (min(x, y) + 0.05)
}

// readableBehind is the light behind a cell of ink: bg itself where the ink
// reads at 4.5:1, otherwise bg mixed toward the canvas just far enough. The
// design tokens all read at 4.5:1 on the canvas itself.
func readableBehind(ink, bg rgb) rgb {
	// A little above 4.5:1: the colour is rounded to 8 bits on its way out.
	const floor = 4.6
	if contrast(ink, bg) >= floor {
		return bg
	}
	for t := 0.05; t < 1; t += 0.05 {
		if c := bg.Mix(nebCanvas, t); contrast(ink, c) >= floor {
			return c
		}
	}
	return nebCanvas
}
