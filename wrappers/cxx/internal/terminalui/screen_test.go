package terminalui

import (
	"bytes"
	"strings"
	"testing"
)

func TestQuotaNoteIsNeutralInRichAndMinimalScreens(t *testing.T) {
	for _, rich := range []bool{true, false} {
		t.Run(map[bool]string{true: "rich", false: "minimal"}[rich], func(t *testing.T) {
			in := ScreenInput{Prefix: "cgx", EngineName: "grok", Model: "grok-4.6", Effort: "high", QuotaNote: "Subscription quota usage is unavailable.", ResultTone: ToneOK, ResultLabel: "Ready."}
			var buf bytes.Buffer
			caps := screenCaps(80)
			caps.IsTTY = rich
			printBootScreen(&buf, in, caps)
			out := StripANSI(buf.String())
			if !strings.Contains(out, in.QuotaNote) || !strings.Contains(out, "grok-4.6/high") {
				t.Fatalf("missing neutral quota context: %s", out)
			}
			for _, incorrect := range []string{"0%", "ATTENTION", "warning |", "blocked |"} {
				if strings.Contains(out, incorrect) {
					t.Fatalf("unavailable quota became %q: %s", incorrect, out)
				}
			}
			if rich {
				assertScreenLinesFit(t, out, caps.Columns)
			}
		})
	}
}

func TestAbsentQuotaNotePreservesExistingEngineOutput(t *testing.T) {
	for _, engine := range []string{"codex", "claude"} {
		var buf bytes.Buffer
		PrintMinimalScreen(&buf, ScreenInput{EngineName: engine, ResultLabel: "Ready."})
		if strings.Contains(buf.String(), "quota |") {
			t.Fatalf("introduced quota section for %s: %s", engine, buf.String())
		}
	}
}

func TestQuotaPaceRendersRichAndMinimalAndIsAbsentWithoutIt(t *testing.T) {
	base := ScreenInput{Prefix: "clx", EngineName: "claude", Model: "opus", QuotaNote: "Account pool: 2 accounts.", ResultTone: ToneOK, ResultLabel: "Ready."}
	pace := base
	pace.QuotaPace = PaceNote{Verdict: "hot", Line: "Too hot at 3.5/h: dry in 2 d 17 h; stay below 2.7/h"}
	for _, rich := range []bool{true, false} {
		caps := screenCaps(80)
		caps.IsTTY = rich
		var without, with bytes.Buffer
		printBootScreen(&without, base, caps)
		printBootScreen(&with, pace, caps)
		out, plain := StripANSI(with.String()), StripANSI(without.String())
		if strings.Contains(strings.ToLower(plain), "pace") {
			t.Fatalf("rich=%v: card without pace mentions it: %s", rich, plain)
		}
		want := map[bool]string{true: "Pace: Too hot at 3.5/h: dry in 2 d 17 h; stay below 2.7/h", false: "pace | verdict=hot | Too hot at 3.5/h"}[rich]
		if !strings.Contains(strings.Join(strings.Fields(out), " "), strings.Join(strings.Fields(want), " ")) {
			t.Fatalf("rich=%v: missing %q:\n%s", rich, want, out)
		}
		if rich {
			assertScreenLinesFit(t, out, caps.Columns)
			if strings.Index(out, "Account pool") > strings.Index(out, "Pace:") {
				t.Fatalf("pace must follow the note:\n%s", out)
			}
		}
	}
	// A pace alone opens the quota section too.
	var buf bytes.Buffer
	caps := screenCaps(80)
	caps.IsTTY = false
	printBootScreen(&buf, ScreenInput{EngineName: "claude", QuotaPace: PaceNote{Line: "On course"}, ResultLabel: "Ready."}, caps)
	if !strings.Contains(buf.String(), "pace | On course") {
		t.Fatalf("pace without verdict: %s", buf.String())
	}
}

