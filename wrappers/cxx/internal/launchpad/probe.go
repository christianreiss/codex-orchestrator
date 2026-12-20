package launchpad

import (
	"strings"
	"time"

	tea "charm.land/bubbletea/v2"
	"github.com/charmbracelet/colorprofile"
	uv "github.com/charmbracelet/ultraviolet"
	"github.com/charmbracelet/x/ansi"
)

// The terminal probe (docs/terminal-design.md §8). The nebula needs
// truecolor, and a terminal usually says so through COLORTERM. SSH forwards
// TERM but not COLORTERM, so a Konsole or GNOME Terminal at the far end of an
// ssh session looks like a plain 256-colour xterm and used to get the cards.
// The probe asks the terminal itself, over the TTY the keys come from:
//
//  1. XTVERSION names the emulator. A name on truecolorTerminals upgrades the
//     profile at once.
//  2. An emulator that answers XTVERSION under another name is asked
//     XTGETTCAP RGB and Tc; a valid answer to either upgrades the profile.
//
// Every wave ends with DA1, which every VT terminal answers in order, so a
// terminal that ignores the queries ends the probe within one round trip
// instead of a timeout. XTGETTCAP is a DCS string and goes only to a terminal
// that has already answered XTVERSION: Terminal.app, which mishandles DCS
// queries, does not answer XTVERSION. While the probe runs the launchpad
// draws nothing, so the cards never flash before the nebula; probeTimeout
// caps that wait for a terminal that answers nothing at all.

// probeTimeout is the longest the launchpad stays blank waiting for answers.
// A reply that comes later still upgrades the running launchpad.
const probeTimeout = 600 * time.Millisecond

// truecolorTerminals are XTVERSION name prefixes (lower case) of emulators
// that draw 24-bit colour exactly. Multiplexers are deliberately absent:
// tmux and screen answer for themselves, and inside tmux only its RGB/Tc
// feature counts (terminalui.TmuxTrueColorGuard). xterm is absent too: it
// takes 24-bit SGR but maps it to its palette unless TERM names a direct
// colour entry, which the environment check already reads.
var truecolorTerminals = []string{"konsole", "vte(", "wezterm", "iterm2", "kitty", "ghostty", "foot", "contour", "mintty"}

type probeStage int

const (
	// probeOff: no probe runs (none was needed, or it has ended).
	probeOff probeStage = iota
	// probeAsking: queries are out, the launchpad waits for their answers.
	probeAsking
	// probeUpgrading: an answer proved truecolor; the launchpad waits for
	// Bubble Tea's renderer to switch, so no frame goes out in 256 colours.
	probeUpgrading
)

// probeTimeoutMsg ends a probe that got no answer in time.
type probeTimeoutMsg struct{}

// startProbe arms the probe when asking can change the skin: the terminal
// could wear the nebula but the environment did not prove truecolor, and no
// multiplexer on this host (whose own word was read already) sits between.
func (p *picker) startProbe(getenv func(string) string) {
	if p.profile == colorprofile.TrueColor || !p.couldWearNebula() {
		return
	}
	if getenv("TMUX") != "" || getenv("STY") != "" {
		return
	}
	p.probe, p.probeFences, p.probeAsked = probeAsking, 1, true
}

// couldWearNebula is nebulaCapable without the colour depth.
func (p *picker) couldWearNebula() bool {
	return p.caps.IsTTY && p.caps.Palette.Reset != "" && !p.caps.NoColor && p.richCards()
}

// probing reports whether the launchpad holds its first frame for answers.
func (p *picker) probing() bool { return p.probe != probeOff }

// probeStart is Init's part: the first wave of queries and the timeout.
func (p *picker) probeStart() tea.Cmd {
	if p.probe != probeAsking {
		return nil
	}
	return tea.Batch(
		tea.Raw(ansi.RequestNameVersion+ansi.RequestPrimaryDeviceAttributes),
		tea.Tick(probeTimeout, func(time.Time) tea.Msg { return probeTimeoutMsg{} }),
	)
}

// probeUpdate handles the probe's messages; handled is false for any other.
func (p *picker) probeUpdate(msg tea.Msg) (cmd tea.Cmd, handled bool) {
	switch msg.(type) {
	case tea.TerminalVersionMsg, tea.CapabilityMsg, uv.PrimaryDeviceAttributesEvent, probeTimeoutMsg:
		if !p.probeAsked {
			return nil, true // only answers to the launchpad's own questions count
		}
	default:
		return nil, false
	}
	switch msg := msg.(type) {
	case tea.TerminalVersionMsg:
		if knownTrueColor(msg.Name) {
			return p.upgradeTrueColor(), true
		}
		if p.probe != probeAsking {
			return nil, true
		}
		// A modern terminal under another name: ask its terminfo.
		p.probeFences++
		return tea.Raw(ansi.RequestTermcap("RGB") + ansi.RequestTermcap("Tc") + ansi.RequestPrimaryDeviceAttributes), true
	case tea.CapabilityMsg:
		name, _, _ := strings.Cut(msg.Content, "=")
		if name == "RGB" || name == "Tc" {
			return p.upgradeTrueColor(), true
		}
		return nil, true
	case uv.PrimaryDeviceAttributesEvent:
		if p.probeFences > 0 {
			p.probeFences--
		}
		if p.probe == probeAsking && p.probeFences == 0 {
			p.probe = probeOff // asked everything, nothing proved truecolor
		}
		return nil, true
	case probeTimeoutMsg:
		if p.probe != probeOff {
			p.probe, p.probeFences = probeOff, 0
		}
		return nil, true
	}
	return nil, false
}

// upgradeTrueColor switches Bubble Tea's renderer and the picker to 24-bit
// colour. The ColorProfileMsg goes through Bubble Tea's event loop, which
// hands it to the renderer before Update sees it (useProfile).
func (p *picker) upgradeTrueColor() tea.Cmd {
	if p.profile == colorprofile.TrueColor {
		return nil
	}
	p.trueColorProven = true
	if p.probe == probeAsking {
		p.probe = probeUpgrading
	}
	return trueColorCmd
}

// trueColorCmd hands Bubble Tea a truecolor profile.
func trueColorCmd() tea.Msg { return tea.ColorProfileMsg{Profile: colorprofile.TrueColor} }

// profileUpdate is Update's part for a ColorProfileMsg. Once the terminal
// has proved truecolor, a lesser profile (Bubble Tea's own start message,
// should it arrive late) is answered with truecolor again instead of taking
// the nebula away. reverted reports that case: Update then does nothing else.
func (p *picker) profileUpdate(profile colorprofile.Profile) (cmd tea.Cmd, reverted bool) {
	if p.trueColorProven && profile != colorprofile.TrueColor {
		return trueColorCmd, true
	}
	if profile == colorprofile.TrueColor {
		p.probe = probeOff
	}
	return nil, false
}

// knownTrueColor reports whether an XTVERSION name is a truecolor emulator.
func knownTrueColor(name string) bool {
	name = strings.ToLower(strings.TrimSpace(name))
	for _, prefix := range truecolorTerminals {
		if strings.HasPrefix(name, prefix) {
			return true
		}
	}
	return false
}
