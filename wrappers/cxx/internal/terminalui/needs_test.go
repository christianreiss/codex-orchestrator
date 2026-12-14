package terminalui

import (
	"bytes"
	"regexp"
	"strings"
	"testing"
)

// compactRecord is the rule scripts/check-terminal-ui.py enforces: a compact
// record is "<key> | ..." with a lowercase key of one or two words.
var compactRecord = regexp.MustCompile(`^[a-z][a-z0-9_]*( [a-z0-9_]+)? \| `)

func richCard(in ScreenInput, columns int) string {
	var b bytes.Buffer
	printBootScreen(&b, in, goldenCaps(columns, true))
	return StripANSI(b.String())
}

func TestNeedsYouListsTheFirstFixFirst(t *testing.T) {
	in := ScreenInput{Prefix: "clx", EngineName: "claude", ResultTone: ToneFail, ResultLabel: "Authentication was rejected. Restore credentials before launching.",
		Dots: []HealthDot{{Name: "config", Tone: ToneWarn}, {Name: "api", Tone: ToneFail}, {Name: "auth", Tone: ToneFail}, {Name: "skills", Tone: ToneOK}}}
	got := needsYou(in)
	var texts []string
	for _, item := range got {
		texts = append(texts, item.sentence())
	}
	want := []string{"Sign-in failed: run clx doctor", "The orchestrator is not reachable: run clx doctor", "Managed config is out of date: run clx sync"}
	if strings.Join(texts, "|") != strings.Join(want, "|") {
		t.Fatalf("needs you = %q, want %q", texts, want)
	}
}

func TestNeedsYouTakesCallerItemsAndLaunchProblemsWithoutDuplicates(t *testing.T) {
	in := ScreenInput{Prefix: "cdx", NeedsYou: []NeedItem{AccessRequestNeed("ws01"), AccessRequestNeed("ws01")}}
	in.Launch.AddProblem("host daemon: daemon update pending")
	got := needsYou(in)
	if len(got) != 2 || !strings.Contains(got[0].sentence(), "ws01 is asking for access") || got[1].sentence() != "host daemon: daemon update pending" {
		t.Fatalf("needs you = %+v", got)
	}
}

func TestNeedsYouSectionOnlyWhenSomethingWaits(t *testing.T) {
	if card := richCard(goldenScreen("cdx", "codex", false), 80); strings.Contains(card, "Needs you") {
		t.Fatalf("a ready card has a Needs you section:\n%s", card)
	}
	card := richCard(goldenScreen("clx", "claude", true), 80)
	if !strings.Contains(card, "Needs you") || !strings.Contains(card, "× Sign-in failed: run clx doctor") {
		t.Fatalf("a blocked card lacks its Needs you items:\n%s", card)
	}
}

// The card's order is the console's: verdict, Needs you, quota, activity, and
// the system last.
func TestCardKeepsTheConsoleOrder(t *testing.T) {
	card := richCard(goldenScreen("clx", "claude", true), 80)
	last := -1
	for _, marker := range []string{"× Blocked", "Needs you", "Quota", "Activity", "System"} {
		at := strings.Index(card, marker)
		if at < 0 || at < last {
			t.Fatalf("%q out of order (at %d, previous %d):\n%s", marker, at, last, card)
		}
		last = at
	}
}

func TestSystemIsOneLineUntilSomethingIsWrong(t *testing.T) {
	quiet := richCard(goldenScreen("cdx", "codex", false), 80)
	if !strings.Contains(quiet, "6 checks passed") || strings.Contains(quiet, "✓ api") {
		t.Fatalf("a quiet system is not folded:\n%s", quiet)
	}
	lines := strings.Split(quiet, "\n")
	for i, line := range lines {
		if strings.HasPrefix(line, "│ System") && !strings.HasPrefix(lines[i+2], "╰") {
			t.Fatalf("the quiet system takes more than one line:\n%s", quiet)
		}
	}
	loud := richCard(goldenScreen("clx", "claude", true), 80)
	for _, want := range []string{"× api", "× auth", "! config", "✓ runner"} {
		if !strings.Contains(loud, want) {
			t.Fatalf("a failing system hides %q:\n%s", want, loud)
		}
	}
}

