package terminalui

import (
	"bytes"
	"regexp"
	"strings"
	"testing"
	"time"

	"github.com/charmbracelet/colorprofile"
)

func nebulaTestCaps(columns int, profile colorprofile.Profile) Caps {
	return Caps{
		IsTTY: true, UTF8: true, Columns: columns, Theme: ThemeViolet,
		TrueColor: profile == colorprofile.TrueColor,
		Palette:   richPalette(profile),
		BannerSym: BannerGlyphs{
			BoxTL: "╭", BoxTR: "╮", BoxBL: "╰", BoxBR: "╯", BoxH: "─", BoxV: "│",
			BarFill: "━", BarEmpty: "─", DotOK: "●", DotWarn: "●", DotFail: "●", DotUp: "↑",
			IconOK: "✓", IconWarn: "!", IconFail: "×",
		},
	}
}

func nebulaScenes() map[string]ScreenInput {
	short, weekly := 18, 70
	full := 95
	base := ScreenInput{
		Prefix: "clx", EngineName: "claude", Model: "claude-opus-5-5", Effort: "high",
		HostFQDN: "host01.example.org", APICalls: 698000, EngineVersion: "2.1.336", WrapperVersion: "0.9.234",
		Dots: []HealthDot{{Name: "api", Tone: ToneOK}, {Name: "auth", Tone: ToneOK}, {Name: "daemon", Tone: ToneWarn}},
		QuotaRows: []QuotaRow{
			{Label: "5h", Used: 18, ResetAfter: 3*time.Hour + 31*time.Minute, WindowDuration: 5 * time.Hour, Projection: "~62% at reset", Projected: 62, ProjectionTone: ToneDim},
			{Label: "weekly", Used: 70, ResetAfter: 4 * 24 * time.Hour, WindowDuration: 7 * 24 * time.Hour, Projection: "~142% at reset", Projected: 142, ProjectionTone: ToneWarn},
		},
		QuotaAccounts: []QuotaAccount{
			{ID: 1, Label: "Private", Short: nil, Weekly: &full, Note: "at limit", NoteTone: ToneFail},
			{ID: 9, Label: "Cod", Short: &short, Weekly: &weekly, Bound: true, Note: "in use"},
		},
		QuotaNote: "Account pool: 3 accounts; policy auto/reset_aware; bound #9.",
		QuotaPace: PaceNote{Verdict: "hot", Line: "Too hot at 2.1/h: dry in 6 d 16 h; stay below 2.0/h"},
		Launch: LaunchInfo{
			Session: "Kristina", Communicator: "running · pid 3920403 · 12 sessions · 26 leases",
			Problems: []string{"host daemon: daemon update pending: installed binary differs from this wrapper; run 'sudo cxx daemon install'"},
		},
	}
	stale := base
	stale.QuotaRows = []QuotaRow{{Label: "5h", Used: 100, Stale: true, Note: "last reported usage"}}
	stale.Launch.Problems = nil
	bare := ScreenInput{Prefix: "cdx", EngineName: "codex", ResultLabel: "Authentication was rejected.", ResultTone: ToneFail}
	return map[string]ScreenInput{"full": base, "stale": stale, "bare": bare}
}

// The skin may recolour and swap glyphs, but never move anything: every
// line keeps its width and the card keeps its height.
func TestNebulaCardKeepsPlainGeometry(t *testing.T) {
	for name, in := range nebulaScenes() {
		for _, columns := range []int{40, 54, 72, 80, 94, 120} {
			var plain, neb bytes.Buffer
			printBootScreen(&plain, in, nebulaTestCaps(columns, colorprofile.ANSI256))
			printBootScreen(&neb, in, nebulaTestCaps(columns, colorprofile.TrueColor))
			pl := strings.Split(strings.TrimSuffix(plain.String(), "\n"), "\n")
			nl := strings.Split(strings.TrimSuffix(neb.String(), "\n"), "\n")
			if len(pl) != len(nl) {
				t.Fatalf("%s@%d: nebula has %d lines, plain %d\n%s", name, columns, len(nl), len(pl), StripANSI(neb.String()))
			}
			for i := range pl {
				if pw, nw := VisibleWidth(pl[i]), VisibleWidth(nl[i]); pw != nw || nw > columns {
					t.Fatalf("%s@%d line %d: nebula width %d, plain %d (cap %d)\nplain: %q\nneb:   %q", name, columns, i+1, nw, pw, columns, StripANSI(pl[i]), StripANSI(nl[i]))
				}
			}
			if !strings.Contains(neb.String(), "38;2;") || !strings.Contains(neb.String(), HexRGB(hexPersonaClaude).FG()) {
				t.Fatalf("%s@%d: truecolor card lacks the skin", name, columns)
			}
		}
	}
}

