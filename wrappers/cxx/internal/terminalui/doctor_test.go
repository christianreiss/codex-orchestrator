package terminalui

import (
	"bytes"
	"strings"
	"testing"
	"time"
)

func TestPrintDoctorRichCardIsResponsiveAndSanitized(t *testing.T) {
	caps := doctorRendererCaps(48)
	report := doctorRendererReport("cdx")

	var buf bytes.Buffer
	PrintDoctor(&buf, caps, report)
	out := buf.String()
	plain := StripANSI(out)

	for _, want := range []string{"CDX", "DOCTOR", "Checks", "Guidance", "1 check failed", "✓", "!", "×"} {
		if !strings.Contains(plain, want) {
			t.Fatalf("doctor card missing %q:\n%s", want, plain)
		}
	}
	if strings.Contains(out, "\x1b[99m") || !strings.Contains(plain, "reachable owned value") {
		t.Fatalf("dynamic terminal controls were not sanitized:\n%q", out)
	}
	if strings.Index(plain, "1 check failed") > strings.Index(plain, "Checks") {
		t.Fatal("actionable verdict must precede diagnostic details")
	}
	assertDoctorLinesFit(t, out, caps.Columns)
}

func TestPrintDoctorPlainModesUseExplicitStatusWords(t *testing.T) {
	for _, tc := range []struct {
		name string
		caps Caps
	}{
		{name: "redirected", caps: doctorRendererCaps(38)},
		{name: "dumb", caps: doctorRendererCaps(38)},
	} {
		t.Run(tc.name, func(t *testing.T) {
			caps := tc.caps
			if tc.name == "redirected" {
				caps.IsTTY = false
			} else {
				caps.Dumb = true
			}

			var buf bytes.Buffer
			PrintDoctor(&buf, caps, doctorRendererReport("cdx"))
			out := buf.String()
			for _, want := range []string{"CDX DOCTOR", "OK", "WARN", "FAIL", "Checks", "Guidance"} {
				if !strings.Contains(out, want) {
					t.Fatalf("plain doctor report missing %q:\n%s", want, out)
				}
			}
			if strings.Contains(out, "\x1b[") || strings.ContainsAny(out, "✓×") {
				t.Fatalf("plain doctor report contains terminal decoration:\n%q", out)
			}
			assertDoctorLinesFit(t, out, caps.Columns)
		})
	}
}

func TestPrintDoctorTinyTTYNeverExceedsDetectedWidth(t *testing.T) {
	caps := doctorRendererCaps(7)
	var buf bytes.Buffer

	PrintDoctor(&buf, caps, doctorRendererReport("cdx"))

	assertDoctorLinesFit(t, buf.String(), caps.Columns)
}

func doctorRendererReport(engine string) DoctorReport {
	return DoctorReport{
		Engine: engine,
		When:   time.Date(2026, time.July, 15, 9, 7, 0, 0, time.UTC),
		Rows: []DoctorRow{
			{Label: "Deps", Tone: ToneOK, Value: "available: curl"},
			{Label: "Config", Tone: ToneWarn, Value: "local settings changed since the last fleet sync", Hint: "Run `cdx sync` to apply the managed settings."},
			{Label: "API", Tone: ToneFail, Value: "reachable\x1b[99m\nowned\tvalue"},
		},
		Hints:  []string{"Reconnect, then run the doctor again to verify the repaired state."},
		Result: DoctorRow{Label: "Result", Tone: ToneFail, Value: "1 check failed"},
	}
}

func doctorRendererCaps(columns int) Caps {
	return Caps{
		IsTTY:   true,
		UTF8:    true,
		Columns: columns,
		Theme:   ThemeCodex,
		Palette: Palette{
			Bold:   "\x1b[1m",
			Dim:    "\x1b[2m",
			Reset:  "\x1b[0m",
			Green:  "\x1b[32m",
			Yellow: "\x1b[33m",
			Orange: "\x1b[38;5;208m",
			Red:    "\x1b[31m",
			OK:     "\x1b[32m",
			Warn:   "\x1b[38;5;208m",
			Fail:   "\x1b[31m",
		},
		BannerSym: BannerGlyphs{
			BoxTL: "╭", BoxTR: "╮", BoxBL: "╰", BoxBR: "╯", BoxH: "─", BoxV: "│",
		},
	}
}

func assertDoctorLinesFit(t *testing.T, output string, columns int) {
	t.Helper()
	for i, line := range strings.Split(strings.TrimSuffix(output, "\n"), "\n") {
		if got := VisibleWidth(line); got > columns {
			t.Fatalf("line %d is %d columns wide, cap is %d: %q", i+1, got, columns, line)
		}
	}
}

