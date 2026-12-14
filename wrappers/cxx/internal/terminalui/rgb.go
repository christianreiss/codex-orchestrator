package terminalui

import (
	"image/color"
	"math"
	"strconv"
	"strings"

	"github.com/charmbracelet/colorprofile"
	"github.com/charmbracelet/x/ansi"
)

// RGB is a 24-bit colour with float channels (0..255) so renderers can blend
// per cell. The launchpad nebula and the startup card share it.
type RGB struct{ R, G, B float64 }

// HexRGB parses a "#rrggbb" design token.
func HexRGB(h string) RGB {
	h = strings.TrimPrefix(h, "#")
	var v [3]float64
	for i := range v {
		if len(h) < 2*i+2 {
			break
		}
		n, _ := strconv.ParseUint(h[2*i:2*i+2], 16, 8)
		v[i] = float64(n)
	}
	return RGB{v[0], v[1], v[2]}
}

// Clamp01 bounds t to [0, 1].
func Clamp01(t float64) float64 { return math.Max(0, math.Min(1, t)) }

// Mix blends c towards o by t (0 = c, 1 = o).
func (c RGB) Mix(o RGB, t float64) RGB {
	t = Clamp01(t)
	return RGB{c.R + (o.R-c.R)*t, c.G + (o.G-c.G)*t, c.B + (o.B-c.B)*t}
}

// RGBA rounds each channel to an even value: a slow drift then changes fewer
// cells per frame, and Bubble Tea sends only the cells that changed.
func (c RGB) RGBA() color.RGBA {
	q := func(v float64) uint8 { return uint8(max(0, min(254, int(math.Round(v/2))*2))) }
	return color.RGBA{q(c.R), q(c.G), q(c.B), 255}
}

// FG is c as a 24-bit foreground escape.
func (c RGB) FG() string { return ansi.Style{}.ForegroundColor(c.RGBA()).String() }

// BG is the 24-bit SGR background sequence for c.
func (c RGB) BG() string { return ansi.Style{}.BackgroundColor(c.RGBA()).String() }

// Gradient samples evenly spaced colour stops at t (0..1).
func Gradient(stops []RGB, t float64) RGB {
	switch len(stops) {
	case 0:
		return HexRGB(HexText)
	case 1:
		return stops[0]
	}
	t = Clamp01(t) * float64(len(stops)-1)
	i := min(len(stops)-2, int(t))
	return stops[i].Mix(stops[i+1], t-float64(i))
}

// TmuxTrueColorGuard keeps a detected truecolor profile only when tmux (if
// present) also forwards RGB. Without tmux's RGB (Tc) feature 24-bit colour
// collapses into the 256-colour cube, so gradients would turn into grey steps.
func TmuxTrueColorGuard(profile colorprofile.Profile, env []string, tmux func([]string) colorprofile.Profile) colorprofile.Profile {
	if profile == colorprofile.TrueColor && InTmux(env) && tmux(env) != colorprofile.TrueColor {
		return colorprofile.ANSI256
	}
	return profile
}

// InTmux reports whether env belongs to a process inside tmux.
func InTmux(env []string) bool {
	for _, kv := range env {
		if v, ok := strings.CutPrefix(kv, "TMUX="); ok && v != "" {
			return true
		}
	}
	return false
}
