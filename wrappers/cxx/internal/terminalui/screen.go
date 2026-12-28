package terminalui

import (
	"bytes"
	"fmt"
	"io"
	"strings"
)

const MinRichColumns = 40
const minRichColumns = MinRichColumns

// ScreenInput is the complete, presentation-neutral state of one cdx startup
// or status request. Missing values degrade cleanly.
type ScreenInput struct {
	SkipBanner        bool
	Prefix            string
	EngineName        string
	BypassPermissions bool
	WrapperVersion    string
	WrapperTone       Tone
	WrapperTarget     string

	EngineVersion string
	EngineTone    Tone
	EngineTarget  string

	HostFQDN  string
	Insecure  bool
	BrowserOS bool
	Model     string
	Effort    string
	Lane      string
	APICalls  int64

	Concurrent     bool
	ConcurrentNote string
	Dots           []HealthDot

	QuotaRows []QuotaRow
	// QuotaAccounts lists the engine's provider pool (only with more than
	// one account); empty keeps the single-account layout unchanged.
	QuotaAccounts []QuotaAccount
	QuotaNote     string
	// QuotaPace is the server's pool pace line (quota pace v1); the zero
	// value, sent by older servers, renders nothing.
	QuotaPace PaceNote
	QuotaWarn string
	// QuotaHot is a window near or at its limit, said in a sentence
	// ("5-hour quota high (86% used; resets in 2h 18m)"). Its quota row
	// already shows those facts, so the card leaves it to the row; compact
	// output and headless launches print it as a notice (TD-10).
	QuotaHot    string
	QuotaBlock  string
	SessionRows []SessionRow

	// NeedsYou lists what waits for the operator on this host: an access
	// request, a sign-in. The card adds what it can tell from the checks
	// (needsYou); callers add what only they know.
	NeedsYou []NeedItem

	ResultLabel string
	ResultTone  Tone
	// ActionPath is a file the result tells the user to repair. It is printed
	// whole on its own line after the card ("path | …" in the compact form),
	// never ellipsized or split inside the frame, so it can be copied.
	ActionPath string
	Theme      string

	// Logo asks for the Iris mark above the card: set by a launch, not by
	// status, sync or doctor.
	Logo bool

	Launch LaunchInfo
}

// PaceNote is the server-rendered pool pace: Verdict is room, on_course, hot
// or unknown; Line is the one-line sentence.
type PaceNote struct {
	Verdict string
	Line    string
}

// Empty reports that there is no pace to show.
func (p PaceNote) Empty() bool { return strings.TrimSpace(p.Line) == "" }

// LaunchInfo carries the launch facts that used to print as loose lines around
// the card (provider account, fleet session name, model policy rewrite, host
// daemon and communicator state). Every field is optional.
type LaunchInfo struct {
	Account      string
	Session      string
	PolicyFrom   string // model before the fleet policy rewrite; shown only when it differs
	Communicator string
	Dots         []HealthDot
	Problems     []string // warning lines shown above the result; escalate an OK card to warning
}

// AddDot appends a launch health dot; an empty name is ignored.
func (l *LaunchInfo) AddDot(name string, tone Tone, updated bool) {
	if strings.TrimSpace(name) == "" {
		return
	}
	l.Dots = append(l.Dots, HealthDot{Name: name, Tone: tone, Updated: updated})
}

// AddProblem records a warning shown inside the card.
func (l *LaunchInfo) AddProblem(text string) {
	if text = strings.TrimSpace(text); text != "" {
		l.Problems = append(l.Problems, text)
	}
}

// applyLaunch folds launch dots into the health row. A launch problem is a
// Needs-you item of its own (needs.go), which is what raises the verdict.
func applyLaunch(in ScreenInput) ScreenInput {
	if len(in.Launch.Dots) > 0 {
		in.Dots = append(append([]HealthDot(nil), in.Dots...), in.Launch.Dots...)
		in.Launch.Dots = nil // idempotent: the rich renderer falls back to minimal
	}
	return in
}

