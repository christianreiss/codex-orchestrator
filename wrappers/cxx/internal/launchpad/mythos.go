package launchpad

import (
	"math"
	"strings"

	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/config"
)

// Claude Mythos on the launchpad (docs/terminal-design.md §8). The server puts
// Mythos into the signed catalog only while an enabled Claude account is
// CVP-verified, so a launchable Mythos entry means the fleet has access. It
// then takes the place Fable took on the model cross, and on the nebula its
// cloud is a storm: a void core darker than the sky inside a ragged crimson
// halo, its name in blood red, and now and then lightning. Decoration only:
// the name says which model it is, and no status is ever coloured crimson.

// isMythosModel mirrors the server's modelEntitlement
// (api/src/services/model-entitlements.ts): a Claude model whose id carries
// the word "mythos" in any spelling (claude-mythos-5-2, a [1m] suffix, a
// provider prefix). No other engine has an account-gated model.
func isMythosModel(engine, id string) bool {
	if engine != config.EngineClaude {
		return false
	}
	words := strings.FieldsFunc(strings.ToLower(id), func(r rune) bool {
		return (r < 'a' || r > 'z') && (r < '0' || r > '9') && r != '_'
	})
	for _, w := range words {
		if w == "mythos" {
			return true
		}
	}
	return false
}

// mythosRow reports whether the current engine's model in row is Mythos.
func (p *picker) mythosRow(row int) bool {
	models := p.current().Models
	return row >= 0 && row < len(models) && isMythosModel(p.current().Name, models[row].ID)
}

var (
	// stormHalo is the crimson light around the storm.
	stormHalo = rgb{R: 122, G: 16, B: 38}
	// stormVoid is the core: darker than the canvas, a hole in the sky.
	stormVoid = rgb{R: 2, G: 1, B: 5}
	// stormFlash is the lightning, a pale electric violet.
	stormFlash = rgb{R: 216, G: 196, B: 255}
	// stormBlood is the name's ink. Crimson as deep as the canvas allows: a
	// darker red would read below 4.5:1 (#FF1F3D is 5.1:1 on the canvas).
	stormBlood = rgb{R: 255, G: 31, B: 61}
	// stormBone is where the name's letters lean toward, a little.
	stormBone = rgb{R: 255, G: 228, B: 220}
)

// lightningWindow is the span that holds at most one strike.
const lightningWindow = 7.0

// lightning is how bright the storm's lightning is at t, 0 almost always,
// and which strike it is (its bolt's course). At most one strike falls in a
// seven-second window, at a hashed moment, and one window in four stays
// quiet. A strike is two short pulses and a quick fade: never more than two
// flashes in any second, far below the three a second that can harm. Without
// animation there is no lightning at all.
func (p *picker) lightning(t float64) (flash float64, strike uint32) {
	if !p.animate || t <= 0 {
		return 0, 0
	}
	k := math.Floor(t / lightningWindow)
	h := hash2(int(k), 4111)
	if h%4 == 0 {
		return 0, 0
	}
	// 1.5 to 5.5 s into the window; the strike is over 0.6 s later, so two
	// strikes are at least 2.4 s apart.
	start := k*lightningWindow + 1.5 + 4*unit(h>>3)
	switch dt := t - start; {
	case dt < 0:
		return 0, 0
	case dt < 0.10:
		return 1, h
	case dt < 0.20:
		return 0.15, h
	case dt < 0.32:
		return 0.75, h
	case dt < 0.6:
		return 0.35 * (1 - (dt-0.32)/0.28), h
	}
	return 0, 0
}

// stormSwell is the storm's slow seethe: deeper and quicker than the other
// clouds' breathing, on the mist's half-second clock.
func stormSwell(td float64, slot int) float64 {
	return 1 + 0.12*math.Sin(2*math.Pi*td/4.5+float64(slot)*1.7)
}

// stormLobes are the storm's body and the two billows on its back, as an
// offset and a size in its own radii: a thunderhead, not an ellipse.
var stormLobes = [3]struct{ dx, dy, sx, sy float64 }{
	{0, 0, 1, 1},
	{-0.42, -0.5, 0.5, 0.75},
	{0.36, -0.62, 0.42, 0.7},
}

// stormClouds is the light of a storm in the place of shape, open of the way
// from closed to open: the crimson halo of every lobe, their void cores over
// it and, while lightning strikes, the flash inside the body. The field mixes
// them in that order. Halo and core keep a hard, torn edge.
func stormClouds(shape cloud, open, swell, flash float64) []cloud {
	var halos, cores []cloud
	for _, l := range stormLobes {
		lobe := shape
		lobe.x += l.dx * shape.rx
		// An open storm is tall already: its billows settle onto its back
		// rather than tower over the title.
		lobe.y += l.dy * shape.ry * (1 - 0.5*open)
		lobe.rx, lobe.ry = shape.rx*l.sx, shape.ry*l.sy
		halo := lobe
		halo.rx, halo.ry = lobe.rx*1.1, lobe.ry*1.15
		halo.tint, halo.gain, halo.wisp, halo.hard = stormHalo, (0.34+0.08*open)*swell*(1+0.6*flash), 1, true
		core := lobe
		core.rx, core.ry = lobe.rx*0.78, lobe.ry*0.8
		core.tint, core.gain, core.wisp, core.hard = stormVoid, 0.62, 1, true
		halos, cores = append(halos, halo), append(cores, core)
	}
	out := append(halos, cores...)
	if flash > 0 {
		lit := cores[0]
		lit.tint, lit.gain, lit.hard = stormFlash, 0.5*flash, false
		out = append(out, lit)
	}
	return out
}

// stormName is a Mythos name as its cloud writes it: bold always, its letters
// blood red leaning a little toward bone, more so when open; lightning bleaches
// them. The text is the name itself, so its width is the name's.
func (p *picker) stormName(t modelTitle, tier nameTier, open bool, flash float64) string {
	lo, hi := 0.0, 0.2
	if open {
		lo, hi = 0.1, 0.3
	}
	white := rgb{R: 255, G: 255, B: 255}
	return p.inkName(t, tier, open, true, func(f float64) rgb {
		return stormBlood.Mix(stormBone, lo+(hi-lo)*f).Mix(white, 0.65*flash)
	})
}

// stormBoltRows is the longest bolt.
const stormBoltRows = 4

// stormBolt is the lightning under a closed storm's name: a jagged line from
// the row below the name down through the rest of its zone, a new course for
// every strike. The caller draws it only into empty sky.
func stormBolt(cx, top, rows int, strike uint32) []threadCell {
	rows = min(rows, stormBoltRows)
	h := strike
	x := cx + int(h%5) - 2
	var cells []threadCell
	for i := 0; i < rows; i++ {
		h = h*1664525 + 1013904223
		dx := int(h>>16)%3 - 1
		glyph := "│"
		switch dx {
		case -1:
			glyph = "╱"
		case 1:
			glyph = "╲"
		}
		cells = append(cells, threadCell{x: x, y: top + i, glyph: glyph})
		x += dx
	}
	return cells
}
