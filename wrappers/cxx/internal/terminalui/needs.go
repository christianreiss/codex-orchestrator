package terminalui

import (
	"regexp"
	"sort"
	"strings"

	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/consolelink"
)

// This file is the card's one tone source (docs/terminal-design.md, TD-10).
// The operator rule decides it: a warning, a count or a highlight exists only
// when the operator has to do something. What repairs itself on the next run
// or expires on its own (a sync that retries, a CLI or wrapper update, pace
// and near-quota, an open access window, a credential the server re-checks)
// is plain information: it never enters Needs you and never raises the
// verdict. The verdict of the card and the status= of --minimal are computed
// from the Needs-you list below, never from a caller's warning tone.

// NeedItem is one thing that waits for the operator: what it is and, when
// there is one, the command that settles it. "Needs you" is the console's
// word for anything waiting on the operator (docs/terminal-design.md).
type NeedItem struct {
	Text    string
	Command string // the command to run, without a "run" prefix
	Tone    Tone   // ToneFail when it blocks the launch; the zero value reads as a warning
	// Covers names the check this item explains, so the card does not add the
	// generic remedy for the same check ("auth" for a sign-in or an access request).
	Covers string
	// DotNote is what the covered check's dot says on the card while this
	// item is listed: the dot is then muted information that points at the
	// item ("· auth waits for access"), not a second warning beside it.
	DotNote string
	rank    int // order among equals: the checks come in the order a fix unblocks them
}

func (n NeedItem) tone() Tone {
	if n.Tone == ToneFail {
		return ToneFail
	}
	return ToneWarn
}

// sentence reads "Sign in again: run clx login".
func (n NeedItem) sentence() string {
	text := strings.TrimRight(CleanInline(n.Text), ".: ")
	if cmd := CleanInline(n.Command); cmd != "" {
		return text + ": run " + cmd
	}
	return text
}

// AccessRequestNeed is the item for an access request that waits for an
// answer on the console or the phone. The console page of this host is named
// when the config carries it.
func AccessRequestNeed(host string) NeedItem {
	text := "Access request is waiting for an answer " + accessWhere()
	if host = CleanInline(host); host != "" {
		text = host + " is asking for access; answer " + accessWhere()
	}
	return NeedItem{Text: text, Tone: ToneWarn, Covers: "auth", DotNote: "waits for access"}
}

// AccessDeniedNeed is the item for an access request that was refused.
func AccessDeniedNeed(host string) NeedItem {
	text := "The access request was denied; ask again " + accessWhere()
	if host = CleanInline(host); host != "" {
		text = "The access request for " + host + " was denied; ask again " + accessWhere()
	}
	return NeedItem{Text: text, Tone: ToneFail, Covers: "auth"}
}

func accessWhere() string {
	if page := consolelink.HostPage(); page != "" {
		return "at " + page + " or on your phone"
	}
	return "in the console or on your phone"
}

// AccessNeedForStatus maps the server's auth status to the access-request
// item it implies: a request waiting for an answer, or one that was denied.
func AccessNeedForStatus(status, host string) (NeedItem, bool) {
	switch strings.ToLower(strings.TrimSpace(status)) {
	case "insecure", "insecure_pending":
		return AccessRequestNeed(host), true
	case "insecure-denied", "insecure_denied":
		return AccessDeniedNeed(host), true
	}
	return NeedItem{}, false
}

// SignInNeed is the item for an engine that must sign in again.
func SignInNeed(prefix string) NeedItem {
	return NeedItem{Text: "Sign in again", Command: strOr(CleanInline(prefix), "cdx") + " login", Tone: ToneFail, Covers: "auth"}
}

// NeedsSignIn reports an auth answer whose remedy is a new sign-in on this
// host: the credential failed the server's live check, or there is none to
// use. The interactive launch offers the sign-in itself; this names it.
func NeedsSignIn(status, verification string) bool {
	if strings.EqualFold(strings.TrimSpace(verification), "failed") {
		return true
	}
	switch strings.ToLower(strings.TrimSpace(status)) {
	case "missing", "upload_required", "invalid":
		return true
	}
	return false
}

