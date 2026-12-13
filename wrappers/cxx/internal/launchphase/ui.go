package launchphase

import (
	"errors"
	"fmt"

	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/config"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/terminalui"
)

// presentedError marks a failure the launch card already rendered.
type presentedError struct{ err error }

func (e *presentedError) Error() string { return e.err.Error() }
func (e *presentedError) Unwrap() error { return e.err }

// MarkPresented marks err as rendered by the launch card unless the boot
// card was skipped (and so rendered nothing).
func MarkPresented(err error, skipBoot bool) error {
	if err != nil && !skipBoot {
		return &presentedError{err: err}
	}
	return err
}

// ErrorWasPresented tells the command dispatcher that the responsive card
// already rendered this failure and a second raw line would be duplicate noise.
func ErrorWasPresented(err error) bool {
	var target *presentedError
	return errors.As(err, &target)
}

// PortalInvocationKind is the agent portal's name for the launch kind.
func PortalInvocationKind(headless bool) string {
	if headless {
		return "execute"
	}
	return "interactive"
}

// PortalExit is the agent portal's final state and summary for a launch.
func PortalExit(exitCode int, runErr error) (string, string) {
	if exitCode == 0 && runErr == nil {
		return "completed", "Agent completed"
	}
	return "failed", fmt.Sprintf("Agent exited with code %d", exitCode)
}

// FooterCaps is the exit footer's terminal capabilities.
func FooterCaps(caps terminalui.Caps, minimal bool) terminalui.Caps {
	if minimal {
		return terminalui.MinimalCaps(caps)
	}
	return caps
}

// MarkOfflineHealth turns the api and auth health dots to a warning.
func MarkOfflineHealth(dots []terminalui.HealthDot) {
	for i := range dots {
		if dots[i].Name == "api" || dots[i].Name == "auth" {
			dots[i].Tone = terminalui.ToneWarn
		}
	}
}

// SafeText cleans server-provided text for one terminal line; portable output
// drops every styling byte.
func SafeText(value string, portable bool) string {
	if portable {
		return terminalui.PlainInline(value)
	}
	return terminalui.CleanInline(value)
}

// ThemeFromConfig is the operator's console theme hint, or "".
func ThemeFromConfig(cfg *config.Config) string {
	if cfg == nil || cfg.EngineOptions.AdminThemeHint == nil {
		return ""
	}
	return *cfg.EngineOptions.AdminThemeHint
}
