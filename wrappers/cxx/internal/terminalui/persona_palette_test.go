package terminalui

import (
	"math"
	"testing"
)

// Criterion 4 of the phase 6 review: every engine persona is readable on the
// card canvas, at least ΔE2000 15 away from every status token, from the
// muted ink and from each other, and within ΔE2000 5 of the value the console
// and the phone app use (docs/terminal-design.md, "Colour").

type labColour struct{ L, a, b float64 }

func toLab(c RGB) labColour {
	lin := func(v float64) float64 {
		v /= 255
		if v <= 0.04045 {
			return v / 12.92
		}
		return math.Pow((v+0.055)/1.055, 2.4)
	}
	r, g, b := lin(c.R), lin(c.G), lin(c.B)
	x := 0.4124564*r + 0.3575761*g + 0.1804375*b
	y := 0.2126729*r + 0.7151522*g + 0.0721750*b
	z := 0.0193339*r + 0.1191920*g + 0.9503041*b
	f := func(t float64) float64 {
		if t > 216.0/24389.0 {
			return math.Cbrt(t)
		}
		return (24389.0/27.0*t + 16) / 116
	}
	fx, fy, fz := f(x/0.95047), f(y), f(z/1.08883)
	return labColour{116*fy - 16, 500 * (fx - fy), 200 * (fy - fz)}
}

// deltaE2000 is the CIEDE2000 colour difference (Sharma, Wu and Dalal).
func deltaE2000(c1, c2 RGB) float64 {
	p, q := toLab(c1), toLab(c2)
	rad := func(d float64) float64 { return d * math.Pi / 180 }
	deg := func(r float64) float64 { return r * 180 / math.Pi }
	c1s, c2s := math.Hypot(p.a, p.b), math.Hypot(q.a, q.b)
	cm := (c1s + c2s) / 2
	g := 0.5 * (1 - math.Sqrt(math.Pow(cm, 7)/(math.Pow(cm, 7)+math.Pow(25, 7))))
	a1, a2 := (1+g)*p.a, (1+g)*q.a
	cp1, cp2 := math.Hypot(a1, p.b), math.Hypot(a2, q.b)
	hue := func(b, a float64) float64 {
		if a == 0 && b == 0 {
			return 0
		}
		h := deg(math.Atan2(b, a))
		if h < 0 {
			h += 360
		}
		return h
	}
	h1, h2 := hue(p.b, a1), hue(q.b, a2)
	dL, dC := q.L-p.L, cp2-cp1
	dh := 0.0
	if cp1*cp2 != 0 {
		dh = h2 - h1
		if dh > 180 {
			dh -= 360
		} else if dh < -180 {
			dh += 360
		}
	}
	dH := 2 * math.Sqrt(cp1*cp2) * math.Sin(rad(dh/2))
	lm, cpm := (p.L+q.L)/2, (cp1+cp2)/2
	hm := h1 + h2
	if cp1*cp2 != 0 {
		switch {
		case math.Abs(h1-h2) <= 180:
			hm = (h1 + h2) / 2
		case h1+h2 < 360:
			hm = (h1 + h2 + 360) / 2
		default:
			hm = (h1 + h2 - 360) / 2
		}
	}
	t := 1 - 0.17*math.Cos(rad(hm-30)) + 0.24*math.Cos(rad(2*hm)) + 0.32*math.Cos(rad(3*hm+6)) - 0.20*math.Cos(rad(4*hm-63))
	dTheta := 30 * math.Exp(-math.Pow((hm-275)/25, 2))
	rc := 2 * math.Sqrt(math.Pow(cpm, 7)/(math.Pow(cpm, 7)+math.Pow(25, 7)))
	sl := 1 + 0.015*math.Pow(lm-50, 2)/math.Sqrt(20+math.Pow(lm-50, 2))
	sc, sh := 1+0.045*cpm, 1+0.015*cpm*t
	rt := -math.Sin(rad(2*dTheta)) * rc
	return math.Sqrt(math.Pow(dL/sl, 2) + math.Pow(dC/sc, 2) + math.Pow(dH/sh, 2) + rt*(dC/sc)*(dH/sh))
}

