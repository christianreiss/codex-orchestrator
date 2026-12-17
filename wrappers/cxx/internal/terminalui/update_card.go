package terminalui

import (
	"fmt"
	"io"
	"os"
	"strings"
	"sync"
	"time"

	"golang.org/x/term"

	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/updateprogress"
)

// The update card is what `cxx update` draws on a capable terminal: one framed
// card in the family of doctor (docs/terminal-design.md, TD-15) with a row per
// component, repainted in place while the work runs and left as the settled
// result. Pipes, --minimal, dumb terminals and terminals too small for it keep
// the compact rows (StartUpdateRow, StartUpdateRun), byte for byte.

const (
	// updateCardMinColumns is the narrowest terminal that gets the card: below
	// it a row would have to give up its version or its words.
	updateCardMinColumns = 60
	// updateCardMinRows keeps the live block clear of the top of the screen.
	// The repaint moves the cursor up by the height of the block and cannot go
	// above the first row; the block is seven lines of frame and one per
	// component while it runs.
	updateCardMinRows = 16
)

// UpdateEngine names one engine's row: Name picks its persona colour ("codex",
// "claude", "grok", "kimi"), Label is what the row says ("Kimi Code").
type UpdateEngine struct {
	Name  string
	Label string
}

// UpdateCardOptions tune a card without changing what it says.
type UpdateCardOptions struct {
	// LabelWidth is the widest label of the host's engines. Frameless rows
	// align on it, so the wrapper's row and the engines' share one column.
	LabelWidth int
}

// UpdateCard is the display of one `cxx update`. It owns the wrapper's row and
// the engines' rows and chooses how to show them: the framed card, or the
// compact rows everywhere else.
type UpdateCard struct {
	mu     sync.Mutex
	w      io.Writer
	caps   Caps
	opt    UpdateCardOptions
	framed bool
	still  bool // CXX_REDUCED_MOTION: no spinner, repaint only on change
	clock  func() time.Time

	rows    []*UpdateRow // framed: the wrapper first, then the engines
	wrapper *UpdateRow
	runs    []*UpdateRun // frameless: the engines' blocks, closed with the card
	host    string

	began, ended time.Time
	frame        int
	lines        int  // lines of the block on screen
	painting     bool // the cursor is hidden and the painter runs
	closed       bool
	last         string // the frame on screen, for a still card
	labelW, verW int    // the columns only grow while the card is live

	stop, done chan struct{}
	once       sync.Once
}

// UpdateCardFits reports whether w can hold the framed card: a terminal with
// colour or without, in UTF-8 or ASCII, wide and tall enough.
func UpdateCardFits(w io.Writer, caps Caps) bool {
	if !caps.IsTTY || caps.Dumb || caps.Columns < updateCardMinColumns {
		return false
	}
	rows := terminalRows(w)
	return rows == 0 || rows >= updateCardMinRows
}

// terminalRows is the height of w when it is a terminal, else 0 (unknown).
func terminalRows(w io.Writer) int {
	f, ok := w.(*os.File)
	if !ok {
		return 0
	}
	if _, rows, err := term.GetSize(int(f.Fd())); err == nil && rows > 0 {
		return rows
	}
	return 0
}

// StartUpdateCard begins the display of an update on w. Nothing is drawn until
// the first row exists.
func StartUpdateCard(w io.Writer, caps Caps, opt UpdateCardOptions) *UpdateCard {
	if caps.Columns <= 0 {
		caps.Columns = 80
	}
	c := &UpdateCard{w: w, opt: opt, clock: time.Now, stop: make(chan struct{}), done: make(chan struct{})}
	c.framed = UpdateCardFits(w, caps)
	if c.framed {
		// A caller that builds its caps by hand may leave the frame glyphs out.
		if caps.BannerSym == (BannerGlyphs{}) {
			caps.BannerSym = bannerGlyphs(!caps.UTF8)
		}
		c.still = os.Getenv("CXX_REDUCED_MOTION") == "1"
	}
	c.caps = caps
	c.began = c.clock()
	return c
}