type SessionRow struct {
	Label string
	Count int64
}

// PrintBootScreen chooses rich TTY or compact log-safe output once, based on
// the destination stream rather than process stderr.
func PrintBootScreen(w io.Writer, in ScreenInput) {
	caps := DetectCapsFor(w, in.Theme)
	printBootScreen(w, in, caps)
}

func printBootScreen(w io.Writer, in ScreenInput, caps Caps) {
	in = applyLaunch(normalizeScreen(in))
	caps = engineCaps(caps, in.Prefix)
	if !caps.IsTTY || caps.Dumb || caps.Columns < minRichColumns || in.SkipBanner {
		printMinimalScreen(w, in, caps)
		return
	}

	// The card reads in the console's order (docs/terminal-design.md): the
	// verdict, what needs you as a numbered list of next steps, quota,
	// activity, and the system last, folded into one line while nothing is
	// wrong. The verdict comes from the Needs-you list (needs.go).
	needs := needsYou(in)
	resultTone := verdictOf(in, needs)
	if in.Logo && resultTone != ToneFail {
		// The card is written once, below the mark, when both fit the screen.
		out := w
		var card bytes.Buffer
		w = &card
		defer func() {
			if logo := logoLines(caps); logoFits(caps, logo, bytes.Count(card.Bytes(), []byte{'\n'})) {
				fmt.Fprintf(out, "\n%s\n\n", strings.Join(logo, "\n"))
			}
			_, _ = out.Write(card.Bytes())
		}()
	}
	c := newNebulaFrame(w, caps)
	reset := caps.Palette.Reset
	brand := caps.BannerColor() + strings.ToUpper(in.Prefix) + reset + caps.Palette.Dim + "  /  " + reset + caps.Palette.Bold + strings.ToUpper(in.EngineName) + reset
	if c.neb != nil {
		brand = paintBold(c.neb.accent, strings.ToUpper(in.Prefix)) + paint(c.neb.muted, "  /  ") + paintBold(c.neb.text, strings.ToUpper(in.EngineName))
	}
	outcome := styleTone(caps, resultTone, toneSymbol(caps, resultTone, false)+" "+verdictWord(resultTone))
	if in.Concurrent && resultTone != ToneFail {
		outcome = styleTone(caps, ToneDim, "Sync paused")
	}

	c.top()
	c.line(joinSides(brand, outcome, c.inner, caps))
	if len(needs) > 0 {
		// The steps are the verdict's sentence: the first one sits right
		// under the verdict (line 3 of the card, TD-1), and nothing repeats
		// it. The section's name leads its first line instead of a rule.
		renderNeeds(c, needs)
	} else {
		if tone := sentenceTone(in); tone == ToneOK {
			// Ready is the verdict word's tick alone; the sentence under it
			// is plain text in the text ink (D-R1).
			renderPlainTextLimited(c, verdictSentence(in, resultTone, needs), 3)
		} else {
			renderToneTextLimited(c, tone, verdictSentence(in, resultTone, needs), 3)
		}
	}
	if meta := packSeparatedPieces(contextPieces(in), c.inner, richSeparator(caps)); len(meta) > 0 {
		c.line("")
		for _, line := range meta {
			for _, wrapped := range WrapText(line, c.inner) {
				if c.neb != nil {
					c.line(c.neb.meta(wrapped))
					continue
				}
				c.line(caps.Palette.Dim + wrapped + reset)
			}
		}
	}
	if policy := policyNote(in); policy != "" {
		renderToneText(c, ToneDim, policy)
	}

	if len(in.QuotaRows) > 0 || len(in.QuotaAccounts) > 0 || in.QuotaNote != "" || !in.QuotaPace.Empty() || in.QuotaWarn != "" || in.QuotaBlock != "" {
		c.divider("Quota")
		for _, row := range in.QuotaRows {
			row.NoRoom = in.QuotaBlock != ""
			for _, line := range formatQuotaLines(caps, row, c.inner) {
				c.line(line)
			}
		}
		for _, line := range formatAccountLines(caps, in.QuotaAccounts, c.inner) {
			c.line(line)
		}
		if in.QuotaNote != "" {
			renderToneText(c, ToneDim, in.QuotaNote)
		}
		if !in.QuotaPace.Empty() {
			renderToneText(c, ToneDim, "Pace: "+in.QuotaPace.Line)
		}
		if in.QuotaWarn != "" {
			// Near the limit resets by itself: information, not a warning.
			renderToneText(c, ToneDim, in.QuotaWarn)
		}
		if in.QuotaBlock != "" {
			renderToneText(c, ToneFail, in.QuotaBlock)
		}
	}

	if len(in.SessionRows) > 0 {
		c.divider("Activity")
		pieces := make([]string, 0, len(in.SessionRows))
		for _, row := range in.SessionRows {
			pieces = append(pieces,
				caps.Palette.Dim+activityLabel(row.Label)+reset+" "+caps.Palette.Bold+GroupedInt(row.Count)+reset,
			)
		}
		for _, line := range packPieces(pieces, c.inner, 4) {
			c.line(line)
		}
	}
	if comm := CleanInline(in.Launch.Communicator); comm != "" {
		if len(in.SessionRows) == 0 {
			c.divider("Activity")
		}
		for _, line := range WrapText("communicator "+comm, c.inner) {
			c.line(caps.Palette.Dim + line + reset)
		}
	}

	system := in
	system.Dots = dotsBesideNeeds(in.Dots, needs)
	renderSystem(c, system)
	c.bottom()
	if path := CleanInline(in.ActionPath); path != "" {
		fmt.Fprintln(w, "Path: "+path)
	}
}

