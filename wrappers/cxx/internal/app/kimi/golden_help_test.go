package kimi

import (
	"bytes"
	"strings"
	"testing"

	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/goldentest"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/terminalui"
)

// The wrapper help is the command list users read first; phase 6 restyles it
// on purpose, so the exact text is pinned here (ANSI stripped).
func TestGoldenWrapperHelp(t *testing.T) {
	glyphs := terminalui.BannerGlyphs{BoxTL: "╭", BoxTR: "╮", BoxBL: "╰", BoxBR: "╯", BoxH: "─", BoxV: "│"}
	for name, caps := range map[string]terminalui.Caps{
		"help_kimi_card_80.golden":  {IsTTY: true, UTF8: true, NoColor: true, Columns: 80, Theme: terminalui.ThemeOrange, BannerSym: glyphs},
		"help_kimi_plain_64.golden": {Columns: 64},
	} {
		var out bytes.Buffer
		PrintWrapperHelp(&out, caps)
		goldentest.Assert(t, name, terminalui.StripANSI(out.String()))
	}
}

// The first command a new user needs is signing in; it leads the command list
// so it is never missing from the help (FR-38).
func TestWrapperHelpListsSignInFirst(t *testing.T) {
	var out bytes.Buffer
	PrintWrapperHelp(&out, terminalui.Caps{Columns: 64})
	lines := strings.Split(terminalui.StripANSI(out.String()), "\n")
	for i, line := range lines {
		if strings.TrimSpace(line) == "Commands" {
			if i+1 >= len(lines) || strings.TrimSpace(lines[i+1]) != "login" {
				t.Fatalf("first command is not %q:\n%s", "login", out.String())
			}
			return
		}
	}
	t.Fatalf("no command list:\n%s", out.String())
}