// Framed reports whether the framed card is the display right now: a frameless
// card, or one that has been handed off or closed, leaves the screen to the
// caller's own lines.
func (c *UpdateCard) Framed() bool {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.framed && !c.closed
}

// SetHost names the host in the card's facts line.
func (c *UpdateCard) SetHost(host string) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.host = CleanInline(host)
}

// Wrapper adds the row of the cxx wrapper itself. A continuation after the
// wrapper restarted has none: the old process left its own receipt.
func (c *UpdateCard) Wrapper(version string) *UpdateRow {
	c.mu.Lock()
	defer c.mu.Unlock()
	if !c.framed || c.closed {
		return startUpdateRow(c.w, c.caps, "cxx", "cxx", version, c.opt.LabelWidth)
	}
	row := &UpdateRow{caps: c.caps, label: "cxx", name: "cxx", version: version, event: updateprogress.Event{Phase: "checking"}, card: c}
	c.wrapper = row
	c.rows = append([]*UpdateRow{row}, c.rows...)
	c.begin()
	return row
}

// Announce lists the engines that follow the wrapper, so the framed card has
// its final height from the first frame and a row waits quietly until its
// engine starts. Any other card ignores it.
func (c *UpdateCard) Announce(engines []UpdateEngine) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if !c.framed || c.closed {
		return
	}
	for _, e := range engines {
		c.rows = append(c.rows, &UpdateRow{caps: c.caps, label: e.Label, name: e.Name, event: updateprogress.Event{Phase: "waiting"}, card: c})
	}
	if len(engines) > 0 {
		c.begin()
	}
}

// engineRow is the framed card's row for e: the announced one, or a new one.
// The caller holds c.mu.
func (c *UpdateCard) engineRow(e UpdateEngine, version string) *UpdateRow {
	for _, row := range c.rows {
		row.mu.Lock()
		same := row.name == e.Name && row.label == e.Label && row.event.Phase == "waiting" && !row.closed
		if same {
			row.event, row.version = updateprogress.Event{Phase: "checking"}, version
		}
		row.mu.Unlock()
		if same {
			return row
		}
	}
	row := &UpdateRow{caps: c.caps, label: e.Label, name: e.Name, version: version, event: updateprogress.Event{Phase: "checking"}, card: c}
	c.rows = append(c.rows, row)
	c.begin()
	return row
}

// Row returns one engine's row for an engine that is skipped without a check.
// On the framed card it is a line of the table; anywhere else it prints its own
// receipt the way a single row always did.
func (c *UpdateCard) Row(e UpdateEngine, version string) *UpdateRow {
	c.mu.Lock()
	defer c.mu.Unlock()
	if !c.framed || c.closed {
		return startUpdateRow(c.w, c.caps, e.Label, e.Name, version, c.opt.LabelWidth)
	}
	return c.engineRow(e, version)
}

// Engines returns one row per engine, in the order given.
func (c *UpdateCard) Engines(engines []UpdateEngine) []*UpdateRow {
	c.mu.Lock()
	defer c.mu.Unlock()
	if !c.framed || c.closed {
		run := startUpdateRun(c.w, c.caps, engines, c.opt.LabelWidth)
		c.runs = append(c.runs, run)
		rows := make([]*UpdateRow, len(engines))
		for i := range rows {
			rows[i] = run.Row(i)
		}
		return rows
	}
	rows := make([]*UpdateRow, len(engines))
	for i, e := range engines {
		rows[i] = c.engineRow(e, "")
	}
	return rows
}

// begin starts the painter with the first row. The caller holds c.mu.
func (c *UpdateCard) begin() {
	if c.painting {
		return
	}
	c.painting = true
	_, _ = io.WriteString(c.w, "\x1b[?25l")
	c.draw(false)
	go c.loop()
}

func (c *UpdateCard) loop() {
	defer close(c.done)
	interval := 90 * time.Millisecond
	if c.still {
		interval = 500 * time.Millisecond
	}
	ticker := time.NewTicker(interval)
	defer ticker.Stop()
	for {
		select {
		case <-c.stop:
			return
		case <-ticker.C:
			c.mu.Lock()
			if !c.closed {
				if !c.still {
					c.frame++
				}
				c.draw(false)
			}
			c.mu.Unlock()
		}
	}
}

