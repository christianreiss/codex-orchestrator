package terminalui

import (
	"fmt"
	"io"
	"math"
	"strings"
	"time"
)

// BarWidth is the visible width of a quota bar in cells.
const BarWidth = 24

// QuotaRow describes one quota bar (5h, weekly, daily allowance, …).
type QuotaRow struct {
	Stale          bool   // Last reported values are context, not a current verdict.
	Label          string // "5h", "weekly", "⚡ 5h", …
	Used           int    // 0..100
	ResetAfter     time.Duration
	WindowDuration time.Duration // Zero when the full reset window is unknown.
	ResetUnknown   bool          // The reset time was not reported; shown in the reset column instead of a note line.
	Lane           string        // "normal" | "spark"  (informational)
	Note           string        // free-form trailing dim text
	Projection     string        // pre-rendered " ~100% in ~2d 5h, before reset" (red) when set
	ProjectionTone Tone          // dim for benign projections, warn/fail when thresholds are crossed
	Projected      int           // forecast % at reset behind Projection; 0 = none (draws the nebula forecast ghost)
	WarnAtPct      int           // default 80; kept for callers, no longer a colour band (needs.go)
	BlockAtPct     int           // default 95: the limit; a row at or above it says "at limit"
	// NoRoom marks a launch that is quota-blocked: no account of the engine
	// has room. Only then does a row at its limit take the danger colour.
	NoRoom bool
}

func (row QuotaRow) elapsedFraction() (float64, bool) {
	if row.Stale || row.ResetUnknown || row.ResetAfter <= 0 || row.ResetAfter > row.WindowDuration {
		return 0, false
	}
	return float64(row.WindowDuration-row.ResetAfter) / float64(row.WindowDuration), true
}

// PrintQuotaRow renders one responsive quota row. Forecast/detail text stays
// inline when it fits and reflows onto indented continuation lines otherwise.
func PrintQuotaRow(w io.Writer, caps Caps, row QuotaRow) {
	width := 80
	if caps.IsTTY && caps.Columns > 0 {
		width = min(width, caps.Columns-1)
	}
	fmt.Fprint(w, canvasBlock(caps, strings.Join(formatQuotaLines(caps, row, width), "\n")+"\n"))
}

// quotaDisplayLabel spells a quota window the way the console and the phone
// app do (docs/contracts/status-terms.json, quota_window): "5-hour",
// "Weekly", "Monthly". Compact output keeps the machine keys (5h, weekly).
func quotaDisplayLabel(label string) string {
	words := strings.Fields(label)
	for i, w := range words {
		switch strings.ToLower(w) {
		case "5h":
			words[i] = "5-hour"
		case "weekly", "7d":
			words[i] = "Weekly"
		case "monthly":
			words[i] = "Monthly"
		}
	}
	if len(words) > 0 {
		r := []rune(words[0])
		words[0] = strings.ToUpper(string(r[:1])) + string(r[1:])
	}
	return strings.Join(words, " ")
}

// QuotaWindowName is the contract's name of a quota window for a label or
// the start of a sentence: "5h" reads "5-hour", "weekly" reads "Weekly".
func QuotaWindowName(label string) string { return quotaDisplayLabel(CleanInline(label)) }

// WindowWords names a quota window of length d the way the contract does:
// "5-hour" for the five-hour window, "weekly" for seven days and "monthly"
// for thirty, else the length and the word window ("2h window").
func WindowWords(d time.Duration) string {
	switch d {
	case 5 * time.Hour:
		return "5-hour"
	case 7 * 24 * time.Hour:
		return "weekly"
	case 30 * 24 * time.Hour:
		return "monthly"
	}
	return DurationShort(d) + " window"
}

// QuotaWindowProse is the same name inside a sentence: "5-hour", "weekly",
// "monthly".
func QuotaWindowProse(label string) string {
	name := QuotaWindowName(label)
	switch name {
	case "Weekly", "Monthly":
		return strings.ToLower(name)
	}
	return name
}