// sentenceTone is the tone of the verdict sentence while nothing needs the
// operator: the tick for a plain result, the quiet dot for information such
// as a paused sync or a caller's note.
func sentenceTone(in ScreenInput) Tone {
	if in.Concurrent || in.ResultTone != "" && in.ResultTone != ToneOK {
		return ToneDim
	}
	return ToneOK
}

// contextPieces are the dim facts under the verdict: model, host, lane,
// account and the fleet session.
func contextPieces(in ScreenInput) []string {
	parts := renderContext(in)
	if session := CleanInline(in.Launch.Session); session != "" {
		parts = append(parts, "session "+session)
	}
	if len(parts) == 0 {
		parts = []string{"managed " + in.EngineName + " session"}
	}
	return parts
}

// activityLabel spells the session counters out for the card. --minimal keeps
// the short keys, which log parsers read.
func activityLabel(label string) string {
	switch label = CleanInline(label); label {
	case "local procs":
		return "running here"
	case "hosts 30m":
		return "hosts in the last 30 min"
	case "syncs UTC day":
		return "syncs today (UTC)"
	case "syncs UTC month":
		return "syncs this month (UTC)"
	}
	return label
}

// renderNeeds is the Needs-you section: the numbered list of next steps,
// first fix first. "Needs you  1." leads, every item carries its tone glyph
// and its command, and continuation lines hang under the text. The number
// orders the steps, the glyph and word carry the tone, so nothing depends on
// colour.
func renderNeeds(c card, items []NeedItem) {
	const lead = "Needs you  "
	numberWidth := len(lead) + len(fmt.Sprint(len(items))) + 2
	for i, item := range items {
		label := strings.Repeat(" ", len(lead))
		if i == 0 {
			label = lead
		}
		number := PadRight(fmt.Sprintf("%d.", i+1), numberWidth-len(lead))
		glyph := toneSymbol(c.caps, item.tone(), false) + " "
		head := c.caps.Palette.Dim + label + c.caps.Palette.Reset + c.caps.Palette.Bold + number + c.caps.Palette.Reset + styleTone(c.caps, item.tone(), glyph)
		indent := strings.Repeat(" ", numberWidth+VisibleWidth(glyph))
		available := max(1, c.inner-VisibleWidth(indent))
		for j, line := range WrapText(item.sentence(), available) {
			if j == 0 {
				c.line(head + line)
			} else {
				c.line(indent + line)
			}
		}
	}
}