// join stops the painter and waits for it; the caller does not hold c.mu.
func (c *UpdateCard) join() {
	c.mu.Lock()
	painting := c.painting
	c.mu.Unlock()
	if painting {
		close(c.stop)
		<-c.done
	}
}

// draw repaints the block in place. The caller holds c.mu.
func (c *UpdateCard) draw(final bool) {
	lines := c.compose(final)
	key := strings.Join(lines, "\n")
	if c.still && !final && key == c.last {
		return
	}
	c.last = key
	var b strings.Builder
	if c.lines > 0 {
		fmt.Fprintf(&b, "\x1b[%dA", c.lines)
	}
	for _, line := range lines {
		b.WriteString(progressClearLine)
		b.WriteString(line)
		b.WriteString("\n")
	}
	// A block that got shorter leaves its old last lines below the new one.
	if len(lines) < c.lines || final {
		b.WriteString("\x1b[J")
	}
	c.lines = len(lines)
	_, _ = io.WriteString(c.w, b.String())
}

// Handoff takes the card off the screen before the wrapper restarts into its
// successor, and leaves one finished line in its place. Whatever this process
// prints is frozen into this release and sits above the next release's card,
// so it is a notice, never a frame the other process would have to close. A
// card that is not framed keeps the row the caller already finished.
func (c *UpdateCard) Handoff() {
	c.mu.Lock()
	framed := c.framed
	c.mu.Unlock()
	if !framed {
		return
	}
	c.once.Do(func() {
		c.join()
		c.mu.Lock()
		defer c.mu.Unlock()
		c.closed = true
		var b strings.Builder
		if c.painting {
			if c.lines > 0 {
				fmt.Fprintf(&b, "\x1b[%dA", c.lines)
			}
			b.WriteString("\r\x1b[J\x1b[?25h")
		}
		if c.wrapper != nil {
			if s := c.wrapper.snapshot(); s.closed {
				b.WriteString(FormatNotice(c.caps, Notice{Prefix: "cxx", Topic: TopicUpdate, Tone: ToneDim, Message: "wrapper " + s.version + " " + s.status}))
			}
		}
		_, _ = io.WriteString(c.w, b.String())
	})
}

// Close settles the display: a framed card repaints once more as the finished
// result and gives the cursor back, the compact rows leave their receipts. Call
// it after the workers have joined and before anything else is written.
func (c *UpdateCard) Close() {
	c.mu.Lock()
	framed := c.framed
	c.mu.Unlock()
	if !framed {
		c.mu.Lock()
		runs := c.runs
		c.runs = nil
		c.mu.Unlock()
		for _, run := range runs {
			run.Close()
		}
		return
	}
	c.once.Do(func() {
		c.join()
		c.mu.Lock()
		defer c.mu.Unlock()
		c.closed = true
		c.ended = c.clock()
		for _, row := range c.rows {
			row.mu.Lock()
			if !row.closed {
				row.closed, row.tone, row.status = true, ToneFail, "interrupted"
			}
			row.mu.Unlock()
		}
		if c.painting {
			c.draw(true)
			_, _ = io.WriteString(c.w, "\x1b[?25h")
		}
	})
}

// rowSnap is one row as the card reads it: a copy taken under the row's lock.
type rowSnap struct {
	label, name, version string
	closed               bool
	tone                 Tone
	status               string
	event                updateprogress.Event
	quiet, updated       bool
	hint                 string
	problems             []string
}

func (r *UpdateRow) snapshot() rowSnap {
	r.mu.Lock()
	defer r.mu.Unlock()
	return rowSnap{label: r.label, name: r.name, version: r.version, closed: r.closed, tone: r.tone, status: r.status,
		event: r.event, quiet: r.quiet, updated: r.updated, hint: r.hint, problems: r.problems}
}

// updateSummary is what a set of rows adds up to. The verdict word, the
// sentence and the exit status of the command all follow from it: a row is
// "failed" or "attention" exactly when its job exits non-zero.
type updateSummary struct {
	total, done                       int
	failed, attention, updated, quiet []string
}