// formatQuotaLines adapts the graph to the available width. Usage and reset
// remain on the primary line; a forecast that cannot fit in full moves to a
// semantic, width-bounded continuation line instead of being ellipsized.
func formatQuotaLines(caps Caps, row QuotaRow, width int) []string {
	label := quotaDisplayLabel(CleanInline(row.Label))
	if caps.Dumb || !caps.UTF8 {
		label = strings.ReplaceAll(label, "⚡", "spark")
	}
	labelWidth := 10
	if width < 54 {
		labelWidth = 6
	}
	lines := []string{}
	if VisibleWidth(label) > labelWidth {
		// Preserve distinct window names (notably Spark weekly) in narrow
		// layouts instead of making different quotas share an ellipsis.
		lines = append(lines, WrapText(label, width)...)
		label = ""
	}
	label = PadRight(label, labelWidth)

	pct := fmt.Sprintf("%3d%%", clampPct(row.Used))
	tone := quotaTone(row.Used, row.BlockAtPct, row.NoRoom)
	if row.Stale {
		tone = ToneDim
		caps.Palette.OK = caps.Palette.Dim
		caps.Palette.Warn = caps.Palette.Dim
		caps.Palette.Fail = caps.Palette.Dim
		caps.Palette.Bold = ""
	}
	pctCol := consequencePalette(caps, tone)
	resetTxt := ""
	if row.ResetAfter > 0 {
		resetTxt = "  reset " + ResetInText(row.ResetAfter)
	} else if row.ResetUnknown {
		resetTxt = "  " + caps.Palette.Dim + "reset unknown" + caps.Palette.Reset
	}
	if atLimit(row.Used, row.BlockAtPct) && !row.Stale {
		// A full window says so in words; colour alone never does.
		resetTxt = "  at limit" + strings.Replace(resetTxt, "  ", " · ", 1)
	}
	// The reset words never push the row past the terminal: when the bar
	// would shrink below a readable width they move to their own line.
	resetLine := ""
	if width-labelWidth-VisibleWidth(pct)-VisibleWidth(resetTxt)-4 < 4 && resetTxt != "" {
		resetLine, resetTxt = strings.TrimLeft(resetTxt, " "), ""
	}
	barWidth := min(42, max(1, width-labelWidth-VisibleWidth(pct)-VisibleWidth(resetTxt)-4))
	var bar string
	if neb := newNebula(caps); neb != nil {
		spec := nebulaBarSpec{Used: row.Used, Width: barWidth, Elapsed: -1, Projected: row.Projected, Tone: ToneDim, Level: tone, AtLimit: tone == ToneFail, Stale: row.Stale}
		if elapsed, ok := row.elapsedFraction(); ok {
			spec.Elapsed = elapsed
		}
		bar = neb.bar(spec)
	} else if elapsed, ok := row.elapsedFraction(); ok {
		bar = buildPacedBar(caps, row.Used, barWidth, elapsed, tone == ToneFail)
	} else {
		bar = buildBar(caps, row.Used, barWidth, tone)
	}
	line := fmt.Sprintf("%s  %s%s%s  %s%s",
		label,
		pctCol, pct, caps.Palette.Reset,
		bar,
		resetTxt,
	)
	if resetLine != "" {
		indent := strings.Repeat(" ", min(labelWidth+2, max(0, width-VisibleWidth(resetLine))))
		lines = append(lines, line)
		line = truncateVisible(indent+resetLine, width)
	}

	note := CleanInline(row.Note)
	// A forecast is advisory and resets by itself: always quiet information.
	noteTone := ToneDim
	if row.Projection != "" {
		note = "forecast " + CleanInline(row.Projection)
	}
	if row.Stale {
		noteTone = ToneDim
		if note == "" {
			note = "last reported; awaiting refresh"
		}
	}
	if note == "" {
		return append(lines, line)
	}

	marker := ""
	decorated := marker + styleTone(caps, noteTone, note)
	remaining := width - VisibleWidth(line) - 2
	if remaining >= 12 && VisibleWidth(decorated) <= remaining {
		return append(lines, line+"  "+decorated)
	}

	indentWidth := labelWidth + 2
	if indentWidth >= width {
		indentWidth = 0
	}
	textWidth := width - indentWidth - VisibleWidth(marker)
	if textWidth < 1 {
		textWidth = 1
	}
	lines = append(lines, line)
	indent := strings.Repeat(" ", indentWidth)
	for i, wrapped := range WrapText(note, textWidth) {
		lineMarker := marker
		if i > 0 {
			lineMarker = strings.Repeat(" ", VisibleWidth(marker))
		}
		lines = append(lines, indent+lineMarker+styleTone(caps, noteTone, wrapped))
	}
	return lines
}

