package terminalui

import (
	"bytes"
	"io"
	"strconv"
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

func stubWarp(t *testing.T, tty bool) *int {
	t.Helper()
	sleep, stdin, rows := warpSleep, stdinIsTTY, terminalRows
	t.Cleanup(func() { warpSleep, stdinIsTTY, terminalRows = sleep, stdin, rows })
	frames := 0
	warpSleep = func(time.Duration) { frames++ }
	stdinIsTTY = func() bool { return tty }
	terminalRows = func(io.Writer) int { return 60 }
	t.Setenv("CXX_REDUCED_MOTION", "")
	t.Setenv("NO_COLOR", "")
	t.Setenv("CI", "")
	return &frames
}

func TestWarpEndsOnTheStaticCard(t *testing.T) {
	frames := stubWarp(t, true)
	in := nebulaScenes()["full"]
	caps := nebulaTestCaps(94, colorprofile.TrueColor)
	var static, animated bytes.Buffer
	printBootScreen(&static, in, caps)
	in.Animate = true
	printBootScreen(&animated, in, caps)
	out := animated.String()
	if *frames == 0 || !strings.HasPrefix(out, "\033[?25l") || !strings.HasSuffix(out, static.String()+"\033[?25h") {
		t.Fatalf("warp did not end on the static card (frames %d):\n%q", *frames, out[max(0, len(out)-200):])
	}
	height := strings.Count(static.String(), "\n")
	for i, frame := range strings.Split(out, "\033["+strconv.Itoa(height)+"F")[1:] {
		if got := strings.Count(frame, "\n"); got != height {
			t.Fatalf("frame %d has %d lines, card has %d", i+1, got, height)
		}
	}
}

func TestWarpStaysOffWithoutAnInteractiveTerminal(t *testing.T) {
	in := nebulaScenes()["full"]
	in.Animate = true
	for name, setup := range map[string]func(t *testing.T) Caps{
		"stdin not a tty": func(t *testing.T) Caps { stubWarp(t, false); return nebulaTestCaps(94, colorprofile.TrueColor) },
		"opt-out": func(t *testing.T) Caps {
			stubWarp(t, true)
			t.Setenv("CXX_REDUCED_MOTION", "1")
			return nebulaTestCaps(94, colorprofile.TrueColor)
		},
		"256 colours": func(t *testing.T) Caps { stubWarp(t, true); return nebulaTestCaps(94, colorprofile.ANSI256) },
		"card taller than the terminal": func(t *testing.T) Caps {
			stubWarp(t, true)
			terminalRows = func(io.Writer) int { return 20 }
			return nebulaTestCaps(94, colorprofile.TrueColor)
		},
	} {
		t.Run(name, func(t *testing.T) {
			caps := setup(t)
			var static, animated bytes.Buffer
			plain := in
			plain.Animate = false
			printBootScreen(&static, plain, caps)
			printBootScreen(&animated, in, caps)
			if animated.String() != static.String() {
				t.Fatalf("animated output differs from the static card")
			}
		})
	}
}

func TestParseWarpLineKeepsEveryCell(t *testing.T) {
	var buf bytes.Buffer
	printBootScreen(&buf, nebulaScenes()["full"], nebulaTestCaps(94, colorprofile.TrueColor))
	for i, line := range strings.Split(strings.TrimSuffix(buf.String(), "\n"), "\n") {
		cells := parseWarpLine(line)
		if len(cells) != VisibleWidth(line) {
			t.Fatalf("line %d: %d cells, width %d", i+1, len(cells), VisibleWidth(line))
		}
		if got := StripANSI(warpFrame(cells, i, 0.5, 94)); got != StripANSI(line) {
			t.Fatalf("line %d: frame text %q differs from %q", i+1, got, StripANSI(line))
		}
	}
}