// SettingsNeed is the item for native settings the wrapper could not read:
// nothing repairs them on the next run, so the operator has to look.
func SettingsNeed(prefix string) NeedItem {
	return NeedItem{Text: "Native settings could not be read", Command: strOr(CleanInline(prefix), "cdx") + " doctor", Tone: ToneWarn, Covers: "config"}
}

// RetriesNote is the HealthDot note of a check that failed this run and is
// retried on the next one: information, not a warning.
const RetriesNote = "retries"

// runRemedy finds "…; run `cmd` …" in a caller's result sentence.
var runRemedy = regexp.MustCompile("(?i)[;.]\\s*run\\s+`([^`]+)`")

// blockingNeed turns the caller's blocking result sentence into the first
// Needs-you item: "API unreachable; run `cdx doctor`." reads "API
// unreachable: run cdx doctor". A sentence without such a remedy stays whole,
// without backticks, and gets doctor: every Needs-you item names one step.
func blockingNeed(prefix, label string) NeedItem {
	label = CleanInline(label)
	item := NeedItem{Tone: ToneFail, Covers: "*"}
	if m := runRemedy.FindStringSubmatchIndex(label); m != nil {
		item.Text = strings.TrimSpace(label[:m[0]])
		item.Command = strings.TrimSpace(label[m[2]:m[3]])
	}
	if item.Text == "" {
		item.Text = strings.TrimRight(strings.ReplaceAll(label, "`", ""), ".")
		item.Command = prefix + " doctor"
	}
	return item
}

// needsYou is every item the card shows under "Needs you", most blocking
// first: the caller's own items, the caller's blocking result, the remedy
// for each check the operator has to fix, the launch problems, an exhausted
// quota pool and bypassed permissions. A blocking result explains every
// failing check, so the checks add no second remedy for the same fault
// (one fault, one remedy).
func needsYou(in ScreenInput) []NeedItem {
	prefix := strOr(CleanInline(in.Prefix), "cdx")
	items := append([]NeedItem(nil), in.NeedsYou...)
	covered := map[string]bool{}
	for _, item := range in.NeedsYou {
		if item.Covers != "" {
			covered[strings.ToLower(item.Covers)] = true
		}
	}
	if in.ResultTone == ToneFail {
		// A blocked launch without its own sentence is explained by the
		// caller's items; either way the checks add nothing.
		if CleanInline(in.ResultLabel) != "" {
			items = append(items, blockingNeed(prefix, in.ResultLabel))
		}
		covered["*"] = true
	}
	for _, dot := range in.Dots {
		if covered["*"] || dot.Tone != ToneWarn && dot.Tone != ToneFail || covered[strings.ToLower(CleanInline(dot.Name))] {
			continue
		}
		if item, ok := dotNeed(prefix, dot); ok {
			item.rank = checkRank(dot.Name)
			items = append(items, item)
		}
	}
	for _, problem := range in.Launch.Problems {
		if problem = CleanInline(problem); problem != "" {
			items = append(items, NeedItem{Text: problem, rank: 150})
		}
	}
	if CleanInline(in.QuotaBlock) != "" && !covered["*"] && !covered["quota"] {
		items = append(items, NeedItem{Text: "Use another account or wait for the reset", Command: prefix + " accounts", Tone: ToneFail, rank: 200})
	}
	if in.BypassPermissions {
		items = append(items, NeedItem{Text: "Bypass permissions are on for this run", rank: 300})
	}
	items = dedupeNeeds(items)
	// What blocks the launch comes first, so item 1 is the first next step.
	sort.SliceStable(items, func(i, j int) bool {
		if fi, fj := items[i].tone() == ToneFail, items[j].tone() == ToneFail; fi != fj {
			return fi
		}
		return items[i].rank < items[j].rank
	})
	return items
}

