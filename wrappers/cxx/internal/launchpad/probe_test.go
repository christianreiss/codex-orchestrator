package launchpad

import (
	"strings"
	"testing"

	tea "charm.land/bubbletea/v2"
	"github.com/charmbracelet/colorprofile"
	uv "github.com/charmbracelet/ultraviolet"
	"github.com/charmbracelet/x/ansi"

	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/terminalui"
)

// sshPicker is a launchpad as it starts at the far end of an ssh session:
// a capable terminal whose environment says 256 colours (no COLORTERM).
func sshPicker(t *testing.T, engines []Engine, env map[string]string) *picker {
	t.Helper()
	t.Setenv("CXX_REDUCED_MOTION", "")
	caps := terminalui.Caps{IsTTY: true, UTF8: true, Palette: terminalui.RichPalette(colorprofile.ANSI256)}
	p := newPicker(engines, nil, caps)
	p.useProfile(colorprofile.ANSI256)
	p.startProbe(func(k string) string { return env[k] })
	p.Update(tea.WindowSizeMsg{Width: 132, Height: 36})
	return p
}

// rawQuery runs a command that must write terminal queries and returns them.
func rawQuery(t *testing.T, cmd tea.Cmd) string {
	t.Helper()
	if cmd == nil {
		t.Fatal("no query was sent")
	}
	raw, ok := cmd().(tea.RawMsg)
	if !ok {
		t.Fatalf("command sent %T, want tea.RawMsg", cmd())
	}
	return raw.Msg.(string)
}

// deliver feeds msg to the picker and then the message its command answers
// with, as Bubble Tea's event loop would.
func deliver(t *testing.T, p *picker, msg tea.Msg) {
	t.Helper()
	if _, cmd := p.Update(msg); cmd != nil {
		p.Update(cmd())
	}
}

func TestProbeAsksOnlyWhenTheEnvironmentHidesTrueColor(t *testing.T) {
	rich := terminalui.Caps{IsTTY: true, UTF8: true, Palette: terminalui.RichPalette(colorprofile.ANSI256)}
	for _, tc := range []struct {
		name    string
		profile colorprofile.Profile
		caps    terminalui.Caps
		env     map[string]string
		want    bool
	}{
		{"ssh, 256 colours", colorprofile.ANSI256, rich, nil, true},
		{"ssh, 16 colours", colorprofile.ANSI, terminalui.Caps{IsTTY: true, UTF8: true, Palette: terminalui.RichPalette(colorprofile.ANSI)}, nil, true},
		{"truecolor already", colorprofile.TrueColor, terminalui.Caps{IsTTY: true, UTF8: true, Palette: terminalui.RichPalette(colorprofile.TrueColor)}, nil, false},
		{"no colour", colorprofile.ANSI256, terminalui.Caps{IsTTY: true, UTF8: true, NoColor: true}, nil, false},
		{"ascii", colorprofile.ANSI256, terminalui.Caps{IsTTY: true, Palette: terminalui.RichPalette(colorprofile.ANSI256)}, nil, false},
		{"dumb", colorprofile.ANSI256, terminalui.Caps{IsTTY: true, UTF8: true, Dumb: true, Palette: terminalui.RichPalette(colorprofile.ANSI256)}, nil, false},
		{"not a terminal", colorprofile.ANSI256, terminalui.Caps{UTF8: true, Palette: terminalui.RichPalette(colorprofile.ANSI256)}, nil, false},
		{"inside tmux", colorprofile.ANSI256, rich, map[string]string{"TMUX": "/tmp/tmux-1000/default,1,0"}, false},
		{"inside screen", colorprofile.ANSI256, rich, map[string]string{"STY": "1234.pts-0.host"}, false},
	} {
		p := newPicker([]Engine{codexEngine(), claudeEngine()}, nil, tc.caps)
		p.useProfile(tc.profile)
		p.startProbe(func(k string) string { return tc.env[k] })
		if got := p.probing(); got != tc.want {
			t.Errorf("%s: probing = %v, want %v", tc.name, got, tc.want)
		}
		if got := p.probeStart() != nil; got != tc.want {
			t.Errorf("%s: queries sent = %v, want %v", tc.name, got, tc.want)
		}
		// An answer nobody asked for changes nothing.
		if _, cmd := p.Update(tea.TerminalVersionMsg{Name: "Konsole 26.08.3"}); !tc.want && cmd != nil {
			t.Errorf("%s: an unasked XTVERSION answer upgraded the profile", tc.name)
		}
	}
}