// BuildBar renders the fill string in the quota colour: room is primary blue
// at every level (docs/terminal-design.md, TD-3).
func BuildBar(caps Caps, pct int) string {
	return buildBar(caps, pct, BarWidth, ToneOK)
}

// barFill is the glyph of a bar's filled cells. With colour the thin "━"
// fill and the "─" track differ by colour; without it (NO_COLOR) they would
// differ by a hairline, so the fill is a full block. ASCII keeps "#" and "-".
func barFill(caps Caps) string {
	if caps.Palette.Reset == "" && caps.UTF8 && !caps.Dumb {
		return "█"
	}
	return caps.BannerSym.BarFill
}

func buildBar(caps Caps, pct, width int, tone Tone) string {
	pct = clampPct(pct)
	if width < 1 {
		width = 1
	}
	filled := (pct*width + 50) / 100
	if filled > width {
		filled = width
	}
	col := consequencePalette(caps, tone)
	return col + strings.Repeat(barFill(caps), filled) + caps.Palette.Reset +
		caps.Palette.Dim + strings.Repeat(caps.BannerSym.BarEmpty, width-filled) + caps.Palette.Reset
}

func buildPacedBar(caps Caps, pct, width int, elapsed float64, atLimit bool) string {
	filled := (clampPct(pct)*width + 50) / 100
	target := int(math.Round(elapsed * float64(width)))
	// Place the tick at the end of the target segment so it leaves the
	// first amber cell visible when the fill is just beyond the target.
	tickAt := max(0, target-1)
	tick := "|"
	if caps.UTF8 && !caps.Dumb {
		tick = "│"
	}
	var bar strings.Builder
	start := 0
	appendCells := func(end int, glyph, color string) {
		if end <= start {
			return
		}
		if tickAt >= start && tickAt < end {
			bar.WriteString(color + strings.Repeat(glyph, tickAt-start) + caps.Palette.Reset)
			bar.WriteString(caps.Palette.Bold + tick + caps.Palette.Reset)
			start = tickAt + 1
		}
		if end > start {
			bar.WriteString(color + strings.Repeat(glyph, end-start) + caps.Palette.Reset)
		}
		start = end
	}
	if atLimit {
		appendCells(filled, barFill(caps), tonePalette(caps, ToneFail))
	} else {
		// The whole fill is the primary colour; pace is the tick and the
		// muted note, never a second fill colour.
		appendCells(filled, barFill(caps), consequencePalette(caps, ToneOK))
	}
	appendCells(width, caps.BannerSym.BarEmpty, caps.Palette.Dim)
	return bar.String()
}

// PrintQuotaReason prints a warning (!) or failure (×) note line in its tone.
func PrintQuotaReason(w io.Writer, caps Caps, sym, text string, tone Tone) {
	col := tonePalette(caps, tone)
	icon := sym
	switch tone {
	case ToneWarn:
		if sym == "" {
			icon = caps.BannerSym.IconWarn
		}
	case ToneFail:
		if sym == "" {
			icon = caps.BannerSym.IconFail
		}
	}
	printToneLines(w, caps, col, icon, text)
}

// printToneLines prints "  <icon> text" in one colour. A terminal wraps the
// text under itself so no painted line runs past the edge; pipes and logs
// keep one record per line.
func printToneLines(w io.Writer, caps Caps, col, icon, text string) {
	lead := "  " + icon + " "
	lines := []string{text}
	if caps.IsTTY && caps.Columns > 0 {
		lines = WrapText(text, max(8, caps.Columns-1-VisibleWidth(lead)))
	}
	for i, line := range lines {
		head := strings.Repeat(" ", VisibleWidth(lead))
		if i == 0 {
			head = lead
		}
		fmt.Fprintln(w, onCanvas(caps, col+head+line+caps.Palette.Reset))
	}
}