// Verdict first: the verdict word and the first next step sit in the first
// three lines of the card at every width, including when a launch problem
// replaced the caller's result.
func TestVerdictFirstAtEveryWidth(t *testing.T) {
	problem := goldenScreen("cdx", "codex", false)
	problem.Launch.AddProblem("host daemon: daemon update pending; run 'sudo cxx daemon install'")
	problem.ResultLabel = ""
	for _, columns := range []int{40, 60, 80, 100} {
		for name, in := range map[string]ScreenInput{
			"ready": goldenScreen("cdx", "codex", false), "blocked": goldenScreen("clx", "claude", true), "problem": problem,
		} {
			card := richCard(in, columns)
			lines := strings.Split(card, "\n")
			top := strings.Join(lines[:min(len(lines), 5)], "\n")
			word := map[string]string{"ready": "Ready", "blocked": "Blocked", "problem": "Needs attention"}[name]
			if !strings.Contains(top, word) {
				t.Fatalf("%s@%d: verdict %q not in the first lines:\n%s", name, columns, word, card)
			}
			if name == "problem" && !strings.Contains(strings.Join(lines[:6], "\n"), "host daemon") {
				t.Fatalf("%s@%d: the launch problem is not the first next step:\n%s", name, columns, card)
			}
		}
	}
}

func TestQuotaFillIsColouredByConsequence(t *testing.T) {
	caps := goldenCaps(80, true)
	fill := func(used int) string {
		return strings.Join(formatQuotaLines(caps, QuotaRow{Label: "5h", Used: used}, 70), "")
	}
	info, warn, fail, ok := HexRGB(hexStatusInfo).FG(), HexRGB(hexStatusWarn).FG(), HexRGB(hexStatusFail).FG(), HexRGB(hexStatusOK).FG()
	if line := fill(40); !strings.Contains(line, info) || strings.Contains(line, ok) {
		t.Fatalf("room left must be the primary blue, not success green: %q", line)
	}
	if line := fill(85); !strings.Contains(line, warn) {
		t.Fatalf("a hot window must be the warning colour: %q", line)
	}
	if line := fill(100); !strings.Contains(line, fail) {
		t.Fatalf("the limit must be the failure colour: %q", line)
	}
}

// --minimal and pipes keep one record per line; the verdict comes second and
// the checks last, and status= keeps its stable machine values.
func TestMinimalOrderPutsTheVerdictFirstAndKeepsRecordsWhole(t *testing.T) {
	in := goldenScreen("clx", "claude", true)
	var out bytes.Buffer
	PrintMinimalScreen(&out, in)
	lines := strings.Split(strings.TrimSuffix(out.String(), "\n"), "\n")
	if !strings.HasPrefix(lines[0], "clx | status=blocked") || !strings.HasPrefix(lines[1], "result | ") {
		t.Fatalf("verdict is not the second record:\n%s", out.String())
	}
	var sawNeeds, sawHealth bool
	for _, line := range lines {
		if !compactRecord.MatchString(line) {
			t.Fatalf("not a whole record: %q", line)
		}
		sawNeeds = sawNeeds || strings.HasPrefix(line, "needs you | ")
		sawHealth = sawHealth || strings.HasPrefix(line, "health | ")
	}
	if !sawNeeds || !sawHealth {
		t.Fatalf("missing needs you or health record:\n%s", out.String())
	}
	if strings.Index(out.String(), "needs you |") > strings.Index(out.String(), "quota |") || strings.Index(out.String(), "activity |") > strings.Index(out.String(), "health |") {
		t.Fatalf("records are out of the console's order:\n%s", out.String())
	}
}

// A caller that knows the reason replaces the generic remedy of the same check.
func TestCallerItemCoversTheGenericRemedy(t *testing.T) {
	in := ScreenInput{Prefix: "clx", Dots: []HealthDot{{Name: "auth", Tone: ToneFail}}, NeedsYou: []NeedItem{SignInNeed("clx")}}
	got := needsYou(in)
	if len(got) != 1 || got[0].sentence() != "Sign in again: run clx login" {
		t.Fatalf("needs you = %+v", got)
	}
	item, ok := AccessNeedForStatus("insecure_pending", "ws01")
	if !ok || item.Covers != "auth" {
		t.Fatalf("access request item = %+v %v", item, ok)
	}
	if _, ok := AccessNeedForStatus("valid", "ws01"); ok {
		t.Fatal("a valid status needs nothing")
	}
}
