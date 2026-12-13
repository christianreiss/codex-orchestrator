package terminalui

import (
	"bytes"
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
			DotOK: "●", DotWarn: "●", DotFail: "●", DotUp: "⬆",
			IconOK: "✅", IconWarn: "⚠", IconFail: "⛔", IconSpark: "⚡",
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
			{Name: "api", Tone: ToneOK}, {Name: "auth", Tone: ToneOK}, {Name: "runner", Tone: ToneOK},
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
		in.Dots[0].Tone, in.Dots[1].Tone, in.Dots[4].Tone = ToneFail, ToneFail, ToneWarn
		in.QuotaRows[0].Used = 100
		in.QuotaBlock = "Every account in the pool has reached its 5h limit."
		short, weekly := 100, 97
		in.QuotaAccounts = []QuotaAccount{
			{ID: 1, Label: "ada", Short: &short, Weekly: &weekly, Bound: true, Note: "in use", NoteTone: ToneWarn},
			{ID: 2, Label: "grace", Note: "unverified", NoteTone: ToneWarn},
		}
		in.ResultLabel, in.ResultTone = "Authentication was rejected. Restore credentials before launching.", ToneFail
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