func TestDeltaE2000Anchors(t *testing.T) {
	// Identical colours are 0 and black/white is 100.
	if got := deltaE2000(HexRGB("#336699"), HexRGB("#336699")); got != 0 {
		t.Fatalf("identical colours differ by %v", got)
	}
	if got := deltaE2000(HexRGB("#000000"), HexRGB("#ffffff")); math.Abs(got-100) > 0.01 {
		t.Fatalf("black to white = %v, want 100", got)
	}
	// The friction report measured the console's Kimi brown against the light
	// warning amber at ΔE2000 2.9.
	if got := deltaE2000(HexRGB("#915108"), HexRGB("#9d5407")); math.Abs(got-2.9) > 0.3 {
		t.Fatalf("Kimi brown vs warning amber = %.2f, want about 2.9", got)
	}
}

type personaToken struct {
	name string
	hex  string // the card's value
	want string // the console's dark-theme persona (docs/terminal-design.md)
}

var personaTokens = []personaToken{
	{"Codex teal", hexPersonaCodex, "#2cc4cf"},
	{"Claude violet", hexPersonaClaude, "#b48ef0"},
	{"Grok olive", hexPersonaGrok, "#c4c84a"},
	{"Kimi magenta", hexPersonaKimi, "#e879c0"},
}

func TestPersonaPaletteIsDistinctFromStatusAndEachOther(t *testing.T) {
	const minDelta = 15.0
	others := map[string]string{
		"success": hexStatusOK, "warning": hexStatusWarn, "destructive": hexStatusFail,
		"primary": hexStatusInfo, "muted ink": hexMuted, "text": HexText,
	}
	canvas := HexRGB(HexCanvas)
	for i, p := range personaTokens {
		c := HexRGB(p.hex)
		if got := contrast(c, canvas); got < 4.5 {
			t.Errorf("%s on the card canvas: %.2f:1, want 4.5:1", p.name, got)
		}
		if d := deltaE2000(c, HexRGB(p.want)); d > 5 {
			t.Errorf("%s is ΔE %.1f from the console value %s, want at most 5", p.name, d, p.want)
		}
		for name, hex := range others {
			if d := deltaE2000(c, HexRGB(hex)); d < minDelta {
				t.Errorf("%s vs %s: ΔE %.1f, want at least %.0f", p.name, name, d, minDelta)
			}
		}
		for _, q := range personaTokens[i+1:] {
			if d := deltaE2000(c, HexRGB(q.hex)); d < minDelta {
				t.Errorf("%s vs %s: ΔE %.1f, want at least %.0f", p.name, q.name, d, minDelta)
			}
		}
		t.Logf("%s %s: %.2f:1 on the canvas", p.name, p.hex, contrast(c, canvas))
	}
}

// Every status token the card draws, on the canvas, passes AA as text.
func TestStatusTokensReadOnTheCanvas(t *testing.T) {
	for name, hex := range map[string]string{"success": hexStatusOK, "warning": hexStatusWarn, "destructive": hexStatusFail, "primary": hexStatusInfo, "muted": hexMuted, "text": HexText} {
		if got := contrast(HexRGB(hex), HexRGB(HexCanvas)); got < 4.5 {
			t.Errorf("%s on the canvas: %.2f:1", name, got)
		}
	}
}

// The identity themes resolve to the persona values, so the card, the prompt
// and the launchpad cannot disagree.
func TestThemesResolveToPersonaColours(t *testing.T) {
	for theme, want := range map[Theme]string{ThemeOrange: hexPersonaCodex, ThemeViolet: hexPersonaClaude, ThemeCyan: hexPersonaGrok, ThemeAmber: hexPersonaKimi} {
		if got := themeRGB(theme); got != HexRGB(want) {
			t.Errorf("theme %d = %v, want %s", theme, got, want)
		}
	}
}