// Konsole over SSH: the environment says 256 colours, XTVERSION names
// Konsole, and the launchpad wears the nebula without a card frame first.
func TestProbeNamedTerminalOverSSHGetsTheNebula(t *testing.T) {
	for _, engines := range [][]Engine{{claudeFleet()}, {codexEngine(), claudeEngine()}} {
		p := sshPicker(t, engines, nil)
		if !p.probing() || p.nebula() {
			t.Fatalf("%d engines: probing=%v nebula=%v before any answer", len(engines), p.probing(), p.nebula())
		}
		batch, ok := p.probeStart()().(tea.BatchMsg)
		if !ok || len(batch) != 2 {
			t.Fatalf("%d engines: probe start is not the query plus its timeout", len(engines))
		}
		if q := rawQuery(t, batch[0]); q != ansi.RequestNameVersion+ansi.RequestPrimaryDeviceAttributes {
			t.Fatalf("%d engines: first wave %q, want XTVERSION then DA1", len(engines), q)
		}
		if v := p.View().Content; v != "" {
			t.Fatalf("%d engines: drew %d bytes while waiting for the terminal", len(engines), len(v))
		}

		_, cmd := p.Update(tea.TerminalVersionMsg{Name: "Konsole 26.08.3"})
		if cmd == nil {
			t.Fatalf("%d engines: Konsole did not upgrade the profile", len(engines))
		}
		upgrade, ok := cmd().(tea.ColorProfileMsg)
		if !ok || upgrade.Profile != colorprofile.TrueColor {
			t.Fatalf("%d engines: upgrade sent %#v, want a truecolor ColorProfileMsg", len(engines), cmd())
		}
		if !p.probing() {
			t.Fatalf("%d engines: drawing resumed before the renderer switched to truecolor", len(engines))
		}
		p.Update(upgrade)
		if p.probing() || !p.nebula() {
			t.Fatalf("%d engines: after the upgrade probing=%v nebula=%v", len(engines), p.probing(), p.nebula())
		}
		if v := p.View().Content; !strings.Contains(v, "48;2;") {
			t.Fatalf("%d engines: the nebula did not draw in 24-bit colour", len(engines))
		}
		// The first wave's DA1 still comes in; it changes nothing.
		if _, cmd := p.Update(uv.PrimaryDeviceAttributesEvent{62, 1, 4}); cmd != nil || !p.nebula() || p.probing() {
			t.Fatalf("%d engines: the trailing DA1 disturbed the nebula", len(engines))
		}
	}
}

func TestProbeKnowsTrueColorTerminalsByName(t *testing.T) {
	for name, want := range map[string]bool{
		"Konsole 23.08.5":                  true,
		"VTE(8400)":                        true,
		"WezTerm 20260716-195552-76b606ec": true,
		"iTerm2 3.7.7":                     true,
		"kitty(0.50.0)":                    true,
		"ghostty 1.2.3":                    true,
		"foot(1.21.0)":                     true,
		"tmux 3.5a":                        false,
		"XTerm(398)":                       false,
		"":                                 false,
	} {
		if got := knownTrueColor(name); got != want {
			t.Errorf("knownTrueColor(%q) = %v, want %v", name, got, want)
		}
	}
}

