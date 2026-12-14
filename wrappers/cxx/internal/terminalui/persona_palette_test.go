package terminalui

import (
	"encoding/json"
	"errors"
	"io/fs"
	"math"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// The persona constraint set shared by the console, the phone app and the
// terminal (docs/terminal-design.md, "Colour"): every persona equals the
// contract's dark value, reads at 4.5:1 on the card canvas and 3:1 on every
// surface it is drawn on, stays ΔE2000 15 from every status token, the muted
// and body inks and the other personas, and under a full colour-vision
// simulation stays ΔE2000 8 from warning and danger and 6 from success,
// primary, the muted ink and the other personas.

type labColour struct{ L, a, b float64 }

func srgbLinear(v float64) float64 {
	v /= 255
	if v <= 0.04045 {
		return v / 12.92
	}
	return math.Pow((v+0.055)/1.055, 2.4)
}

func toLab(c RGB) labColour {
	return linearToLab(srgbLinear(c.R), srgbLinear(c.G), srgbLinear(c.B))
}

// linearToLab is CIELAB (D65) of a linear-light sRGB colour.
func linearToLab(r, g, b float64) labColour {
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
func deltaE2000(c1, c2 RGB) float64 { return deltaE2000Lab(toLab(c1), toLab(c2)) }

func deltaE2000Lab(p, q labColour) float64 {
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

// The Sharma, Wu and Dalal test pairs 1, 2, 7 and 11 pin the arithmetic, so
// the console, the phone app and the terminal agree to 0.1.
func TestDeltaE2000SharmaPairs(t *testing.T) {
	for _, tc := range []struct {
		n    int
		p, q labColour
		want float64
	}{
		{1, labColour{50, 2.6772, -79.7751}, labColour{50, 0, -82.7485}, 2.0425},
		{2, labColour{50, 3.1571, -77.2803}, labColour{50, 0, -82.7485}, 2.8615},
		{7, labColour{50, 0, 0}, labColour{50, -1, 2}, 2.3669},
		{11, labColour{50, 2.49, -0.001}, labColour{50, -2.49, 0.0009}, 7.1792},
	} {
		if got := deltaE2000Lab(tc.p, tc.q); math.Abs(got-tc.want) > 0.0001 {
			t.Errorf("Sharma pair %d = %.4f, want %.4f", tc.n, got, tc.want)
		}
	}
}

// Machado, Oliveira and Fernandes (2009), severity 1.0, applied to linear RGB.
var cvdMatrices = map[string][3][3]float64{
	"protan": {{0.152286, 1.052583, -0.204868}, {0.114503, 0.786281, 0.099216}, {-0.003882, -0.048116, 1.051998}},
	"deutan": {{0.367322, 0.860646, -0.227968}, {0.280085, 0.672501, 0.047413}, {-0.011820, 0.042940, 0.968881}},
	"tritan": {{1.255528, -0.076749, -0.178779}, {-0.078411, 0.930809, 0.147602}, {0.004733, 0.691367, 0.303900}},
}

// simulateCVD is the CIELAB of a colour as seen with a colour-vision
// deficiency: linear RGB through the matrix, clamped, no 8-bit rounding.
func simulateCVD(c RGB, kind string) labColour {
	m := cvdMatrices[kind]
	in := [3]float64{srgbLinear(c.R), srgbLinear(c.G), srgbLinear(c.B)}
	var out [3]float64
	for i := range out {
		out[i] = min(1, max(0, m[i][0]*in[0]+m[i][1]*in[1]+m[i][2]*in[2]))
	}
	return linearToLab(out[0], out[1], out[2])
}

// The old Grok olive against the warning amber under protanopia is the
// anchor: 0.82 proves the simulation is wired, not just present.
func TestColourVisionSimulationAnchor(t *testing.T) {
	if got := deltaE2000Lab(simulateCVD(HexRGB("#C4C84A"), "protan"), simulateCVD(HexRGB("#FABD42"), "protan")); math.Abs(got-0.82) > 0.05 {
		t.Fatalf("protan #C4C84A vs #FABD42 = %.3f, want 0.82 ± 0.05", got)
	}
}

type personaToken struct {
	name, engine string
	hex          string // the card's value
	want         string // the dark value of docs/contracts/status-terms.json
}

// personaTokens holds the contract's dark values. The contract file lives on
// the console branch until it merges; TestPersonaPaletteEqualsTheContract
// compares with it whenever it is present.
var personaTokens = []personaToken{
	{"Codex teal", "codex", hexPersonaCodex, "#3fc4de"},
	{"Claude violet", "claude", hexPersonaClaude, "#9d74fb"},
	{"Grok olive", "grok", hexPersonaGrok, "#9b9931"},
	{"Kimi magenta", "kimi", hexPersonaKimi, "#cd79c2"},
}

func TestPersonaPaletteEqualsTheContract(t *testing.T) {
	for _, p := range personaTokens {
		if !strings.EqualFold(p.hex, p.want) {
			t.Errorf("%s = %s, the contract says %s", p.name, p.hex, p.want)
		}
	}
	raw, err := os.ReadFile(filepath.Join("..", "..", "..", "..", "docs", "contracts", "status-terms.json"))
	if errors.Is(err, fs.ErrNotExist) {
		t.Skip("docs/contracts/status-terms.json is not in this tree yet; the values above are the contract's")
	}
	if err != nil {
		t.Fatal(err)
	}
	var contract struct {
		Personas map[string]struct{ Dark string } `json:"personas"`
		Glyphs   map[string]struct {
			Unicode string `json:"unicode"`
			ASCII   string `json:"ascii"`
		} `json:"glyphs"`
	}
	if err := json.Unmarshal(raw, &contract); err != nil {
		t.Fatal(err)
	}
	// The card's status column is the contract's glyph set, on UTF-8 and ASCII terminals.
	ascii := Caps{Dumb: true}
	utf8 := Caps{UTF8: true}
	for name, tone := range map[string]Tone{"tick": ToneOK, "warning": ToneWarn, "cross": ToneFail} {
		g := contract.Glyphs[name]
		if got := toneSymbol(ascii, tone, false); got != g.ASCII {
			t.Errorf("ASCII %s = %q, docs/contracts/status-terms.json says %q", name, got, g.ASCII)
		}
		if got := toneSymbol(utf8, tone, false); got != g.Unicode {
			t.Errorf("UTF-8 %s = %q, docs/contracts/status-terms.json says %q", name, got, g.Unicode)
		}
	}
	for _, p := range personaTokens {
		if got := contract.Personas[p.engine].Dark; !strings.EqualFold(got, p.hex) {
			t.Errorf("%s = %s, docs/contracts/status-terms.json says %q", p.name, p.hex, got)
		}
	}
}

func TestPersonaPaletteIsDistinctFromStatusAndEachOther(t *testing.T) {
	const minDelta, minCVDStatus, minCVDQuiet, minCVDPersona = 15.0, 8.0, 6.0, 6.0
	others := map[string]string{
		"success": hexStatusOK, "warning": hexStatusWarn, "destructive": hexStatusFail,
		"primary": hexStatusInfo, "muted ink": hexMuted, "text": HexText,
	}
	// The card draws a persona on its canvas, a box surface and the
	// highlighted row (richPalette).
	surfaces := []struct {
		name, hex string
		min       float64
	}{{"canvas", HexCanvas, 4.5}, {"surface", "#141820", 3}, {"active surface", "#252B38", 3}}
	for i, p := range personaTokens {
		c := HexRGB(p.hex)
		for _, s := range surfaces {
			if got := contrast(c, HexRGB(s.hex)); got < s.min {
				t.Errorf("%s on the %s: %.2f:1, want %.1f:1", p.name, s.name, got, s.min)
			}
		}
		closest, closestName := math.Inf(1), ""
		for name, hex := range others {
			d := deltaE2000(c, HexRGB(hex))
			if d < minDelta {
				t.Errorf("%s vs %s: ΔE %.1f, want at least %.0f", p.name, name, d, minDelta)
			}
			if d < closest {
				closest, closestName = d, name
			}
		}
		for j, q := range personaTokens {
			if j == i {
				continue
			}
			d := deltaE2000(c, HexRGB(q.hex))
			if j > i && d < minDelta {
				t.Errorf("%s vs %s: ΔE %.1f, want at least %.0f", p.name, q.name, d, minDelta)
			}
			if d < closest {
				closest, closestName = d, q.name
			}
		}
		cvdWorst, cvdAt := math.Inf(1), ""
		for kind := range cvdMatrices {
			sp := simulateCVD(c, kind)
			for name, hex := range map[string]string{"warning": hexStatusWarn, "destructive": hexStatusFail} {
				d := deltaE2000Lab(sp, simulateCVD(HexRGB(hex), kind))
				if d < minCVDStatus {
					t.Errorf("%s vs %s under %s: ΔE %.1f, want at least %.0f", p.name, name, kind, d, minCVDStatus)
				}
				if d-minCVDStatus < cvdWorst {
					cvdWorst, cvdAt = d-minCVDStatus, kind+" "+name
				}
			}
			// Success, the primary (link and "Working") blue and the muted ink:
			// Claude's violet once collapsed onto the primary blue under
			// deuteranopia (ΔE 1.1).
			for name, hex := range map[string]string{"success": hexStatusOK, "primary": hexStatusInfo, "muted ink": hexMuted} {
				d := deltaE2000Lab(sp, simulateCVD(HexRGB(hex), kind))
				if d < minCVDQuiet {
					t.Errorf("%s vs %s under %s: ΔE %.1f, want at least %.0f", p.name, name, kind, d, minCVDQuiet)
				}
				if d-minCVDQuiet < cvdWorst {
					cvdWorst, cvdAt = d-minCVDQuiet, kind+" "+name
				}
			}
			for j, q := range personaTokens {
				if j == i {
					continue
				}
				d := deltaE2000Lab(sp, simulateCVD(HexRGB(q.hex), kind))
				if j > i && d < minCVDPersona {
					t.Errorf("%s vs %s under %s: ΔE %.1f, want at least %.0f", p.name, q.name, kind, d, minCVDPersona)
				}
				if d-minCVDPersona < cvdWorst {
					cvdWorst, cvdAt = d-minCVDPersona, kind+" "+q.name
				}
			}
		}
		// The margins are logged so a palette change shows what it costs.
		t.Logf("%s %s: canvas %.2f, surface %.2f, active %.2f; closest ΔE %.1f (%s); CVD margin %.1f (%s)",
			p.name, p.hex, contrast(c, HexRGB(HexCanvas)), contrast(c, HexRGB("#141820")), contrast(c, HexRGB("#252B38")), closest, closestName, cvdWorst, cvdAt)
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
