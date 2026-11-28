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
