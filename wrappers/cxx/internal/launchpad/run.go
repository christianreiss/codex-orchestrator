package launchpad

import (
	"context"
	"errors"
	"io"
	"os"
	"strings"

	tea "charm.land/bubbletea/v2"
	"github.com/charmbracelet/colorprofile"

	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/config"
	engines "github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/engine"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/terminalui"
)

// ErrCancelled reports that the operator left the launchpad without choosing.
var ErrCancelled = errors.New("launchpad cancelled")

// Run shows the launchpad on out and returns the selection. It returns only
// after Bubble Tea has restored the terminal, so the caller can hand the TTY
// straight to the engine; a one-line receipt is left in scrollback.
func Run(ctx context.Context, in io.Reader, out io.Writer, engines []Engine, last *Selection, caps terminalui.Caps, defaults ...DefaultsAPI) (Selection, error) {
	if len(engines) == 0 {
		return Selection{}, errors.New("no engine is assigned to this host")
	}
	p := newPicker(engines, last, caps)
	ctx, cancel := context.WithCancel(ctx)
	defer cancel()
	p.context = ctx
	if len(defaults) > 0 {
		p.defaults = defaults[0]
	}
	// Detect the colour depth once and hand the same value to the picker and
	// to Bubble Tea: the picker's palette matches what the renderer really
	// emits, and the first sized frame is right.
	profile := terminalProfile(out, os.Environ())
	p.useProfile(profile)
	// Over SSH the environment hides truecolor (no COLORTERM): ask the
	// terminal itself (probe.go).
	p.startProbe(os.Getenv)
	final, err := tea.NewProgram(p, tea.WithContext(ctx), tea.WithInput(in), tea.WithOutput(out), tea.WithColorProfile(profile)).Run()
	if err != nil {
		return Selection{}, err
	}
	p = final.(*picker)
	if p.cancelled || p.result == nil {
		if notice := p.quitNotice(); notice != "" {
			terminalui.PrintNotice(out, caps, terminalui.Notice{Prefix: "cxx", Topic: terminalui.TopicSession, Tone: terminalui.ToneDim, Message: notice})
		}
		return Selection{}, ErrCancelled
	}
	terminalui.PrintNotice(out, caps, terminalui.Notice{Prefix: personaPrefix(p.result.Engine), Topic: terminalui.TopicSession, Tone: terminalui.ToneDim, Message: Receipt(*p.result, caps.UTF8)})
	return *p.result, nil
}

// Receipt is the scrollback line for a selection, e.g.
// "Claude → claude-opus-5-5 · high · new".
func Receipt(s Selection, utf8 bool) string {
	arrow, dot := " → ", " · "
	if !utf8 {
		arrow, dot = " -> ", " - "
	}
	parts := []string{modelName(s.Model)}
	if s.Effort != "" {
		parts = append(parts, s.Effort)
	}
	parts = append(parts, s.Mode.String())
	return config.EngineLabel(s.Engine) + arrow + strings.Join(parts, dot)
}

func personaPrefix(engine string) string {
	if d, ok := engines.Lookup(engine); ok {
		return d.Wrapper
	}
	return "cdx"
}

// Colour probes, replaceable in tests.
var (
	detectProfile = colorprofile.Detect
	tmuxProfile   = colorprofile.Tmux
)

// terminalProfile is Bubble Tea's colour detection plus one guard. Detect
// trusts COLORTERM=truecolor without asking tmux, but inside tmux the colours
// are re-encoded for the outer terminal, and without tmux's RGB (Tc) feature
// 24-bit colour collapses into the 256-colour cube and the exact design
// tokens are lost. So inside tmux, truecolor also needs tmux's word.
func terminalProfile(out io.Writer, env []string) colorprofile.Profile {
	return terminalui.TmuxTrueColorGuard(detectProfile(out, env), env, tmuxProfile)
}