func clampPct(v int) int {
	if v < 0 {
		return 0
	}
	if v > 100 {
		return 100
	}
	return v
}

// atLimit reports a window at or above its limit (95 when none is set).
func atLimit(pct, block int) bool {
	if block == 0 {
		block = 95
	}
	return pct >= block
}

// quotaTone colours a quota figure by consequence, not by level: room left is
// the primary blue at every level, because near the limit resets by itself
// (operator rule, needs.go). Only a window at its limit while no account of
// the engine has room, which blocks the launch, takes the danger colour.
func quotaTone(pct, block int, noRoom bool) Tone {
	if noRoom && atLimit(pct, block) {
		return ToneFail
	}
	return ToneOK
}

// consequencePalette colours a quota figure by what it means for the
// operator: room left is the primary (info) blue, never the success green;
// the danger colour only when the launch is blocked (quotaTone).
func consequencePalette(caps Caps, tone Tone) string {
	if tone == ToneOK && caps.Palette.Info != "" {
		return caps.Palette.Info + caps.Palette.Bold
	}
	return tonePalette(caps, tone)
}

func tonePalette(caps Caps, tone Tone) string {
	switch tone {
	case ToneWarn:
		return caps.Palette.Warn + caps.Palette.Bold
	case ToneFail:
		return caps.Palette.Fail + caps.Palette.Bold
	case ToneDim:
		return caps.Palette.Dim
	default:
		return caps.Palette.OK + caps.Palette.Bold
	}
}

// ProjectUsage extrapolates current %used to the end of the reset window.
// Returns the projected end-of-window % (may be > 100).
//
// Projection is suppressed until at least five minutes and 1% of the window
// have elapsed; a first telemetry sample is not a burn-rate trend.
// elapsed = limitSeconds - resetAfterSeconds.
// rate    = used/elapsed.
// projected = used + rate*resetAfter.
func ProjectUsage(used int, limitSeconds, resetAfterSeconds int64) int {
	if used <= 0 || limitSeconds <= 0 || resetAfterSeconds <= 0 {
		return used
	}
	if !ProjectionReady(limitSeconds, resetAfterSeconds) {
		return used
	}
	elapsed := limitSeconds - resetAfterSeconds
	rate := float64(used) / float64(elapsed)
	return int(float64(used) + rate*float64(resetAfterSeconds))
}

// ProjectionReady rejects near-fresh windows where a single percent consumed
// over seconds would extrapolate into a meaningless alarm.
func ProjectionReady(limitSeconds, resetAfterSeconds int64) bool {
	if limitSeconds <= 0 || resetAfterSeconds <= 0 {
		return false
	}
	elapsed := limitSeconds - resetAfterSeconds
	minimum := limitSeconds / 100
	if minimum < int64(5*time.Minute/time.Second) {
		minimum = int64(5 * time.Minute / time.Second)
	}
	return elapsed >= minimum
}

// ProjectETA returns the time-to-100% at the current burn rate, only if
// projection >= 100. Returns 0 when not applicable.
func ProjectETA(used int, limitSeconds, resetAfterSeconds int64) time.Duration {
	if used <= 0 || used >= 100 || limitSeconds <= 0 || resetAfterSeconds <= 0 {
		return 0
	}
	projected := ProjectUsage(used, limitSeconds, resetAfterSeconds)
	if projected < 100 {
		return 0
	}
	elapsed := limitSeconds - resetAfterSeconds
	rate := float64(used) / float64(elapsed)
	if rate <= 0 {
		return 0
	}
	remaining := float64(100 - used)
	secsToHit := remaining / rate
	return time.Duration(secsToHit) * time.Second
}

// QuotaCompare is one provider row of a side-by-side quota comparison.
type QuotaCompare struct {
	Label     string
	Used      int           // 0..100
	Projected int           // estimated % at reset; 0 = no forecast
	Window    time.Duration // 0 = unknown
	ResetIn   time.Duration // 0 = unknown
	Age       time.Duration // time since the measurement
	// Detail replaces the window/reset/age metadata, e.g. for one account of
	// a provider pool ("5h 12% · 7d 87%", "in use").
	Detail []string
}