func summarize(snaps []rowSnap) updateSummary {
	s := updateSummary{total: len(snaps)}
	for _, r := range snaps {
		if !r.closed {
			continue
		}
		s.done++
		switch {
		case r.tone == ToneFail:
			s.failed = append(s.failed, r.label)
		case r.tone == ToneWarn && !r.quiet:
			s.attention = append(s.attention, r.label)
		case r.updated:
			s.updated = append(s.updated, r.label)
		case r.tone == ToneWarn:
			s.quiet = append(s.quiet, r.label)
		}
	}
	return s
}

// verdict is the tone and the word of the card's chip.
func (s updateSummary) verdict() (Tone, string) {
	switch {
	case len(s.failed) > 0:
		return ToneFail, "Failed"
	case len(s.attention) > 0:
		return ToneWarn, "Needs attention"
	case len(s.updated) > 0:
		return ToneOK, "Updated"
	case s.total > 0 && len(s.quiet) == s.total:
		return ToneDim, "Skipped"
	}
	return ToneOK, "Up to date"
}

// listPhrase names up to five components, one more than a host has engines,
// and counts beyond that.
func listPhrase(labels []string) string {
	switch n := len(labels); {
	case n == 0:
		return ""
	case n == 1:
		return labels[0]
	case n <= 5:
		return strings.Join(labels[:n-1], ", ") + " and " + labels[n-1]
	}
	return fmt.Sprintf("%d components", len(labels))
}

// sentence is the line under the title: what the run adds up to, in words.
func (c *UpdateCard) sentence(final bool, s updateSummary) string {
	ellipsis := updateText(c.caps, "…", "...")
	if !final {
		if s.total <= 1 {
			return "Checking for updates" + ellipsis
		}
		return fmt.Sprintf("%d of %d components finished", s.done, s.total)
	}
	var parts []string
	if n := len(s.failed); n > 0 {
		parts = append(parts, listPhrase(s.failed)+" failed.")
	}
	if n := len(s.attention); n > 0 {
		verb := " needs attention."
		if n > 1 {
			verb = " need attention."
		}
		parts = append(parts, listPhrase(s.attention)+verb)
	}
	if len(s.updated) > 0 {
		parts = append(parts, "Updated "+listPhrase(s.updated)+".")
	}
	switch {
	case len(parts) > 0:
	case s.total > 0 && len(s.quiet) == s.total:
		parts = append(parts, "Nothing was updated.")
	default:
		parts = append(parts, "All components are current.")
	}
	return strings.Join(parts, " ")
}

// updateElapsed is how long a run took: "3.4 s", "42 s", "1m 12s".
func updateElapsed(d time.Duration) string {
	if d < 0 {
		d = 0
	}
	if tenth := d.Round(100 * time.Millisecond); tenth < 10*time.Second {
		return fmt.Sprintf("%.1f s", tenth.Seconds())
	}
	d = d.Round(time.Second)
	if d < time.Minute {
		return fmt.Sprintf("%d s", int(d/time.Second))
	}
	return fmt.Sprintf("%dm %02ds", int(d/time.Minute), int(d%time.Minute/time.Second))
}

func updateSpinner(caps Caps, frame int) string {
	frames := []string{"⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"}
	if !caps.UTF8 {
		frames = []string{"|", "/", "-", "\\"}
	}
	return frames[frame%len(frames)]
}

// chip is the verdict word at the right of the title line, with its glyph.
func (c *UpdateCard) chip(final bool, s updateSummary) string {
	caps := c.caps
	if !final {
		glyph := updateSpinner(caps, c.frame)
		if c.still {
			glyph = toneSymbol(caps, ToneDim, false)
		}
		return caps.Palette.Info + caps.Palette.Bold + glyph + " Updating" + caps.Palette.Reset
	}
	tone, word := s.verdict()
	if word == "Updated" {
		return caps.Palette.Info + caps.Palette.Bold + toneSymbol(caps, ToneOK, true) + " " + word + caps.Palette.Reset
	}
	return styleTone(caps, tone, toneSymbol(caps, tone, false)+" "+word)
}

