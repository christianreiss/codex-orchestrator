package grok

import (
	"bytes"
	"testing"

	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/goldentest"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/terminalui"
)

// The wrapper help is the command list users read first; phase 6 restyles it
// on purpose, so the exact text is pinned here (ANSI stripped).
func TestGoldenWrapperHelp(t *testing.T) {
	glyphs := terminalui.BannerGlyphs{BoxTL: "╭", BoxTR: "╮", BoxBL: "╰", BoxBR: "╯", BoxH: "─", BoxV: "│"}
	for name, caps := range map[string]terminalui.Caps{
		"help_grok_card_80.golden":  {IsTTY: true, UTF8: true, NoColor: true, Columns: 80, Theme: terminalui.ThemeOrange, BannerSym: glyphs},
		"help_grok_plain_64.golden": {Columns: 64},
	} {
		var out bytes.Buffer
		PrintWrapperHelp(&out, caps)
		goldentest.Assert(t, name, terminalui.StripANSI(out.String()))
	}
}
