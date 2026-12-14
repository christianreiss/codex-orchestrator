package terminalui

import (
	"bytes"
	"fmt"
	"strings"
	"testing"
	"time"

	"github.com/charmbracelet/colorprofile"

	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/goldentest"
)

// Golden screens for phase 6 of the overhaul: whatever restyles the terminal
// output must change these files on purpose. Plain files are ANSI-stripped;
// the .rich files keep the escapes (shown as <ESC>) for one colour proof.

// goldenCaps is a deterministic capable terminal: truecolor, UTF-8, orange or
// per-engine theme, regardless of the machine running the tests.
func goldenCaps(columns int, colour bool) Caps {
	caps := Caps{
		IsTTY: true, UTF8: true, Columns: columns, Theme: ThemeOrange, NoColor: !colour,
		BannerSym: BannerGlyphs{
			Fill: "█", Empty: "░",
			BoxTL: "╭", BoxTR: "╮", BoxBL: "╰", BoxBR: "╯", BoxH: "─", BoxV: "│",
			BarFill: "━", BarEmpty: "─",
			DotOK: "●", DotWarn: "●", DotFail: "●", DotUp: "↑",
			IconOK: "✓", IconWarn: "!", IconFail: "×",
		},
	}
	if colour {
		caps.Palette = richPalette(colorprofile.TrueColor)
		caps.TrueColor = true
	}
	return caps
}

func render(f func(*bytes.Buffer)) string {
	var b bytes.Buffer
	f(&b)
	return b.String()
}

func goldenDoctor(failing bool) DoctorReport {
	r := DoctorReport{
		Engine: "cdx", When: time.Date(2026, 9, 7, 12, 0, 0, 0, time.UTC),
		Rows: []DoctorRow{
			{Label: "config", Tone: ToneOK, Value: "signature verified; engine codex"},
			{Label: "client", Tone: ToneOK, Value: "codex 0.144.1"},
			{Label: "api", Tone: ToneOK, Value: "reachable in 42ms"},
			{Label: "settings", Tone: ToneWarn, Value: "local settings changed since the last fleet sync"},
		},
		Hints:  []string{"Run `cdx sync` to apply the managed settings, then retry `cdx doctor`."},
		Result: DoctorRow{Label: "result", Tone: ToneWarn, Value: "One check needs attention; authentication is usable."},
	}
	if failing {
		r.Rows = append(r.Rows,
			DoctorRow{Label: "auth", Tone: ToneFail, Value: "credentials rejected by the server"},
			DoctorRow{Label: "cron", Tone: ToneFail, Value: "no shared cxx schedule installed"})
		r.Hints = append(r.Hints, "Run `cdx auth-upload` once the server is reachable.")
		r.Result = DoctorRow{Label: "result", Tone: ToneFail, Value: "2 checks failed; the launch will not start."}
	}
	return r
}

func TestGoldenDoctor(t *testing.T) {
	for _, tc := range []struct {
		name    string
		caps    Caps
		failing bool
		rich    bool
	}{
		{"doctor_card_80.golden", goldenCaps(80, true), false, false},
		{"doctor_fail_card_60.golden", goldenCaps(60, true), true, false},
		{"doctor_fail_card_80.rich.golden", goldenCaps(80, true), true, true},
		{"doctor_ascii.golden", Caps{Columns: 80}, true, false},
	} {
		got := render(func(b *bytes.Buffer) { PrintDoctor(b, tc.caps, goldenDoctor(tc.failing)) })
		if tc.rich {
			got = goldentest.Escapes(got)
		} else {
			got = StripANSI(got)
		}
		goldentest.Assert(t, tc.name, got)
	}
}

func goldenScreen(prefix, engine string, red bool) ScreenInput {
	in := ScreenInput{
		Prefix: prefix, EngineName: engine, WrapperVersion: "0.8.0", EngineVersion: "0.144.1",
		HostFQDN: "ws01.example.net", Model: "gpt-6-astra", Effort: "high", APICalls: 1284,
		Dots: []HealthDot{
			{Name: "api", Tone: ToneOK}, {Name: "auth", Tone: ToneOK},
			{Name: "agents", Tone: ToneOK, Updated: true}, {Name: "config", Tone: ToneOK}, {Name: "skills", Tone: ToneOK},
		},
		QuotaRows: []QuotaRow{
			{Label: "5h", Used: 32, ResetAfter: 2*time.Hour + 18*time.Minute, WindowDuration: 5 * time.Hour},
			{Label: "weekly", Used: 64, ResetAfter: 84 * time.Hour, WindowDuration: 168 * time.Hour},
		},
		SessionRows: []SessionRow{{Label: "local procs", Count: 1}, {Label: "hosts 30m", Count: 8}},
		ResultLabel: "Managed state is current. Ready to launch.", ResultTone: ToneOK,
	}
	if red {
		// Blocked as it happens: the sign-in failed and every account of the
		// pool is at its limit. The config sync that failed retries by
		// itself, so it stays information beside them.
		in.Dots[1].Tone = ToneFail
		in.Dots[3].Tone, in.Dots[3].Note = ToneDim, RetriesNote
		in.NeedsYou = []NeedItem{SignInNeed(prefix)}
		in.QuotaRows[0].Used = 100
		in.QuotaBlock = "Every account in the pool has reached its 5h limit."
		short, weekly := 100, 97
		in.QuotaAccounts = []QuotaAccount{
			{ID: 1, Label: "ada", Short: &short, Weekly: &weekly, Bound: true, Note: "in use", NoteTone: ToneWarn},
			{ID: 2, Label: "grace", Note: "unverified", NoteTone: ToneWarn},
		}
		in.ResultLabel, in.ResultTone = "", ToneOK
	}
	return in
}