// A terminal that answers XTVERSION under another name is asked its terminfo;
// RGB with a value (WezTerm's "8/8/8", VTE's "8") counts.
func TestProbeAsksTermcapOfOtherTerminals(t *testing.T) {
	p := sshPicker(t, []Engine{claudeFleet()}, nil)
	_, cmd := p.Update(tea.TerminalVersionMsg{Name: "Example 1.0"})
	want := ansi.RequestTermcap("RGB") + ansi.RequestTermcap("Tc") + ansi.RequestPrimaryDeviceAttributes
	if q := rawQuery(t, cmd); q != want {
		t.Fatalf("second wave %q, want %q", q, want)
	}
	p.Update(uv.PrimaryDeviceAttributesEvent{62}) // the first wave's DA1
	if !p.probing() {
		t.Fatal("the first wave's DA1 ended the probe before the terminfo answer")
	}
	deliver(t, p, tea.CapabilityMsg{Content: "RGB=8/8/8"})
	if p.probing() || !p.nebula() {
		t.Fatalf("RGB answer: probing=%v nebula=%v", p.probing(), p.nebula())
	}

	// Without a terminfo answer the second DA1 ends the probe with the cards.
	p = sshPicker(t, []Engine{claudeFleet()}, nil)
	p.Update(tea.TerminalVersionMsg{Name: "XTerm(398)"})
	p.Update(uv.PrimaryDeviceAttributesEvent{64})
	p.Update(uv.PrimaryDeviceAttributesEvent{64})
	if p.probing() || p.nebula() {
		t.Fatalf("no terminfo answer: probing=%v nebula=%v", p.probing(), p.nebula())
	}
	if v := p.View().Content; v == "" || strings.Contains(v, "48;2;") {
		t.Fatal("no terminfo answer: the cards did not draw in 256 colours")
	}
}

// A terminal that ignores XTVERSION answers DA1 only: one round trip, then
// the cards, and no DCS query ever goes out to it.
func TestProbeSilentTerminalGetsTheCardsAtOnce(t *testing.T) {
	p := sshPicker(t, []Engine{codexEngine(), claudeEngine()}, nil)
	if _, cmd := p.Update(uv.PrimaryDeviceAttributesEvent{62, 22}); cmd != nil {
		t.Fatal("a DA1 answer sent another query")
	}
	if p.probing() || p.nebula() {
		t.Fatalf("probing=%v nebula=%v after DA1 alone", p.probing(), p.nebula())
	}
	if v := p.View().Content; v == "" || strings.Contains(v, "48;2;") {
		t.Fatal("the cards did not draw in 256 colours")
	}
}

// The timeout ends the wait for a terminal that answers nothing; an answer
// that comes later still brings the nebula.
func TestProbeTimeoutAndLateAnswer(t *testing.T) {
	p := sshPicker(t, []Engine{claudeFleet()}, nil)
	p.Update(probeTimeoutMsg{})
	if p.probing() || p.View().Content == "" {
		t.Fatal("the timeout did not end the wait")
	}
	if _, cmd := p.Update(tea.TerminalVersionMsg{Name: "Example 1.0"}); cmd != nil {
		t.Fatal("a late unknown name started a second wave after the timeout")
	}
	deliver(t, p, tea.TerminalVersionMsg{Name: "VTE(8000)"})
	if p.probing() || !p.nebula() {
		t.Fatalf("late answer: probing=%v nebula=%v", p.probing(), p.nebula())
	}
}

// Once the terminal proved truecolor, Bubble Tea's start message (should it
// arrive late) cannot take the nebula away.
func TestProbeProvenTrueColorStays(t *testing.T) {
	p := sshPicker(t, []Engine{claudeFleet()}, nil)
	deliver(t, p, tea.TerminalVersionMsg{Name: "Konsole 26.08.3"})
	_, cmd := p.Update(tea.ColorProfileMsg{Profile: colorprofile.ANSI256})
	if cmd == nil {
		t.Fatal("a late 256-colour profile was accepted")
	}
	if msg, ok := cmd().(tea.ColorProfileMsg); !ok || msg.Profile != colorprofile.TrueColor {
		t.Fatalf("answered a late 256-colour profile with %#v", cmd())
	}
	if !p.nebula() {
		t.Fatal("a late 256-colour profile took the nebula away")
	}
}