// dotsBesideNeeds is the System section's view of the dots: a warning dot
// that a listed item explains with its own words (DotNote) is muted and says
// them, so the card does not show an amber "! auth" with no words beside the
// access request in Needs you (one fault, one remedy). Compact output keeps
// the machine value (auth=warn).
func dotsBesideNeeds(dots []HealthDot, needs []NeedItem) []HealthDot {
	notes := map[string]string{}
	for _, item := range needs {
		if note := CleanInline(item.DotNote); note != "" && item.Covers != "" {
			notes[strings.ToLower(item.Covers)] = note
		}
	}
	if len(notes) == 0 {
		return dots
	}
	out := append([]HealthDot(nil), dots...)
	for i, dot := range out {
		if note, ok := notes[strings.ToLower(CleanInline(dot.Name))]; ok && dot.Tone == ToneWarn {
			out[i].Tone, out[i].Note = ToneDim, note
		}
	}
	return out
}

// checkRank puts the sign-in before everything it unblocks.
func checkRank(name string) int {
	for i, known := range []string{"auth", "api", "config"} {
		if strings.EqualFold(CleanInline(name), known) {
			return i + 1
		}
	}
	return 100
}

// dotNeed maps one check to the step that fixes it, or to nothing when the
// check repairs itself. Every remedy here is the doctor, which names the
// exact cause; launch-only dots (daemon, communicator) carry their own
// problem text and add nothing here.
func dotNeed(prefix string, dot HealthDot) (NeedItem, bool) {
	tone := ToneWarn
	if dot.Tone == ToneFail {
		tone = ToneFail
	}
	doctor := prefix + " doctor"
	switch strings.ToLower(CleanInline(dot.Name)) {
	case "auth":
		// The check cannot tell a missing provider sign-in from a host the
		// server refuses; doctor names which. A caller that knows adds SignInNeed.
		text := "Sign-in needs attention"
		if tone == ToneFail {
			text = "Sign-in failed"
		}
		return NeedItem{Text: text, Command: doctor, Tone: tone}, true
	case "api":
		return NeedItem{Text: "The orchestrator is not reachable", Command: doctor, Tone: tone}, true
	case "config":
		// A config that did not sync is retried on the next run; only one
		// that cannot be used at all needs the operator.
		if tone == ToneFail {
			return NeedItem{Text: "The wrapper config cannot be used", Command: doctor, Tone: tone}, true
		}
	}
	return NeedItem{}, false
}

func dedupeNeeds(items []NeedItem) []NeedItem {
	seen := map[string]bool{}
	out := items[:0:0]
	for _, item := range items {
		key := strings.ToLower(item.sentence())
		if key == "" || seen[key] {
			continue
		}
		seen[key] = true
		out = append(out, item)
	}
	return out
}

// Verdict is the card's verdict and its Needs-you list, the one answer every
// caller uses: the card, --minimal, and a command's exit status.
func Verdict(in ScreenInput) (Tone, []NeedItem) {
	in = applyLaunch(normalizeScreen(in))
	needs := needsYou(in)
	return verdictOf(in, needs), needs
}

// verdictOf is the card's verdict: Blocked when something blocks the launch,
// Needs attention when anything else waits for the operator, Ready
// otherwise. The caller's own tone counts only when it blocks.
func verdictOf(in ScreenInput, needs []NeedItem) Tone {
	if in.ResultTone == ToneFail {
		return ToneFail
	}
	tone := ToneOK
	for _, item := range needs {
		if item.tone() == ToneFail {
			return ToneFail
		}
		tone = ToneWarn
	}
	return tone
}

// verdictSentence is the one sentence that explains the verdict: the first
// next step when something needs the operator, otherwise the caller's result
// as information, then the bare verdict.
func verdictSentence(in ScreenInput, tone Tone, needs []NeedItem) string {
	if tone != ToneOK && len(needs) > 0 {
		return needs[0].sentence()
	}
	if label := CleanInline(in.ResultLabel); label != "" {
		return label
	}
	switch tone {
	case ToneWarn:
		return "Needs attention."
	case ToneFail:
		return "Blocked."
	}
	return "Ready to launch."
}