// compose is the whole block, one string per line. It is the only place the
// card's layout lives: the live repaint and the settled result differ in the
// verdict, the facts and what a long status may do (a live row stays on one
// line, a settled one wraps), nothing else. The caller holds c.mu.
func (c *UpdateCard) compose(final bool) []string {
	caps := c.caps
	snaps := make([]rowSnap, len(c.rows))
	for i, row := range c.rows {
		snaps[i] = row.snapshot()
	}
	sum := summarize(snaps)
	reset, dim, bold := caps.Palette.Reset, caps.Palette.Dim, caps.Palette.Bold

	buf := &strings.Builder{}
	cd := newCard(buf, caps)
	cd.top()
	header := caps.BannerColor() + "CXX" + reset + dim + "  /  " + reset + bold + "UPDATE" + reset
	cd.line(joinSides(header, c.chip(final, sum), cd.inner, caps))
	for _, line := range WrapText(c.sentence(final, sum), cd.inner) {
		cd.line(line)
	}
	var facts []string
	if c.host != "" {
		facts = append(facts, c.host)
	}
	// A still card has nothing that ticks: its live frames leave the elapsed
	// time out, so a frame differs from the last one only when something
	// happened. The settled card says how long it took.
	if final || c.still {
		noun := "components"
		if len(snaps) == 1 {
			noun = "component"
		}
		facts = append(facts, fmt.Sprintf("%d %s", len(snaps), noun))
	}
	if final {
		facts = append(facts, updateElapsed(c.ended.Sub(c.began)))
	} else if !c.still {
		facts = append(facts, updateElapsed(c.clock().Sub(c.began)))
	}
	for _, line := range packSeparatedPieces(facts, cd.inner, richSeparator(caps)) {
		cd.line(dim + line + reset)
	}
	cd.divider("Components")
	c.rowLines(cd, snaps, final)
	if final {
		var hints []string
		for _, s := range snaps {
			if s.closed && s.hint != "" && !containsString(hints, s.hint) {
				hints = append(hints, s.hint)
			}
		}
		if len(hints) > 0 {
			cd.divider("Guidance")
			for i, hint := range hints {
				printDoctorCardHint(cd, caps, fmt.Sprintf("%d", i+1), ToneWarn, hint)
			}
		}
	}
	cd.bottom()
	return strings.Split(strings.TrimSuffix(buf.String(), "\n"), "\n")
}

func containsString(list []string, s string) bool {
	for _, item := range list {
		if item == s {
			return true
		}
	}
	return false
}

// rowLines draws the components: glyph, name, version, then the words.
// Columns are measured from the rows, and while the card is live they only
// grow, so a row that learns its target does not shift the others.
func (c *UpdateCard) rowLines(cd card, snaps []rowSnap, final bool) {
	caps := c.caps
	ascii := caps.Dumb || !caps.UTF8
	glyphWidth := 1
	if ascii {
		glyphWidth = 2
	}
	labelW, verW := 5, 7
	for _, s := range snaps {
		labelW = max(labelW, VisibleWidth(CleanInline(s.label)))
		verW = max(verW, VisibleWidth(c.versionText(s.version)))
	}
	labelW, verW = min(labelW, 12), min(verW, 24)
	if !final {
		c.labelW, c.verW = max(c.labelW, labelW), max(c.verW, verW)
		labelW, verW = c.labelW, c.verW
	}
	indent := glyphWidth + 1 + labelW + 2 + verW + 2
	statusW := max(8, cd.inner-indent)
	reset := caps.Palette.Reset
	for _, s := range snaps {
		label := TruncateText(CleanInline(s.label), labelW, caps)
		label = c.labelStyle(s.name) + PadRight(label, labelW) + reset
		version := TruncateText(c.versionText(s.version), verW, caps)
		versionCell := c.styleVersion(version) + strings.Repeat(" ", max(0, verW-VisibleWidth(version)))
		var status []string
		if s.closed {
			status = c.statusLines(s, s.status, statusW, final)
		} else {
			status = []string{updateProgressText(caps, s.event, statusW)}
		}
		lead := c.rowGlyph(s, glyphWidth) + " " + label + "  " + versionCell + "  "
		for i, line := range status {
			if i == 0 {
				cd.line(lead + line)
				continue
			}
			cd.line(strings.Repeat(" ", indent) + line)
		}
	}
}

