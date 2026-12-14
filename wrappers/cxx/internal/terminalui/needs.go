package terminalui

import (
	"sort"
	"strings"
)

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
	rank   int // order among equals: the checks come in the order a fix unblocks them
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
// answer on the console or the phone.
func AccessRequestNeed(host string) NeedItem {
	text := "Access request is waiting for an answer in the console or on your phone"
	if host = CleanInline(host); host != "" {
		text = host + " is asking for access; answer in the console or on your phone"
	}
	return NeedItem{Text: text, Tone: ToneWarn, Covers: "auth"}
}

// AccessDeniedNeed is the item for an access request that was refused.
func AccessDeniedNeed(host string) NeedItem {
	text := "The access request was denied; ask again in the console or on your phone"
	if host = CleanInline(host); host != "" {
		text = "The access request for " + host + " was denied; ask again in the console or on your phone"
	}
	return NeedItem{Text: text, Tone: ToneFail, Covers: "auth"}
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

// needsYou is every item the card shows under "Needs you": the caller's own,
// the remedy for each failing or warning check, the launch problems, an
// exhausted quota pool and bypassed permissions. A check without a known
// remedy points at doctor.
func needsYou(in ScreenInput) []NeedItem {
	prefix := strOr(CleanInline(in.Prefix), "cdx")
	items := append([]NeedItem(nil), in.NeedsYou...)
	covered := map[string]bool{}
	for _, item := range in.NeedsYou {
		if item.Covers != "" {
			covered[strings.ToLower(item.Covers)] = true
		}
	}
	for _, dot := range in.Dots {
		if dot.Tone != ToneWarn && dot.Tone != ToneFail || covered[strings.ToLower(CleanInline(dot.Name))] {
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
	if CleanInline(in.QuotaBlock) != "" {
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

// checkRank puts the sign-in before everything it unblocks.
func checkRank(name string) int {
	for i, known := range []string{"auth", "api", "runner", "config", "skills", "agents", "mcp"} {
		if strings.EqualFold(CleanInline(name), known) {
			return i + 1
		}
	}
	return 100
}

// dotNeed maps one failing core check to its remedy. Launch-only dots
// (daemon, communicator) carry their own problem text and add nothing here.
func dotNeed(prefix string, dot HealthDot) (NeedItem, bool) {
	tone := ToneWarn
	if dot.Tone == ToneFail {
		tone = ToneFail
	}
	switch strings.ToLower(CleanInline(dot.Name)) {
	case "auth":
		// The check cannot tell a missing provider sign-in from a host the
		// server refuses; doctor names which. A caller that knows adds SignInNeed.
		text := "Sign-in needs attention"
		if tone == ToneFail {
			text = "Sign-in failed"
		}
		return NeedItem{Text: text, Command: prefix + " doctor", Tone: tone}, true
	case "api":
		return NeedItem{Text: "The orchestrator is not reachable", Command: prefix + " doctor", Tone: tone}, true
	case "runner":
		return NeedItem{Text: "The credential check failed", Command: prefix + " doctor", Tone: tone}, true
	case "config":
		if tone == ToneFail {
			return NeedItem{Text: "The wrapper config cannot be used", Command: prefix + " doctor", Tone: tone}, true
		}
		return NeedItem{Text: "Managed config is out of date", Command: prefix + " sync", Tone: tone}, true
	case "skills", "agents", "mcp":
		return NeedItem{Text: sectionLabel(dot.Name) + " did not sync", Command: prefix + " sync", Tone: tone}, true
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
