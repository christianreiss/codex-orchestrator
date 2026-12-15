package terminalui

import (
	"bytes"
	"regexp"
	"strings"
	"testing"
	"time"

	"github.com/charmbracelet/colorprofile"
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
	in := ScreenInput{Prefix: "clx", EngineName: "claude",
		Dots: []HealthDot{{Name: "config", Tone: ToneFail}, {Name: "api", Tone: ToneFail}, {Name: "auth", Tone: ToneFail}, {Name: "skills", Tone: ToneDim, Note: RetriesNote}}}
	got := needsYou(in)
	var texts []string
	for _, item := range got {
		texts = append(texts, item.sentence())
	}
	want := []string{"Sign-in failed: run clx doctor", "The orchestrator is not reachable: run clx doctor", "The wrapper config cannot be used: run clx doctor"}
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
	if !strings.Contains(card, "Needs you  1. × Sign in again: run clx login") {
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
	if !strings.Contains(quiet, "5 checks passed") || strings.Contains(quiet, "✓ api") {
		t.Fatalf("a quiet system is not folded:\n%s", quiet)
	}
	lines := strings.Split(quiet, "\n")
	for i, line := range lines {
		if strings.HasPrefix(line, "│ System") && !strings.HasPrefix(lines[i+2], "╰") {
			t.Fatalf("the quiet system takes more than one line:\n%s", quiet)
		}
	}
	loud := richCard(goldenScreen("clx", "claude", true), 80)
	for _, want := range []string{"✓ api", "× auth", "config retries"} {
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
	// Near the limit resets by itself: still the primary blue, never the
	// warning colour (operator rule).
	if line := fill(85); !strings.Contains(line, info) || strings.Contains(line, warn) {
		t.Fatalf("a hot window must stay information: %q", line)
	}
	if line := fill(100); !strings.Contains(line, info) || strings.Contains(line, fail) || !strings.Contains(StripANSI(line), "at limit") {
		t.Fatalf("a full window with room elsewhere is information, said in words: %q", line)
	}
	// Ahead of the pace is still room left: the whole fill stays primary
	// (TD-3); pace is the tick, in both renderers.
	basic := goldenCaps(80, false)
	basic.NoColor, basic.TrueColor, basic.Palette = false, false, richPalette(colorprofile.ANSI256)
	for _, c := range []Caps{caps, basic} {
		paced := strings.Join(formatQuotaLines(c, QuotaRow{Label: "5h", Used: 70, WindowDuration: 5 * time.Hour, ResetAfter: 4 * time.Hour}, 70), "")
		if wp := tonePalette(c, ToneWarn); strings.Contains(paced, warn) || (wp != "" && strings.Contains(paced, wp)) {
			t.Fatalf("a fill ahead of pace must not take the warning colour: %q", paced)
		}
	}
	blocked := strings.Join(formatQuotaLines(caps, QuotaRow{Label: "5h", Used: 100, NoRoom: true}, 70), "")
	if !strings.Contains(blocked, fail) {
		t.Fatalf("a full window with no room left must be the failure colour: %q", blocked)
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
		sawNeeds = sawNeeds || strings.HasPrefix(line, "needs_you | ")
		sawHealth = sawHealth || strings.HasPrefix(line, "health | ")
	}
	if !sawNeeds || !sawHealth {
		t.Fatalf("missing needs you or health record:\n%s", out.String())
	}
	if strings.Index(out.String(), "needs_you |") > strings.Index(out.String(), "quota |") || strings.Index(out.String(), "activity |") > strings.Index(out.String(), "health |") {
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

// The operator rule: what repairs itself or expires is information. None of
// it enters Needs you or raises the verdict, on the card or in --minimal.
func TestSelfRepairingStatesStayReady(t *testing.T) {
	in := goldenScreen("cdx", "codex", false)
	in.Insecure = true                                        // an open access window expires by itself
	in.WrapperTone, in.WrapperTarget = ToneDim, "0.9.300"     // an update installs itself
	in.EngineTone, in.EngineTarget = ToneDim, "0.145.0"       // so does the CLI
	in.Dots[1].Tone = ToneDim                                 // a credential the server re-checks
	in.Dots[3].Tone, in.Dots[3].Note = ToneDim, RetriesNote   // a config sync that retries
	in.QuotaRows[0].Used = 97                                 // near and past the limit, room elsewhere
	in.QuotaWarn = "5h quota high (97% used); advisory only." // pace and near-quota
	in.QuotaRows[0].Projection, in.QuotaRows[0].ProjectionTone = "~130% at reset", ToneFail
	tone, needs := Verdict(in)
	if tone != ToneOK || len(needs) != 0 {
		t.Fatalf("self-repairing state raised the verdict: %q %+v", tone, needs)
	}
	card := richCard(in, 80)
	if strings.Contains(card, "Needs you") || !strings.Contains(card, "✓ Ready") || strings.Contains(card, "!") {
		t.Fatalf("a self-repairing card warns:\n%s", card)
	}
	var out bytes.Buffer
	PrintMinimalScreen(&out, in)
	if !strings.Contains(out.String(), "status=ready") || strings.Contains(out.String(), "warning |") || strings.Contains(out.String(), "needs_you |") || !strings.Contains(out.String(), "config=retries") || !strings.Contains(out.String(), "notice | 5h quota high") {
		t.Fatalf("--minimal warns about a self-repairing state:\n%s", out.String())
	}
}

// One fault, one remedy: a blocking result that names its command is the only
// step; the generic doctor remedies of the same failure are not added.
func TestOneFaultOneRemedy(t *testing.T) {
	in := ScreenInput{Prefix: "cdx", ResultTone: ToneFail, ResultLabel: "API unreachable; run `cdx doctor`.",
		Dots: []HealthDot{{Name: "api", Tone: ToneFail}, {Name: "auth", Tone: ToneFail}, {Name: "config", Tone: ToneFail}}}
	tone, needs := Verdict(in)
	if tone != ToneFail || len(needs) != 1 || needs[0].sentence() != "API unreachable: run cdx doctor" {
		t.Fatalf("one fault, one remedy: %q %+v", tone, needs)
	}
	var out bytes.Buffer
	PrintMinimalScreen(&out, in)
	if strings.Count(out.String(), "run cdx") != 2 || strings.Contains(out.String(), "sync") {
		t.Fatalf("--minimal repeats or mixes remedies:\n%s", out.String())
	}
}

// A blocking result that names no command still gets one step: doctor.
func TestBlockingResultWithoutCommandNamesDoctor(t *testing.T) {
	in := ScreenInput{Prefix: "cdx", ResultTone: ToneFail, ResultLabel: "API offline and cached auth.json older than allowed window.",
		Dots: []HealthDot{{Name: "api", Tone: ToneFail}, {Name: "auth", Tone: ToneFail}}}
	_, needs := Verdict(in)
	if len(needs) != 1 || needs[0].sentence() != "API offline and cached auth.json older than allowed window: run cdx doctor" {
		t.Fatalf("a blocking item without a step: %+v", needs)
	}
	for _, item := range needs {
		if strings.TrimSpace(item.Command) == "" {
			t.Fatalf("Needs-you item without a command: %+v", item)
		}
	}
}

// --minimal names each Needs-you item in its own needs_you record, and
// status= follows the same list as the card.
func TestMinimalNeedsYouRecords(t *testing.T) {
	in := goldenScreen("cdx", "codex", false)
	in.NeedsYou = []NeedItem{AccessRequestNeed("ws01.example.net")}
	var out bytes.Buffer
	PrintMinimalScreen(&out, in)
	got := out.String()
	if !strings.Contains(got, "cdx | status=attention") || !strings.Contains(got, "needs_you | ws01.example.net is asking for access") {
		t.Fatalf("needs_you records:\n%s", got)
	}
}

// A runner dot is gone from every builder; a stray one from an old caller
// is never a warning, whatever its value.
func TestHealthHasNoRunnerRemedy(t *testing.T) {
	for _, tone := range []Tone{ToneOK, ToneDim, ToneWarn, ToneFail, ""} {
		in := ScreenInput{Prefix: "cdx", Dots: []HealthDot{{Name: "runner", Tone: tone}}}
		if _, needs := Verdict(in); len(needs) != 0 {
			t.Fatalf("runner %q produced %+v", tone, needs)
		}
	}
}

func TestNeedsSignIn(t *testing.T) {
	for _, tc := range []struct {
		status, verification string
		want                 bool
	}{
		{"valid", "verified", false},
		{"valid", "pending", false},
		{"valid", "unknown", false},
		{"outdated", "", false},
		{"valid", "failed", true},
		{" MISSING ", "", true},
		{"upload_required", "", true},
		{"invalid", "", true},
		{"insecure_pending", "", false},
	} {
		if got := NeedsSignIn(tc.status, tc.verification); got != tc.want {
			t.Errorf("NeedsSignIn(%q, %q) = %t, want %t", tc.status, tc.verification, got, tc.want)
		}
	}
}

// T-4: while the access request is the listed step, the auth dot is muted
// and says what it waits for, instead of an amber "! auth" with no words.
// Compact output keeps the machine value; a failed sign-in keeps its cross.
func TestAuthDotPointsAtTheAccessRequest(t *testing.T) {
	in := goldenScreen("cdx", "codex", false)
	in.Insecure = true
	in.Dots[1].Tone = ToneWarn
	in.NeedsYou = []NeedItem{AccessRequestNeed(in.HostFQDN)}
	card := StripANSI(render(func(b *bytes.Buffer) { printBootScreen(b, in, goldenCaps(80, true)) }))
	if !strings.Contains(card, "· auth waits for access") || strings.Contains(card, "! auth") {
		t.Fatalf("auth dot beside the access request:\n%s", card)
	}
	var minimal bytes.Buffer
	PrintMinimalScreen(&minimal, in)
	if !strings.Contains(minimal.String(), "auth=warn") {
		t.Fatalf("compact output lost the machine value:\n%s", minimal.String())
	}
	red := goldenScreen("cdx", "codex", true)
	card = StripANSI(render(func(b *bytes.Buffer) { printBootScreen(b, red, goldenCaps(80, true)) }))
	if !strings.Contains(card, "× auth") {
		t.Fatalf("failed sign-in lost its cross:\n%s", card)
	}
}
