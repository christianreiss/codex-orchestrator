package launchpad

import "github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/terminalui"

// logoRows is what the mark takes above the title: its five rows and one free.
const logoRows = 6

// logoCell is one cell of the Iris mark: its upper and lower pixel, and how
// visible the scene it belongs to is.
type logoCell struct {
	top, bottom terminalui.LogoPixel
	alpha       float64
}

// logo places the mark centred on column x with its first row at y. Its
// pixels wait on the canvas until the light behind them is known: the sky
// painter blends each one into the clouds, so the mark has no ground of its
// own. Its cells count as words: no star and no filament draws over them.
func (c *canvas) logo(x, y int, alpha float64) {
	px := terminalui.SmallLogo()
	if c.marks == nil {
		c.marks = map[int]logoCell{}
	}
	for row := 0; row+1 < len(px); row += 2 {
		for col := range px[row] {
			cx, cy := x-len(px[row])/2+col, y+row/2
			top, bottom := px[row][col], px[row+1][col]
			if top.A+bottom.A == 0 || cx < 0 || cx >= c.w || cy < c.clipTop || cy >= c.clipBottom || c.text[cy*c.w+cx] {
				continue
			}
			c.marks[cy*c.w+cx] = logoCell{top: top, bottom: bottom, alpha: alpha}
			c.text[cy*c.w+cx] = true
		}
	}
}