func TestNebulaOnlyOnTruecolorUnicodeTTY(t *testing.T) {
	in := nebulaScenes()["full"]
	cases := map[string]Caps{
		"256 colours": nebulaTestCaps(94, colorprofile.ANSI256),
		"no colour": func() Caps {
			c := nebulaTestCaps(94, colorprofile.TrueColor)
			c.NoColor, c.Palette = true, Palette{}
			return c
		}(),
		"ascii": func() Caps {
			c := nebulaTestCaps(94, colorprofile.TrueColor)
			c.UTF8 = false
			return c
		}(),
		"minimal": MinimalCaps(nebulaTestCaps(94, colorprofile.TrueColor)),
		"pipe": func() Caps {
			c := nebulaTestCaps(94, colorprofile.TrueColor)
			c.IsTTY = false
			return c
		}(),
	}
	for name, caps := range cases {
		var buf bytes.Buffer
		printBootScreen(&buf, in, caps)
		// A truecolor palette alone emits 24-bit escapes; the skin's marks are
		// the section square and the per-cell shaded frame.
		if strings.Contains(buf.String(), "▪") || strings.Contains(buf.String(), "─\x1b[38;2;") {
			t.Fatalf("%s: nebula skin leaked:\n%s", name, buf.String())
		}
	}
}

func TestNebulaBar(t *testing.T) {
	n := newNebula(nebulaTestCaps(94, colorprofile.TrueColor))
	for _, tc := range []struct {
		spec       nebulaBarSpec
		has, avoid []string
	}{
		{spec: nebulaBarSpec{Used: 0, Width: 24, Elapsed: -1}, has: []string{"─"}, avoid: []string{"█", "┃"}},
		{spec: nebulaBarSpec{Used: 50, Width: 24, Elapsed: -1}, has: []string{"█", "─"}},
		{spec: nebulaBarSpec{Used: 52, Width: 24, Elapsed: -1}, has: []string{"▌"}},
		{spec: nebulaBarSpec{Used: 100, Width: 24, Elapsed: 0.5, AtLimit: true}, has: []string{"█", "┃"}, avoid: []string{"─"}},
		{spec: nebulaBarSpec{Used: 18, Width: 24, Elapsed: 0.3, Projected: 62}, has: []string{"░", "┃"}, avoid: []string{"▸"}},
		{spec: nebulaBarSpec{Used: 70, Width: 24, Elapsed: 0.4, Projected: 142, Tone: ToneWarn}, has: []string{"░", "▸"}},
		{spec: nebulaBarSpec{Used: 70, Width: 24, Elapsed: -1, Projected: 142, Stale: true}, avoid: []string{"░", "▸"}},
	} {
		got := n.bar(tc.spec)
		if w := VisibleWidth(got); w != tc.spec.Width {
			t.Fatalf("%+v: width %d, want %d", tc.spec, w, tc.spec.Width)
		}
		plain := StripANSI(got)
		for _, s := range tc.has {
			if !strings.Contains(plain, s) {
				t.Fatalf("%+v: %q lacks %q", tc.spec, plain, s)
			}
		}
		for _, s := range tc.avoid {
			if strings.Contains(plain, s) {
				t.Fatalf("%+v: %q has %q", tc.spec, plain, s)
			}
		}
	}
}

func TestTmuxTrueColorGuard(t *testing.T) {
	rgb := func([]string) colorprofile.Profile { return colorprofile.TrueColor }
	cube := func([]string) colorprofile.Profile { return colorprofile.ANSI256 }
	tmux := []string{"TMUX=/tmp/tmux-1000/default,1,0"}
	if got := TmuxTrueColorGuard(colorprofile.TrueColor, tmux, cube); got != colorprofile.ANSI256 {
		t.Fatalf("tmux without RGB kept %v", got)
	}
	if got := TmuxTrueColorGuard(colorprofile.TrueColor, tmux, rgb); got != colorprofile.TrueColor {
		t.Fatalf("tmux with RGB dropped to %v", got)
	}
	if got := TmuxTrueColorGuard(colorprofile.TrueColor, []string{"TMUX="}, cube); got != colorprofile.TrueColor {
		t.Fatalf("empty TMUX treated as tmux: %v", got)
	}
}

// T-13: the operator decided on 2026-12-14 against motion on the cards.
// The truecolor launch card is written once, as the static card: no hidden
// cursor, no redraw of earlier lines, on every launch path.
func TestTruecolorCardIsDrawnOnce(t *testing.T) {
	for name, in := range nebulaScenes() {
		var buf bytes.Buffer
		printBootScreen(&buf, in, nebulaTestCaps(94, colorprofile.TrueColor))
		out := buf.String()
		if strings.Contains(out, "\033[?25l") || strings.Contains(out, "\033[?25h") || regexp.MustCompile(`\x1b\[\d+F`).MatchString(out) {
			t.Fatalf("%s: card moves the cursor:\n%q", name, out)
		}
	}
}
