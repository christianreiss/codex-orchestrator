package terminalui

import (
	"math"
	"strconv"
	"strings"
	"sync"
)

// The Iris mark for the terminal: a rainbow over a bright pupil, with a lower
// lid. It is the same drawing as frontend/static/favicon.svg, set in half
// blocks, so one cell is two square pixels. A pixel carries its coverage:
// where the light behind it is known (the launchpad's nebula) the edges blend
// into that light; on a terminal whose background is unknown they are cut
// hard and the ink is the terminal's own foreground.

// LogoPixel is one square pixel of the mark. A is its coverage (0 = not part
// of the mark); Ink says it belongs to the pupil or the lid rather than the
// rainbow.
type LogoPixel struct {
	C   RGB
	A   float64
	Ink bool
}

// logoShape places the drawing on a pixel grid: the rainbow by its geometry,
// the pupil and the lid by hand, because a circle of four pixels does not
// survive sampling.
type logoShape struct {
	w, h    int
	horizon float64 // the row the rainbow stands on
	radius  float64 // its outer radius; the centre is the grid's middle
	bow     float64 // thickness of all bands together
	ink     map[int][]int
}

var (
	logoLarge = logoShape{w: 20, h: 14, horizon: 10, radius: 10, bow: 5.6, ink: map[int][]int{
		7: {9, 10}, 8: {8, 9, 10, 11}, 9: {8, 9, 10, 11}, 10: {9, 10},
		11: {4, 15}, 12: {5, 6, 13, 14}, 13: {7, 8, 9, 10, 11, 12},
	}}
	logoSmall = logoShape{w: 14, h: 10, horizon: 7, radius: 7, bow: 4, ink: map[int][]int{
		5: {6, 7}, 6: {6, 7}, 8: {3, 4, 9, 10}, 9: {5, 6, 7, 8},
	}}
)

// irisBands are the rainbow from the outside in, the colours of
// frontend/static/favicon.svg. They are the mark's own: not an engine's, not
// a status.
var irisBands = []RGB{HexRGB("#FF5468"), HexRGB("#FFB02E"), HexRGB("#2FD98B"), HexRGB("#3D9BFF"), HexRGB("#8F62FF")}

func (s logoShape) pixels() [][]LogoPixel {
	const n = 8
	bands, ink := irisBands, RGB{R: 255, G: 255, B: 255}
	out := make([][]LogoPixel, s.h)
	cx, width := float64(s.w)/2, s.bow/float64(len(bands))
	for y := range out {
		out[y] = make([]LogoPixel, s.w)
		for x := range out[y] {
			var sum RGB
			hits := 0
			for i := 0; i < n*n; i++ {
				dx := float64(x) + (float64(i%n)+0.5)/n - cx
				dy := float64(y) + (float64(i/n)+0.5)/n - s.horizon
				k := (s.radius - math.Hypot(dx, dy)) / width
				if dy > 0 || k < 0 || k >= float64(len(bands)) {
					continue
				}
				c := bands[int(k)]
				sum.R, sum.G, sum.B, hits = sum.R+c.R, sum.G+c.G, sum.B+c.B, hits+1
			}
			if hits > 0 {
				m := float64(hits)
				out[y][x] = LogoPixel{C: RGB{sum.R / m, sum.G / m, sum.B / m}, A: m / (n * n)}
			}
		}
		for _, x := range s.ink[y] {
			out[y][x] = LogoPixel{C: ink, A: 1, Ink: true}
		}
	}
	return out
}

var smallLogo = sync.OnceValue(func() [][]LogoPixel { return logoSmall.pixels() })

// SmallLogo is the mark as 14 by 10 pixels, 14 by 5 cells, for a renderer
// that blends it into its own light.
func SmallLogo() [][]LogoPixel { return smallLogo() }

// logoWord is the name beside the mark, five pixels high.
var logoWord = []string{
	"### ###  ###  ###",
	" #  #  #  #  #   ",
	" #  ###   #   ## ",
	" #  # #   #     #",
	"### #  # ### ### ",
}

// logoPlain is the mark for a terminal without Unicode or without colour,
// where half blocks could not tell the bands apart.
var logoPlain = []string{
	`     .-""""""-.`,
	`   .' .-""""-. '.`,
	`  / .' .-""-. '. \`,
	` | | |  .--.  | | |     I  R  I  S`,
	` | | | ( () ) | | |`,
	`  '.    '--'    .'`,
	`    '-..____..-'`,
}

// logoLines is the mark with its name, for the lines above the launch card.
// It stands on the terminal's own background: pixels are on or off, and
// pupil, lid and name take the terminal's foreground, so it reads on a light
// theme as well. With 16 or 256 colours the bands take the palette's own red,
// yellow, green, blue and magenta.
func logoLines(caps Caps) []string {
	if !caps.UTF8 || caps.NoColor || caps.Palette.Reset == "" {
		return logoPlain
	}
	px := logoLarge.pixels()
	const gap, top = 4, 5 // the name's place: columns from the mark, first pixel row
	for y := range px {
		row := make([]LogoPixel, gap+len(logoWord[0]))
		if i := y - top; i >= 0 && i < len(logoWord) {
			for x, c := range logoWord[i] {
				if c == '#' {
					row[gap+x] = LogoPixel{A: 1, Ink: true}
				}
			}
		}
		px[y] = append(px[y], row...)
	}
	lines := make([]string, 0, len(px)/2)
	for y := 0; y+1 < len(px); y += 2 {
		var b strings.Builder
		b.WriteString("  ")
		for x := range px[y] {
			b.WriteString(halfBlock(caps, px[y][x], px[y+1][x]))
		}
		lines = append(lines, strings.TrimRight(b.String(), " "))
	}
	return lines
}

// logoFits reports whether the mark, its two free rows, a card of so many
// rows and the cursor's line fit the window together.
func logoFits(caps Caps, logo []string, card int) bool {
	for _, line := range logo {
		if VisibleWidth(line) >= caps.Columns {
			return false
		}
	}
	return caps.Rows > len(logo)+2+card
}

// halfBlock is one cell: two square pixels, one above the other.
func halfBlock(caps Caps, top, bottom LogoPixel) string {
	up, down := top.A >= 0.5, bottom.A >= 0.5
	switch {
	case !up && !down:
		return " "
	case !down:
		return logoColour(caps, top, false) + "▀" + nebReset
	case !up:
		return logoColour(caps, bottom, false) + "▄" + nebReset
	case top.Ink && bottom.Ink:
		return "█"
	case bottom.Ink: // the terminal's foreground cannot be a background
		return logoColour(caps, top, true) + "▄" + nebReset
	case top.Ink:
		return logoColour(caps, bottom, true) + "▀" + nebReset
	}
	return logoColour(caps, top, false) + logoColour(caps, bottom, true) + "▀" + nebReset
}

// logoColour is the escape for a pixel's colour, as ink or as background.
func logoColour(caps Caps, p LogoPixel, background bool) string {
	switch {
	case p.Ink:
		return ""
	case caps.TrueColor && background:
		return p.C.BG()
	case caps.TrueColor:
		return p.C.FG()
	}
	best, near := 0, math.Inf(1)
	for i, c := range irisBands {
		if d := math.Pow(c.R-p.C.R, 2) + math.Pow(c.G-p.C.G, 2) + math.Pow(c.B-p.C.B, 2); d < near {
			best, near = i, d
		}
	}
	base := 90
	if background {
		base = 100
	}
	return "\033[" + strconv.Itoa(base+[]int{1, 3, 2, 4, 5}[best]) + "m"
}