// renderSystem folds the version and health dots into one line while nothing
// is wrong, and spells every dot out otherwise.
func renderSystem(c card, in ScreenInput) {
	caps := c.caps
	versions := []string{
		versionPiece(caps, in.EngineName, in.EngineVersion, in.EngineTarget, in.EngineTone),
		versionPiece(caps, "wrapper", in.WrapperVersion, in.WrapperTarget, in.WrapperTone),
	}
	health := make([]string, 0, len(in.Dots))
	named, updated := 0, []string{}
	for _, dot := range in.Dots {
		if dot.Name != "" {
			health = append(health, buildDot(caps, dot))
			named++
			if dot.Updated {
				updated = append(updated, CleanInline(dot.Name))
			}
		}
	}
	c.divider("System")
	if systemQuiet(in) {
		parts := []string{}
		if named > 0 {
			parts = append(parts, fmt.Sprintf("%d checks passed", named))
		}
		if len(updated) > 0 {
			parts = append(parts, strings.Join(updated, ", ")+" updated")
		}
		parts = append(parts, CleanInline(in.EngineName)+" "+strOr(CleanInline(in.EngineVersion), "—"), "wrapper "+strOr(CleanInline(in.WrapperVersion), "—"))
		// Plain text in the text ink: the tick belongs to the verdict word.
		for _, packed := range packSeparatedPieces(parts, c.inner, richSeparator(caps)) {
			c.line(packed)
		}
		return
	}
	// On wide terminals align versions and health in two visual columns.
	// At narrower widths every item remains visible in a stacked layout.
	column := (c.inner - 4) / 2
	fitColumns := c.inner >= 72
	for _, piece := range versions {
		if VisibleWidth(piece) > column {
			fitColumns = false
		}
	}
	if fitColumns {
		right := packPieces(health, c.inner-column-4, 3)
		rows := len(versions)
		if len(right) > rows {
			rows = len(right)
		}
		for i := 0; i < rows; i++ {
			left, value := "", ""
			if i < len(versions) {
				left = versions[i]
			}
			if i < len(right) {
				value = right[i]
			}
			c.line(PadRight(left, column) + "    " + value)
		}
	} else {
		for _, line := range packPieces(versions, c.inner, 4) {
			c.line(line)
		}
		for _, line := range packPieces(health, c.inner, 3) {
			c.line(line)
		}
	}
	if in.Concurrent && !concurrentResultAlreadyShown(in) {
		renderPlainText(c, strOr(in.ConcurrentNote, "Managed content sync paused; auth freshness remains active."))
	}
}

// systemQuiet reports that nothing in the system needs a look: every check,
// both versions and the sync are fine.
func systemQuiet(in ScreenInput) bool {
	if in.Concurrent {
		return false
	}
	for _, tone := range []Tone{in.EngineTone, in.WrapperTone} {
		if tone != "" && tone != ToneOK {
			return false
		}
	}
	for _, dot := range in.Dots {
		if dot.Name != "" && dot.Tone != ToneOK && dot.Tone != "" {
			return false
		}
	}
	return true
}

// concurrentResultAlreadyShown avoids repeating the exact pause explanation in
// both SYSTEM and the result footer. Distinct concurrent errors still retain a
// result footer so the important outcome is never hidden.
func concurrentResultAlreadyShown(in ScreenInput) bool {
	if !in.Concurrent {
		return false
	}
	note := strOr(in.ConcurrentNote, "Managed content sync paused; auth freshness remains active.")
	return CleanInline(in.ResultLabel) == CleanInline(note)
}

func policyNote(in ScreenInput) string {
	from := CleanInline(in.Launch.PolicyFrom)
	if from == "" || from == CleanInline(in.Model) {
		return ""
	}
	return "(policy: " + from + " → " + CleanInline(in.Model) + ")"
}