// statusLines is a settled row's words, in parts separated by " · ". The part
// that carries the trouble is coloured by its consequence: a failure
// destructive, a warning somebody has to act on amber. That is the first part
// ("update failed: …") unless the row names others with Problem, as a held
// sync does ("updated · sync paused: active session": "updated" is the text
// ink, the pause is amber). Parts after the first are context and stay muted;
// an informational skip is muted throughout. A live row keeps to one line; the
// settled card wraps between parts where it can, so a part is not torn apart
// while another fits beside it.
func (c *UpdateCard) statusLines(s rowSnap, status string, width int, final bool) []string {
	caps := c.caps
	ascii := caps.Dumb || !caps.UTF8
	reset, dim := caps.Palette.Reset, caps.Palette.Dim
	problemStyle := ""
	switch {
	case s.tone == ToneFail:
		problemStyle = tonePalette(caps, ToneFail)
	case s.tone == ToneWarn && !s.quiet:
		problemStyle = tonePalette(caps, ToneWarn)
	}
	clean := CleanInline(status)
	parts := strings.Split(clean, " · ")
	const separator = " · "
	styles := make([]string, len(parts))
	offset := 0
	for i, part := range parts {
		end := offset + len(part)
		problem := i == 0 && len(s.problems) == 0
		for _, p := range s.problems {
			if at := strings.Index(clean, p); at >= 0 && offset >= at && end <= at+len(p) {
				problem = true
			}
		}
		switch {
		case problem && s.quiet:
			styles[i] = dim
		case problem:
			styles[i] = problemStyle
		case i > 0 || s.quiet:
			styles[i] = dim
		}
		offset = end + len(separator)
	}
	sep := separator
	if ascii {
		for i := range parts {
			parts[i] = PlainInline(parts[i])
		}
		sep = " - "
	}
	style := func(i int, text string) string { return styles[i] + text + reset }
	if !final {
		// One line, cut at the width: style the part each rune belongs to.
		text := TruncateText(strings.Join(parts, sep), width, caps)
		var b strings.Builder
		rest := text
		for i, part := range parts {
			if rest == "" {
				break
			}
			if i > 0 {
				take := firstRunes(rest, len([]rune(sep)))
				b.WriteString(dim + take + reset)
				rest = strings.TrimPrefix(rest, take)
			}
			take := firstRunes(rest, len([]rune(part)))
			b.WriteString(style(i, take))
			rest = strings.TrimPrefix(rest, take)
		}
		return []string{b.String()}
	}
	// A part that starts a line of its own wears the separator's dot, so the
	// reader sees a new part and not the rest of the sentence before it.
	bullet := "· "
	if ascii {
		bullet = "- "
	}
	var lines []string
	var cur strings.Builder
	curWidth := 0
	flush := func() {
		if curWidth > 0 {
			lines = append(lines, cur.String())
		}
		cur.Reset()
		curWidth = 0
	}
	for i, part := range parts {
		if part == "" {
			continue
		}
		if curWidth > 0 && curWidth+VisibleWidth(sep)+VisibleWidth(part) <= width {
			cur.WriteString(dim + sep + reset + style(i, part))
			curWidth += VisibleWidth(sep) + VisibleWidth(part)
			continue
		}
		flush()
		lead := ""
		if i > 0 {
			lead = bullet
		}
		leadWidth := VisibleWidth(lead)
		wrapped := WrapText(part, max(1, width-leadWidth))
		for j, w := range wrapped {
			text := style(i, w)
			switch {
			case j == 0 && lead != "":
				text = dim + lead + reset + text
			case lead != "":
				text = strings.Repeat(" ", leadWidth) + text
			}
			if j < len(wrapped)-1 {
				lines = append(lines, text)
				continue
			}
			// What follows may share the last line of this part.
			cur.WriteString(text)
			curWidth = leadWidth + VisibleWidth(w)
		}
	}
	flush()
	if len(lines) == 0 {
		return []string{""}
	}
	return lines
}