// QuotaCompareLines renders aligned bar rows for comparing providers:
//
//	Codex (cdx)  ━━━━━━━━━━━━━━━━━━━─  94%  7d window · reset unknown · read 12m ago
//	Claude (clx)  ━━━━━━━─────────────  35%  7d window · reset unknown · read 1m ago
//
// The bar shrinks to fit width; metadata that still does not fit moves to an
// indented continuation lines. Callers use this only on rich destinations.
func QuotaCompareLines(caps Caps, rows []QuotaCompare, width int) []string {
	p := caps.Palette
	labelWidth := 0
	sep := p.Dim + " · " + p.Reset
	if !caps.UTF8 || caps.Dumb {
		sep = p.Dim + " - " + p.Reset
	}
	metas := make([][]string, len(rows))
	metaWidth := 0
	for i, r := range rows {
		labelWidth = max(labelWidth, VisibleWidth(inlineFor(caps, r.Label)))
		metas[i] = r.meta(caps)
		metaWidth = max(metaWidth, VisibleWidth(strings.Join(metas[i], sep)))
	}
	// label + gap + bar + gap + "100%" + gap + meta
	// Keep every row's detail on its own line where it fits: the bar gives
	// way down to 4 cells before any detail moves to a second line.
	barWidth := min(width-labelWidth-metaWidth-10, 20)
	if barWidth < 4 {
		barWidth = 10
	}
	// The head row (label, bar, percentage) must fit on its own; on narrow
	// terminals the bar shrinks and finally disappears rather than overflow.
	barWidth = min(barWidth, width-labelWidth-8)
	lines := make([]string, 0, len(rows))
	for i, r := range rows {
		pct := fmt.Sprintf("%3d%%", clampPct(r.Used))
		bar := ""
		if barWidth >= 3 {
			bar = buildBar(caps, r.Used, barWidth, ToneOK) + "  "
		}
		head := p.Bold + PadRight(inlineFor(caps, r.Label), labelWidth) + p.Reset + "  " +
			bar + consequencePalette(caps, ToneOK) + pct + p.Reset
		if meta := strings.Join(metas[i], sep); VisibleWidth(head)+2+VisibleWidth(meta) <= width {
			lines = append(lines, head+"  "+meta)
			continue
		}
		lines = append(lines, head)
		// Hang metadata under the bar, unless a single part would then overflow
		// a narrow terminal; drop the indent first, truncate as a last resort.
		hang := labelWidth + 2
		for _, part := range metas[i] {
			if hang+VisibleWidth(part) > width {
				hang = 0
			}
		}
		indent := strings.Repeat(" ", hang)
		cur := ""
		for _, part := range metas[i] {
			if VisibleWidth(part) > width {
				part = TruncateText(part, width, caps)
			}
			if cur != "" && hang+VisibleWidth(cur+sep+part) > width {
				lines = append(lines, indent+cur)
				cur = ""
			}
			if cur != "" {
				cur += sep
			}
			cur += part
		}
		lines = append(lines, indent+cur)
	}
	return lines
}

func (r QuotaCompare) meta(caps Caps) []string {
	p := caps.Palette
	var parts []string
	if len(r.Detail) > 0 {
		for _, part := range r.Detail {
			if part = inlineFor(caps, part); part != "" {
				parts = append(parts, p.Dim+part+p.Reset)
			}
		}
		return parts
	}
	if r.Window > 0 {
		parts = append(parts, p.Dim+WindowWords(r.Window)+p.Reset)
	}
	if r.Projected > 0 {
		// A forecast is advisory and resets by itself: quiet information at
		// every level, like the card's forecast note (TD-10).
		parts = append(parts, p.Dim+fmt.Sprintf("~%d%% at reset", r.Projected)+p.Reset)
	}
	reset := "reset unknown"
	if r.ResetIn > 0 {
		reset = "resets in " + ResetInText(r.ResetIn)
	}
	// The age says what it measures: on a narrow prompt it wraps onto a line
	// of its own, where a bare "12m ago" would read as nothing in particular.
	parts = append(parts, p.Dim+reset+p.Reset, p.Dim+"read "+DurationShort(r.Age)+" ago"+p.Reset)
	return parts
}