func renderContext(in ScreenInput) []string {
	parts := []string{}
	if in.HostFQDN != "" {
		parts = append(parts, CleanInline(in.HostFQDN))
	}
	if in.Insecure {
		parts = append(parts, "needs approval")
	} else if in.HostFQDN != "" {
		parts = append(parts, "trusted host")
	}
	if in.Lane != "" {
		parts = append(parts, CleanInline(in.Lane)+" lane")
	}
	if account := CleanInline(in.Launch.Account); account != "" {
		parts = append(parts, account)
	}
	model := CleanInline(in.Model)
	effort := CleanInline(in.Effort)
	if model != "" && effort != "" {
		model += "/" + effort
	}
	if model != "" {
		parts = append(parts, model)
	} else if effort != "" {
		parts = append(parts, "effort "+effort)
	}
	if in.BrowserOS {
		parts = append(parts, "BrowserOS")
	}
	if in.APICalls > 0 {
		parts = append(parts, CompactNumber(in.APICalls)+" calls")
	}
	return parts
}

func versionPiece(caps Caps, label, current, target string, tone Tone) string {
	if tone == "" {
		tone = ToneOK
	}
	current = strOr(CleanInline(current), "—")
	value := current
	if target = CleanInline(target); target != "" && tone != ToneOK {
		arrow := "→"
		if caps.Dumb || !caps.UTF8 {
			arrow = "->"
		}
		value += " " + arrow + " " + target
	}
	return styleTone(caps, tone, toneSymbol(caps, tone, false)) + " " +
		caps.Palette.Dim + label + caps.Palette.Reset + " " + value
}

func renderToneText(c card, tone Tone, text string) {
	renderToneTextLimited(c, tone, text, 0)
}

func renderPlainText(c card, text string) {
	for _, line := range WrapText(CleanInline(text), c.inner) {
		c.line(line)
	}
}

// renderPlainTextLimited prints wrapped text in the text ink, no symbol.
func renderPlainTextLimited(c card, text string, maxLines int) {
	text = CleanInline(text)
	if text == "" {
		return
	}
	available := max(1, c.inner)
	for _, line := range limitWrappedLines(WrapText(text, available), maxLines, available, c.caps) {
		c.line(line)
	}
}

func renderToneTextLimited(c card, tone Tone, text string, maxLines int) {
	text = CleanInline(text)
	if text == "" {
		return
	}
	if c.neb != nil && (tone == ToneWarn || tone == ToneFail) {
		renderNebulaAlert(c, tone, text, maxLines)
		return
	}
	symbol := toneSymbol(c.caps, tone, false)
	prefix := symbol + " "
	available := c.inner - VisibleWidth(prefix)
	if available < 1 {
		available = 1
	}
	lines := limitWrappedLines(WrapText(text, available), maxLines, available, c.caps)
	for i, line := range lines {
		if i == 0 {
			c.line(styleTone(c.caps, tone, prefix+line))
		} else {
			c.line(strings.Repeat(" ", VisibleWidth(prefix)) + styleTone(c.caps, tone, line))
		}
	}
}

// renderNebulaAlert draws a warning or failure behind a coloured side stripe:
// "▌ ! text", continuation lines keep the stripe. The tone symbol stays, so
// colour is never the only signal.
func renderNebulaAlert(c card, tone Tone, text string, maxLines int) {
	n := c.neb
	stripe, ink := n.warn, n.warn
	if tone == ToneFail {
		stripe, ink = n.fail, n.fail
	}
	symbol := toneSymbol(c.caps, tone, false)
	prefixWidth := 2 + VisibleWidth(symbol) + 1
	available := max(1, c.inner-prefixWidth)
	lines := limitWrappedLines(WrapText(text, available), maxLines, available, c.caps)
	for i, line := range lines {
		lead := paint(stripe, "▌") + " " + paintBold(stripe, symbol) + " "
		if i > 0 {
			lead = paint(stripe, "▌") + strings.Repeat(" ", prefixWidth-1)
		}
		c.line(lead + paint(ink, line))
	}
}

