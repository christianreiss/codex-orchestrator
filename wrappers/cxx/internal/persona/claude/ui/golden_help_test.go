package ui

import (
	"bytes"
	"testing"

	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/goldentest"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/terminalui"
)

// The wrapper help is the command list users read first; phase 6 restyles it
// on purpose, so the exact text is pinned here (ANSI stripped).
func TestGoldenWrapperHelp(t *testing.T) {
	for name, caps := range map[string]Caps{
		"help_claude_card_80.golden":  wrapperHelpTestCaps(80, true, false),
		"help_claude_plain_64.golden": wrapperHelpTestCaps(64, false, false),
	} {
		var out bytes.Buffer
		PrintWrapperHelp(&out, caps)
		goldentest.Assert(t, name, terminalui.StripANSI(out.String()))
	}
}