// Minimal and redirected output is one record per physical line: a record is
// never wrapped, so grep and log parsers always see it whole (FR-40). A dumb
// terminal that is a real display still wraps, with indented continuations.
func TestMinimalRecordsAreNeverWrapped(t *testing.T) {
	in := goldenScreen("clx", "claude", true)
	in.ResultLabel, in.ResultTone = strings.Repeat("the result keeps going ", 8)+"until it ends.", ToneFail
	var out bytes.Buffer
	printMinimalScreen(&out, in, MinimalCaps(Caps{IsTTY: true, UTF8: true, Columns: 40}))
	keys := []string{"clx |", "result |", "needs_you |", "health |", "quota |", "account |", "activity |", "blocked |", "result |"}
	for _, line := range strings.Split(strings.TrimSuffix(out.String(), "\n"), "\n") {
		ok := false
		for _, k := range keys {
			ok = ok || strings.HasPrefix(line, k)
		}
		if !ok {
			t.Fatalf("line is not a whole record: %q\n%s", line, out.String())
		}
	}
	if !strings.Contains(out.String(), "until it ends") {
		t.Fatalf("result record was cut:\n%s", out.String())
	}

	out.Reset()
	printMinimalScreen(&out, in, Caps{IsTTY: true, Dumb: true, Columns: 40})
	for i, line := range strings.Split(strings.TrimSuffix(out.String(), "\n"), "\n") {
		if VisibleWidth(line) > 40 {
			t.Fatalf("dumb terminal line %d exceeds 40 columns: %q", i, line)
		}
		if !strings.Contains(line, "|") && !strings.HasPrefix(line, "  ") {
			t.Fatalf("dumb terminal continuation is not indented: %q\n%s", line, out.String())
		}
	}
}

// A path the user is told to repair is printed whole after the card, never
// ellipsized or split inside the frame (FR-11).
func TestActionPathIsPrintedWholeAfterTheCard(t *testing.T) {
	path := "/home/someone/" + strings.Repeat("deeply-nested-directory/", 6) + "clx.json"
	in := ScreenInput{Prefix: "clx", EngineName: "claude", Dots: []HealthDot{{Name: "config", Tone: ToneFail}},
		ResultLabel: "config=unreadable. Reinstall or repair the signed wrapper config, then run `clx status` again.",
		ResultTone:  ToneFail, ActionPath: path}

	var rich bytes.Buffer
	printBootScreen(&rich, in, goldenCaps(80, true))
	lines := strings.Split(strings.TrimSuffix(StripANSI(rich.String()), "\n"), "\n")
	if got := lines[len(lines)-1]; got != "Path: "+path {
		t.Fatalf("last line = %q, want the whole path after the card:\n%s", got, StripANSI(rich.String()))
	}

	var plain bytes.Buffer
	printMinimalScreen(&plain, in, MinimalCaps(goldenCaps(40, false)))
	if !strings.Contains(plain.String(), "\npath | "+path+"\n") {
		t.Fatalf("minimal output lost the whole path:\n%s", plain.String())
	}
}

// T-3: the near-limit sentence repeats what the quota row shows (86 %, reset
// 2h 18m), so the card leaves it to the row; compact output keeps it as a
// notice record.
func TestHotQuotaSentenceIsLeftToTheRow(t *testing.T) {
	in := goldenScreen("cdx", "codex", false)
	in.QuotaRows[0].Used = 86
	in.QuotaHot = "5-hour quota high (86% used; resets in 2h 18m)"
	card := StripANSI(render(func(b *bytes.Buffer) { printBootScreen(b, in, goldenCaps(80, true)) }))
	if strings.Contains(card, "quota high") || !strings.Contains(card, "86%") {
		t.Fatalf("card repeats the row:\n%s", card)
	}
	var minimal bytes.Buffer
	PrintMinimalScreen(&minimal, in)
	if !strings.Contains(minimal.String(), "notice | 5-hour quota high (86% used; resets in 2h 18m)") || !strings.Contains(minimal.String(), "status=ready") {
		t.Fatalf("compact output lost the notice:\n%s", minimal.String())
	}
	if got := QuotaNotice(in.QuotaHot, "Daily quota usage unavailable"); got != "5-hour quota high (86% used; resets in 2h 18m); Daily quota usage unavailable" {
		t.Fatalf("headless notice = %q", got)
	}
}