// D-R6: a check the operator cannot act on is muted information, a "!" row has
// a Guidance step, and the card reads like the launch card: sentence-case
// names, the verdict word at the right of the title line, no backticks.
func TestDoctorCardReadsLikeTheLaunchCard(t *testing.T) {
	caps := doctorRendererCaps(80)
	render := func(r DoctorReport) []string {
		var buf bytes.Buffer
		PrintDoctor(&buf, caps, r)
		return strings.Split(StripANSI(buf.String()), "\n")
	}
	self := DoctorReport{Engine: "cdx", Rows: []DoctorRow{
		{Label: "Deps", Tone: ToneOK, Value: "available: curl"},
		{Label: "Config", Tone: ToneWarn, Value: "no config.toml (will sync from server)"},
	}, Result: DoctorRow{Label: "Result", Tone: ToneOK, Value: "All checks passed."}}
	lines := strings.Join(render(self), "\n")
	if strings.Contains(lines, "! Config") || !strings.Contains(lines, "· Config") || strings.Contains(lines, "Guidance") || strings.Contains(lines, "warning") {
		t.Fatalf("a check without an operator step must be a muted note, not a warning:\n%s", lines)
	}
	if !strings.Contains(strings.Split(lines, "\n")[1], "✓ Ready") {
		t.Fatalf("the verdict word belongs at the right of the title line:\n%s", lines)
	}

	acts := self
	acts.Rows = append([]DoctorRow(nil), self.Rows...)
	acts.Rows[1].Hint = "Run `cdx sync` to apply the managed settings."
	acts.Result = DoctorRow{Label: "Result", Tone: ToneWarn, Value: "One check needs attention."}
	lines = strings.Join(render(acts), "\n")
	if !strings.Contains(lines, "! Config") || !strings.Contains(lines, "Run cdx sync to apply") || strings.Contains(lines, "`") {
		t.Fatalf("a warning with a step keeps the mark, and commands carry no backticks:\n%s", lines)
	}
	if !strings.Contains(strings.Split(lines, "\n")[1], "Needs attention") || strings.Contains(lines, "CONFIG") {
		t.Fatalf("title verdict or check-name case:\n%s", lines)
	}
}

// T-5, T-6: the portable report is sentence case, puts the verdict right
// under its header (as the compact launch output does), and names the zone
// of the check time, here and on the card.
func TestDoctorASCIIPutsTheVerdictFirstAndNamesTheZone(t *testing.T) {
	report := DoctorReport{
		Engine: "cdx", When: time.Date(2026, 9, 7, 12, 0, 0, 0, time.UTC),
		Rows:   []DoctorRow{{Label: "Config", Tone: ToneOK, Value: "ok"}, {Label: "API", Tone: ToneFail, Value: "unreachable"}},
		Hints:  []string{"Check the network."},
		Result: DoctorRow{Label: "result", Tone: ToneFail, Value: "1 check failed"},
	}
	var buf bytes.Buffer
	PrintDoctor(&buf, Caps{Columns: 80}, report)
	lines := strings.Split(strings.TrimSpace(buf.String()), "\n")
	if lines[0] != "CDX DOCTOR | 2026-09-07 12:00 UTC" {
		t.Fatalf("header = %q", lines[0])
	}
	if !strings.HasPrefix(lines[1], "FAIL Result ") || lines[2] != "Checks" {
		t.Fatalf("verdict is not first:\n%s", buf.String())
	}
	for _, shout := range []string{"CHECKS", "GUIDANCE", "VERDICT", "CONFIG", "RESULT"} {
		if strings.Contains(buf.String(), shout) {
			t.Fatalf("upper-case %q in the portable report:\n%s", shout, buf.String())
		}
	}
	buf.Reset()
	PrintDoctor(&buf, goldenCaps(80, false), report)
	if !strings.Contains(buf.String(), "checked 2026-09-07 12:00 UTC") {
		t.Fatalf("card check time has no zone:\n%s", buf.String())
	}
}

// T-1: report-level Guidance does not make every warning a warning. A "!"
// row has its own step; the others are muted and not counted, in the card
// and in the portable report.
func TestDoctorWarnsOnlyWithItsOwnStep(t *testing.T) {
	report := DoctorReport{Engine: "cdx", When: time.Date(2026, 9, 7, 12, 0, 0, 0, time.UTC), Rows: []DoctorRow{
		{Label: "Client", Tone: ToneWarn, Value: "codex 0.144.1; older than the fleet target 0.145.0"},
		{Label: "Settings", Tone: ToneWarn, Value: "local settings changed since the last fleet sync"},
		{Label: "Cron", Tone: ToneWarn, Value: "not installed", Hint: "Run `cdx cron install` to install the shared maintenance schedule."},
		{Label: "Auth", Tone: ToneFail, Value: "credentials rejected by the server"},
	}, Hints: []string{"Run `cdx auth-upload` once the server is reachable."},
		Result: DoctorRow{Label: "Result", Tone: ToneFail, Value: "1 check failed"}}
	var buf bytes.Buffer
	PrintDoctor(&buf, doctorRendererCaps(80), report)
	card := StripANSI(buf.String())
	for _, want := range []string{"· Client", "· Settings", "! Cron", "1 warning", "1 failed"} {
		if !strings.Contains(card, want) {
			t.Fatalf("card lacks %q:\n%s", want, card)
		}
	}
	if strings.Contains(card, "! Client") || strings.Contains(card, "! Settings") || strings.Contains(card, "warnings") {
		t.Fatalf("a warning without its own step is counted or marked:\n%s", card)
	}
	buf.Reset()
	PrintDoctor(&buf, Caps{Columns: 100}, report)
	plain := buf.String()
	if !strings.Contains(plain, "INFO Client") || !strings.Contains(plain, "INFO Settings") || !strings.Contains(plain, "WARN Cron") {
		t.Fatalf("portable report status words:\n%s", plain)
	}
	if DoctorTone(report.Rows[0]) != ToneDim || DoctorTone(report.Rows[2]) != ToneWarn || DoctorTone(report.Rows[3]) != ToneFail {
		t.Fatal("DoctorTone does not read a warning by its own step")
	}
}