func richSeparator(caps Caps) string {
	if caps.Dumb || !caps.UTF8 {
		return " | "
	}
	return "  ·  "
}

// PrintMinimalScreen is deterministic, ANSI-free, and suitable for pipes,
// cron logs, dumb terminals, and the explicit --minimal mode.
func PrintMinimalScreen(w io.Writer, in ScreenInput) {
	printMinimalScreen(w, in, DetectCapsFor(w, in.Theme))
}

func printMinimalScreen(w io.Writer, in ScreenInput, caps Caps) {
	in = applyLaunch(normalizeScreen(in))
	needs := needsYou(in)
	tone := verdictOf(in, needs)
	fields := []string{"status=" + toneWord(tone)}
	if in.HostFQDN != "" {
		fields = append(fields, "host="+PlainInline(in.HostFQDN))
	}
	fields = append(fields,
		in.EngineName+"="+minimalVersion(in.EngineVersion, in.EngineTarget),
		"wrapper="+minimalVersion(in.WrapperVersion, in.WrapperTarget),
	)
	if in.Lane != "" {
		fields = append(fields, "lane="+PlainInline(in.Lane))
	}
	if in.Model != "" {
		model := PlainInline(in.Model)
		if in.Effort != "" {
			model += "/" + PlainInline(in.Effort)
		}
		fields = append(fields, "model="+model)
		if from := PlainInline(in.Launch.PolicyFrom); from != "" && from != PlainInline(in.Model) {
			fields = append(fields, "policy_from="+from)
		}
	} else if in.Effort != "" {
		fields = append(fields, "effort="+PlainInline(in.Effort))
	}
	if account := PlainInline(in.Launch.Account); account != "" {
		fields = append(fields, "account="+account)
	}
	if session := PlainInline(in.Launch.Session); session != "" {
		fields = append(fields, "session="+session)
	}
	if in.BrowserOS {
		fields = append(fields, "browseros=enabled")
	}
	if in.Insecure {
		fields = append(fields, "security=insecure")
	}
	if in.APICalls > 0 {
		fields = append(fields, "calls="+GroupedInt(in.APICalls))
	}
	printPlainLine(w, caps, in.Prefix+" | "+strings.Join(fields, " | "))

	// The verdict and its first next step come right after the header, then
	// what needs the operator, quota and activity; the checks close the output.
	printPlainLineLimited(w, caps, "result | "+PlainInline(verdictSentence(in, tone, needs)), 3)
	for _, item := range needs {
		if isLaunchProblemNeed(in, item) {
			continue // already printed as its own warning record below
		}
		printPlainLineLimited(w, caps, "needs_you | "+PlainInline(item.sentence()), 2)
	}
	for _, row := range in.QuotaRows {
		reset := ""
		if row.ResetAfter > 0 {
			reset = " | reset=" + ResetInText(row.ResetAfter)
		} else if row.ResetUnknown {
			reset = " | reset=unknown"
		}
		forecast := ""
		if row.Projection != "" {
			forecast = " | forecast=" + PlainInline(row.Projection)
		}
		line := fmt.Sprintf("quota | %s=%d%%%s%s%s", PlainInline(row.Label), clampPct(row.Used), reset, forecast, quotaFreshness(row))
		if elapsed, ok := row.elapsedFraction(); ok {
			line += fmt.Sprintf(" | elapsed=%.0f%%", 100*elapsed)
		}
		printPlainLine(w, caps, line)
	}
	for _, account := range in.QuotaAccounts {
		printPlainLine(w, caps, accountPlainLine(account))
	}
	if in.QuotaNote != "" {
		printPlainLine(w, caps, "quota | "+PlainInline(in.QuotaNote))
	}
	if !in.QuotaPace.Empty() {
		line := "pace"
		if verdict := PlainInline(in.QuotaPace.Verdict); verdict != "" {
			line += " | verdict=" + verdict
		}
		printPlainLine(w, caps, line+" | "+PlainInline(in.QuotaPace.Line))
	}
	if len(in.SessionRows) > 0 {
		parts := make([]string, 0, len(in.SessionRows))
		for _, row := range in.SessionRows {
			parts = append(parts, PlainInline(row.Label)+"="+GroupedInt(row.Count))
		}
		printPlainLine(w, caps, "activity | "+strings.Join(parts, " | "))
	}
	if comm := communicatorFields(in.Launch.Communicator); comm != "" {
		printPlainLine(w, caps, "communicator | "+comm)
	}
	if len(in.Dots) > 0 {
		health := make([]string, 0, len(in.Dots))
		for _, dot := range in.Dots {
			if dot.Name != "" {
				health = append(health, PlainInline(dot.Name)+"="+healthWord(dot))
			}
		}
		printPlainLine(w, caps, "health | "+strings.Join(health, " | "))
	}
	for _, problem := range in.Launch.Problems {
		printPlainLineLimited(w, caps, "warning | "+PlainInline(problem), 2)
	}
	if in.BypassPermissions {
		printPlainLine(w, caps, "warning | bypass permissions active (--dangerously-skip-permissions)")
	}
	if in.ConcurrentNote != "" && in.Concurrent {
		printPlainLine(w, caps, "notice | "+PlainInline(in.ConcurrentNote))
	}
	// Near the limit resets by itself: a notice, not a warning.
	for _, note := range []string{in.QuotaHot, in.QuotaWarn} {
		if note != "" {
			printPlainLine(w, caps, "notice | "+PlainInline(note))
		}
	}
	if in.QuotaBlock != "" {
		printPlainLine(w, caps, "blocked | "+PlainInline(in.QuotaBlock))
	}
	if path := PlainInline(in.ActionPath); path != "" {
		printPlainLine(w, caps, "path | "+path)
	}
}