// firstRunes is the first n runes of s.
func firstRunes(s string, n int) string {
	r := []rune(s)
	if n > len(r) {
		n = len(r)
	}
	return string(r[:n])
}

// versionText is a row's version as plain text: "1.0.0 → 1.0.1" or "1.0.0".
func (c *UpdateCard) versionText(version string) string {
	version = CleanInline(version)
	if c.caps.Dumb || !c.caps.UTF8 {
		version = PlainInline(version)
	}
	return version
}

// styleVersion keeps the version being left in the text ink, the arrow quiet
// and the version being reached in bold.
func (c *UpdateCard) styleVersion(plain string) string {
	for _, arrow := range []string{" → ", " -> "} {
		if from, to, ok := strings.Cut(plain, arrow); ok {
			return from + c.caps.Palette.Dim + arrow + c.caps.Palette.Reset + c.caps.Palette.Bold + to + c.caps.Palette.Reset
		}
	}
	return plain
}

// labelStyle is the colour of a component's name: an engine's persona colour,
// the wrapper's bold text ink (docs/terminal-design.md, TD-4).
func (c *UpdateCard) labelStyle(name string) string {
	if name == "" || name == "cxx" {
		return c.caps.Palette.Bold
	}
	return engineCaps(c.caps, name).BannerColor()
}

// rowGlyph is the one-cell mark in front of a row: the spinner while it works,
// then its tone. A failure outranks a warning someone must act on, which
// outranks "updated"; a muted warning (nothing to do) reads as information.
func (c *UpdateCard) rowGlyph(s rowSnap, width int) string {
	caps := c.caps
	var sym, col string
	switch {
	case !s.closed && strings.HasPrefix(s.event.Phase, "waiting"):
		sym, col = toneSymbol(caps, ToneDim, false), caps.Palette.Dim
	case !s.closed:
		sym, col = updateSpinner(caps, c.frame), caps.Palette.Info
		if c.still {
			sym = toneSymbol(caps, ToneDim, false)
		}
	case s.tone == ToneFail:
		sym, col = toneSymbol(caps, ToneFail, false), tonePalette(caps, ToneFail)
	case s.tone == ToneWarn && !s.quiet:
		sym, col = toneSymbol(caps, ToneWarn, false), tonePalette(caps, ToneWarn)
	case s.updated:
		sym, col = toneSymbol(caps, ToneOK, true), caps.Palette.Info+caps.Palette.Bold
	case s.tone == ToneWarn:
		sym, col = toneSymbol(caps, ToneDim, false), caps.Palette.Dim
	default:
		sym, col = toneSymbol(caps, ToneOK, false), tonePalette(caps, ToneOK)
	}
	return col + sym + caps.Palette.Reset + strings.Repeat(" ", max(0, width-VisibleWidth(sym)))
}

// updateProgressText is what a running row says, fitted to width: the phase,
// or for a measured download the share, a bar and the bytes.
func updateProgressText(caps Caps, ev updateprogress.Event, width int) string {
	artifact := ""
	if ev.Artifact != "" {
		artifact = CleanInline(ev.Artifact) + " "
	}
	phase := CleanInline(ev.Phase)
	if phase == "downloading" && ev.Total > 0 {
		percent := max(0, min(100, int(100*float64(ev.Bytes)/float64(ev.Total))))
		sizes := updateBytes(ev.Bytes) + "/" + updateBytes(ev.Total)
		for _, verb := range []string{"downloading ", ""} {
			for _, barWidth := range []int{16, 10, 6, 0} {
				text := artifact + verb + fmt.Sprintf("%3d%%", percent)
				if barWidth > 0 {
					text += " " + buildBar(caps, percent, barWidth, ToneOK)
				}
				text += " " + sizes
				if VisibleWidth(text) <= width {
					return text
				}
			}
		}
		return TruncateText(artifact+fmt.Sprintf("%d%%", percent), width, caps)
	}
	text := artifact + phase
	if phase == "downloading" && ev.Bytes > 0 {
		text += " " + updateBytes(ev.Bytes)
	}
	return TruncateText(text, width, caps)
}
