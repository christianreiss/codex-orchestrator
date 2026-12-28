package terminalui

import (
	"bytes"
	"os"
	"regexp"
	"strings"
	"testing"

	"github.com/charmbracelet/colorprofile"

	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/goldentest"
)

func logoCaps(rows int) Caps {
	caps := goldenCaps(80, true)
	caps.Rows = rows
	return caps
}

func bootWithLogo(caps Caps, in ScreenInput) string {
	var b bytes.Buffer
	in.Logo = true
	printBootScreen(&b, in, caps)
	return b.String()
}

// The mark in its three forms: bands in 24-bit colour, in the terminal's own
// sixteen colours, and drawn in plain ASCII.
func TestGoldenIrisLogo(t *testing.T) {
	rich := logoCaps(50)
	sixteen := rich
	sixteen.TrueColor, sixteen.Palette = false, richPalette(colorprofile.ANSI)
	for name, caps := range map[string]Caps{"iris_logo.rich.golden": rich, "iris_logo_16.rich.golden": sixteen, "iris_logo_ascii.golden": {IsTTY: true, Columns: 80, Rows: 50}} {
		goldentest.Assert(t, name, goldentest.Escapes(strings.Join(logoLines(caps), "\n")+"\n"))
	}
}

// Without colour or without Unicode the bands could not be told apart in
// blocks, so the mark is drawn in plain ASCII, with no escape at all.
func TestIrisLogoFallsBackToASCII(t *testing.T) {
	noColour, noUnicode := logoCaps(50), logoCaps(50)
	noColour.NoColor, noColour.TrueColor, noColour.Palette = true, false, Palette{}
	noUnicode.UTF8 = false
	for _, caps := range []Caps{noColour, noUnicode} {
		for _, r := range strings.Join(logoLines(caps), "\n") {
			if r > 126 || (r < 32 && r != '\n') {
				t.Fatalf("the plain mark holds %q", r)
			}
		}
	}
	for _, line := range append(logoLines(logoCaps(50)), logoLines(noColour)...) {
		if w := VisibleWidth(line); w > 60 {
			t.Fatalf("the mark is %d cells wide, wider than the narrowest full card", w)
		}
	}
}

// The mark stands above the card of a launch and changes nothing in it. It
// stays away where it would push the card off the screen, where the height is
// unknown, from a blocked launch and from every card that is no launch.
func TestIrisLogoOnlyAboveALaunchThatFits(t *testing.T) {
	in := goldenScreen("clx", "claude", false)
	var plain bytes.Buffer
	printBootScreen(&plain, in, logoCaps(50))
	card := plain.String()
	rows := strings.Count(card, "\n")
	need := rows + len(logoLines(logoCaps(50))) + 3

	got := bootWithLogo(logoCaps(need), in)
	if !strings.HasSuffix(got, card) || got == card {
		t.Fatalf("the mark must stand above the unchanged card:\n%s", got)
	}
	if n := strings.Count(got, "\n"); n > need {
		t.Fatalf("mark and card take %d rows of %d", n, need)
	}
	for _, r := range []int{0, 24, need - 1} {
		if got := bootWithLogo(logoCaps(r), in); got != card {
			t.Fatalf("%d rows: the mark is drawn although the card would leave the screen", r)
		}
	}
	narrow := logoCaps(80)
	narrow.Columns = 43
	plain.Reset()
	printBootScreen(&plain, in, narrow)
	if bootWithLogo(narrow, in) != plain.String() {
		t.Fatal("the mark is drawn wider than the window")
	}
	blocked := goldenScreen("clx", "claude", true)
	plain.Reset()
	printBootScreen(&plain, blocked, logoCaps(80))
	if tone, _ := Verdict(blocked); tone != ToneFail {
		t.Fatalf("the fixture is not blocked: %s", tone)
	}
	if bootWithLogo(logoCaps(80), blocked) != plain.String() {
		t.Fatal("a blocked launch shows the mark")
	}
}

// One drawing everywhere: the bands are the favicon's, in the same order.
func TestIrisLogoWearsTheFaviconColours(t *testing.T) {
	svg, err := os.ReadFile("../../../../frontend/static/favicon.svg")
	if err != nil {
		t.Fatal(err)
	}
	found := regexp.MustCompile(`stroke="(#[0-9A-F]{6})"`).FindAllStringSubmatch(string(svg), -1)
	if len(found) < len(irisBands) {
		t.Fatalf("the favicon has %d bands", len(found))
	}
	for i, band := range irisBands {
		if HexRGB(found[i][1]) != band {
			t.Fatalf("band %d is %v here and %s in the favicon", i, band, found[i][1])
		}
	}
}