// communicatorFields turns the card's "running · pid 1436 · 0 sessions"
// into the record's fields. PlainInline folds a "·" to "-", never to the
// record separator, so the split is explicit here.
func communicatorFields(summary string) string {
	var fields []string
	for _, part := range strings.Split(CleanInline(summary), "·") {
		if part = PlainInline(part); part != "" {
			fields = append(fields, part)
		}
	}
	return strings.Join(fields, " | ")
}

// QuotaNotice is the one quota sentence of a headless launch (cron,
// --execute): the near-limit sentence and the quota note, joined.
func QuotaNotice(hot, warn string) string {
	var parts []string
	for _, part := range []string{hot, warn} {
		if part = strings.TrimSpace(part); part != "" {
			parts = append(parts, part)
		}
	}
	return strings.Join(parts, "; ")
}

// isLaunchProblemNeed and the bypass item are already records of their own
// ("warning | ..."), so "needs you" lists only the rest.
func isLaunchProblemNeed(in ScreenInput, item NeedItem) bool {
	text := PlainInline(item.Text)
	if item.Command != "" {
		return false
	}
	for _, problem := range in.Launch.Problems {
		if PlainInline(problem) == text {
			return true
		}
	}
	return in.BypassPermissions && text == "Bypass permissions are on for this run"
}

func minimalVersion(current, target string) string {
	current = strOr(PlainInline(current), "unknown")
	target = PlainInline(target)
	if target != "" && target != current {
		return current + "->" + target
	}
	return current
}

func healthWord(dot HealthDot) string {
	if note := PlainInline(dot.Note); note != "" {
		return strings.ReplaceAll(note, " ", "_")
	}
	if dot.Updated && dot.Tone == ToneOK {
		return "updated"
	}
	switch dot.Tone {
	case ToneWarn:
		return "warn"
	case ToneFail:
		return "fail"
	case ToneDim:
		return "unknown"
	default:
		return "ok"
	}
}

func strOr(s, def string) string {
	if strings.TrimSpace(s) == "" {
		return def
	}
	return s
}

func quotaFreshness(row QuotaRow) string {
	if row.Stale {
		return " | stale=true"
	}
	return ""
}