func TestGoldenBootCard(t *testing.T) {
	for _, tc := range []struct {
		name           string
		caps           Caps
		prefix, engine string
		red, rich      bool
	}{
		{"boot_codex_80.golden", goldenCaps(80, true), "cdx", "codex", false, false},
		{"boot_codex_60.golden", goldenCaps(60, true), "cdx", "codex", false, false},
		{"boot_claude_red_80.golden", goldenCaps(80, true), "clx", "claude", true, false},
		{"boot_claude_80.rich.golden", goldenCaps(80, true), "clx", "claude", false, true},
		{"boot_grok_red_100.golden", goldenCaps(100, true), "cgx", "grok", true, false},
	} {
		got := render(func(b *bytes.Buffer) { printBootScreen(b, goldenScreen(tc.prefix, tc.engine, tc.red), tc.caps) })
		if tc.rich {
			got = goldentest.Escapes(got)
		} else {
			got = StripANSI(got)
		}
		goldentest.Assert(t, tc.name, got)
	}
}

func TestGoldenMinimalScreen(t *testing.T) {
	for _, tc := range []struct {
		name           string
		prefix, engine string
		red            bool
	}{
		{"minimal_codex.golden", "cdx", "codex", false},
		{"minimal_kimi_red.golden", "ckx", "kimi", true},
	} {
		in := goldenScreen(tc.prefix, tc.engine, tc.red)
		got := render(func(b *bytes.Buffer) { PrintMinimalScreen(b, in) })
		goldentest.Assert(t, tc.name, got)
	}
}

func TestGoldenWrapperHelp(t *testing.T) {
	commands := []HelpItem{
		{Usage: "cdx [run] [args...]", Description: "Sync managed state, then launch Codex."},
		{Usage: "cdx status", Description: "Show health, quota and the account pool."},
		{Usage: "cdx accounts [list|add|use]", Description: "List the account pool, enrol an account or choose the next launch."},
	}
	flags := []HelpItem{
		{Usage: "--wrapper-help", Description: "Show wrapper commands and flags."},
		{Usage: "--minimal", Description: "Portable output: no colour, no boxes."},
	}
	for _, tc := range []struct {
		name string
		caps Caps
	}{
		{"help_card_80.golden", goldenCaps(80, true)},
		{"help_card_60.golden", goldenCaps(60, true)},
		{"help_plain.golden", Caps{Columns: 60}},
	} {
		got := render(func(b *bytes.Buffer) { PrintWrapperHelp(b, tc.caps, "cdx", "Codex", commands, flags) })
		goldentest.Assert(t, tc.name, StripANSI(got))
	}
}

// verdictFirstEnforced makes the verdict-first contract fail instead of skip:
// the card opens with its verdict word and the first next step within three
// lines (docs/terminal-design.md, criterion 1 of the phase 6 review).
const verdictFirstEnforced = true

// assertVerdictFirst checks that the verdict word and the first next step
// both appear within the first three lines of the card. It returns the
// 1-based lines where each was found (0 when absent).
func assertVerdictFirst(t *testing.T, card, verdict, nextStep string) (verdictLine, stepLine int) {
	t.Helper()
	for i, line := range strings.Split(card, "\n") {
		if verdictLine == 0 && strings.Contains(strings.ToLower(line), strings.ToLower(verdict)) {
			verdictLine = i + 1
		}
		if stepLine == 0 && strings.Contains(line, nextStep) {
			stepLine = i + 1
		}
	}
	if verdictLine < 1 || verdictLine > 3 || stepLine < 1 || stepLine > 3 {
		msg := fmt.Sprintf("verdict %q at line %d, first next step %q at line %d; both must be within lines 1-3", verdict, verdictLine, nextStep, stepLine)
		if verdictFirstEnforced {
			t.Fatal(msg)
		}
		t.Skip("verdict-first not yet true: " + msg)
	}
	return verdictLine, stepLine
}

func TestGoldenBootCardVerdictFirst(t *testing.T) {
	warn := goldenScreen("cdx", "codex", false)
	warn.Dots[1].Tone = ToneWarn
	warn.NeedsYou = []NeedItem{AccessRequestNeed(warn.HostFQDN)}
	for _, tc := range []struct {
		name    string
		in      ScreenInput
		verdict string
	}{
		{"ready", goldenScreen("cdx", "codex", false), "Ready"},
		{"attention", warn, "Needs attention"},
		{"blocked", goldenScreen("clx", "claude", true), "Blocked"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			card := StripANSI(render(func(b *bytes.Buffer) { printBootScreen(b, tc.in, goldenCaps(80, true)) }))
			step := tc.in.ResultLabel
			if _, needs := Verdict(tc.in); len(needs) > 0 {
				step = "1. "
			}
			assertVerdictFirst(t, card, tc.verdict, step)
		})
	}
}
