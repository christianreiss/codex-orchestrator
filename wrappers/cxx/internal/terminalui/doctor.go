package terminalui

import (
	"fmt"
	"io"
	"strings"
	"time"
	"unicode"
)

// DoctorRow is one diagnostic in a doctor report.
type DoctorRow struct {
	Label string
	Tone  Tone
	Value string
	// Hint is this check's own Guidance step. A warning row without one has
	// nothing the operator can do, so it is read as muted information, never
	// as "!", and it is not counted (operator rule C1, DoctorTone).
	// Report-level Hints are general steps; they do not make a row a warning.
	Hint string
}

// DoctorReport is the structured input to PrintDoctor.
type DoctorReport struct {
	Engine string
	When   time.Time
	Rows   []DoctorRow
	Hints  []string
	Result DoctorRow
}

// PrintDoctor renders a responsive card on capable terminals and a compact,
// ANSI-free report for pipes and dumb terminals.
func PrintDoctor(w io.Writer, caps Caps, report DoctorReport) {
	caps = engineCaps(caps, report.Engine)
	if !caps.IsTTY || caps.Dumb || caps.Columns < minRichColumns {
		printDoctorASCII(w, caps, report)
		return
	}
	printDoctorCard(w, caps, report)
}

// DoctorTone is the tone a doctor row is read with: a warning without its
// own Guidance step (Hint) is information, the muted "·", never "!". The
// card's counts, the verdict callers compute and the exit status all use it,
// so a title never says "Needs attention" above zero warnings.
func DoctorTone(row DoctorRow) Tone {
	if row.Tone == ToneWarn && strings.TrimSpace(row.Hint) == "" {
		return ToneDim
	}
	return row.Tone
}

// doctorRows returns the rows as the operator reads them (DoctorTone).
func doctorRows(report DoctorReport) []DoctorRow {
	rows := make([]DoctorRow, len(report.Rows))
	for i, row := range report.Rows {
		row.Tone = DoctorTone(row)
		rows[i] = row
	}
	return rows
}

// doctorHints is the Guidance list: the report's steps, then each check's own.
// Commands are plain text: the card never wraps them in backticks.
func doctorHints(report DoctorReport) []string {
	var hints []string
	for _, hint := range report.Hints {
		hints = append(hints, PlainInline(strings.ReplaceAll(hint, "`", "")))
	}
	for _, row := range report.Rows {
		if row.Hint != "" {
			hints = append(hints, PlainInline(strings.ReplaceAll(row.Hint, "`", "")))
		}
	}
	return hints
}

func printDoctorCard(w io.Writer, caps Caps, report DoctorReport) {
	c := newFrame(w, caps)
	engine := strings.ToUpper(CleanInline(report.Engine))
	if engine == "" {
		engine = "CLI"
	}
	brand := caps.BannerColor() + engine + caps.Palette.Reset
	title := caps.Palette.Bold + "DOCTOR" + caps.Palette.Reset
	header := brand + caps.Palette.Dim + "  /  " + caps.Palette.Reset + title
	rows := doctorRows(report)
	hints := doctorHints(report)
	// The verdict word sits at the right of the title line, as on the launch
	// card; the date is a muted fact further down.
	verdictTone := report.Result.Tone
	if verdictTone == "" {
		verdictTone = ToneOK
	}
	outcome := styleTone(caps, verdictTone, toneSymbol(caps, verdictTone, false)+" "+verdictWord(verdictTone))

	c.top()
	c.line(joinSides(header, outcome, c.inner, caps))
	passed, warnings, failed := 0, 0, 0
	for _, row := range rows {
		switch row.Tone {
		case ToneFail:
			failed++
		case ToneWarn:
			warnings++
		case ToneOK:
			passed++
		}
	}
	counts := []string{fmt.Sprintf("%d passed", passed)}
	if warnings > 0 {
		label := "warnings"
		if warnings == 1 {
			label = "warning"
		}
		counts = append(counts, fmt.Sprintf("%d %s", warnings, label))
	}
	if failed > 0 {
		counts = append(counts, fmt.Sprintf("%d failed", failed))
	}
	if when := formatDoctorTime(report.When); when != "" {
		counts = append(counts, "checked "+when)
	}
	for _, line := range packSeparatedPieces(counts, c.inner, richSeparator(caps)) {
		c.line(caps.Palette.Dim + line + caps.Palette.Reset)
	}
	if report.Result.Value != "" {
		if report.Result.Tone == ToneOK || report.Result.Tone == "" {
			// Ready is the verdict word's tick alone (D-R1).
			renderPlainTextLimited(c, report.Result.Value, 0)
		} else {
			renderToneText(c, report.Result.Tone, report.Result.Value)
		}
	}
	c.divider("Checks")

	labelWidth := doctorLabelWidth(report)
	for _, row := range rows {
		printDoctorCardRow(c, caps, labelWidth, row)
	}

	if len(hints) > 0 || warnings > 0 || failed > 0 {
		c.divider("Guidance")
		printDoctorCardGuidance(c, caps, report, hints)
	}
	c.bottom()
}

func printDoctorCardRow(c card, caps Caps, labelWidth int, row DoctorRow) {
	label := CleanInline(row.Label)
	if label == "" {
		label = "Check"
	}
	label = TruncateText(sentenceCase(label), labelWidth, caps)
	label = PadRight(label, labelWidth)

	// Sentence-case names in the muted ink, like the launch card's facts; a
	// passing check keeps its tick, information is a muted "·".
	symbol := styleTone(caps, row.Tone, toneSymbol(caps, row.Tone, false))
	styledLabel := caps.Palette.Dim + label + caps.Palette.Reset
	prefix := symbol + " " + styledLabel + "  "
	valueWidth := c.inner - VisibleWidth(prefix)
	if valueWidth < 8 {
		head := symbol + " " + caps.Palette.Dim + strings.TrimSpace(label) + caps.Palette.Reset
		c.line(head)
		for _, line := range WrapText(row.Value, c.inner) {
			c.line(line)
		}
		return
	}

	lines := WrapText(row.Value, valueWidth)
	for i, line := range lines {
		if i == 0 {
			c.line(prefix + line)
			continue
		}
		c.line(strings.Repeat(" ", VisibleWidth(prefix)) + line)
	}
}

func printDoctorCardGuidance(c card, caps Caps, report DoctorReport, hints []string) {
	if len(hints) == 0 {
		if report.Result.Tone == ToneWarn || report.Result.Tone == ToneFail {
			tone := report.Result.Tone
			printDoctorCardHint(c, caps, toneSymbol(caps, tone, false), tone, "Review the warning and failure rows above.")
			return
		}
		renderPlainText(c, "No action required.")
		return
	}
	for i, hint := range hints {
		printDoctorCardHint(c, caps, fmt.Sprintf("%d", i+1), ToneWarn, hint)
	}
}

func printDoctorCardHint(c card, caps Caps, marker string, tone Tone, value string) {
	marker = styleTone(caps, tone, CleanInline(marker))
	prefix := marker + "  "
	valueWidth := c.inner - VisibleWidth(prefix)
	if valueWidth < 8 {
		c.line(marker)
		for _, line := range WrapText(value, c.inner) {
			c.line(line)
		}
		return
	}
	for i, line := range WrapText(value, valueWidth) {
		if i == 0 {
			c.line(prefix + line)
			continue
		}
		c.line(strings.Repeat(" ", VisibleWidth(prefix)) + line)
	}
}

// printDoctorASCII is the portable report: sentence case like the card, and
// the verdict right under the header, as the compact launch output puts its
// result record second.
func printDoctorASCII(w io.Writer, caps Caps, report DoctorReport) {
	width := caps.Columns
	if width <= 0 {
		width = 80
	}
	asciiCaps := caps
	asciiCaps.Dumb = true
	asciiCaps.UTF8 = false
	asciiCaps.Palette = Palette{}
	engine := strings.ToUpper(CleanInline(report.Engine))
	if engine == "" {
		engine = "CLI"
	}
	header := engine + " DOCTOR"
	if when := formatDoctorTime(report.When); when != "" {
		header += " | " + when
	}
	printDoctorASCIIText(w, width, header)

	labelWidth := doctorLabelWidth(report)
	if report.Result.Label != "" || report.Result.Value != "" {
		result := report.Result
		if result.Label == "" {
			result.Label = "Result"
		}
		printDoctorASCIIRow(w, asciiCaps, width, labelWidth, result)
	}

	printDoctorASCIIText(w, width, "Checks")
	for _, row := range doctorRows(report) {
		printDoctorASCIIRow(w, asciiCaps, width, labelWidth, row)
	}

	printDoctorASCIIText(w, width, "Guidance")
	hints := doctorHints(report)
	if len(hints) == 0 {
		tone := ToneOK
		message := "No action required."
		if report.Result.Tone == ToneWarn || report.Result.Tone == ToneFail {
			tone = report.Result.Tone
			message = "Review the warning and failure rows above."
		}
		printDoctorASCIIRow(w, asciiCaps, width, labelWidth, DoctorRow{Label: "Guide", Tone: tone, Value: message})
	} else {
		for i, hint := range hints {
			printDoctorASCIIRow(w, asciiCaps, width, labelWidth, DoctorRow{Label: fmt.Sprintf("Hint %d", i+1), Tone: ToneWarn, Value: hint})
		}
	}
}

func printDoctorASCIIRow(w io.Writer, caps Caps, width, labelWidth int, row DoctorRow) {
	status := doctorStatusWord(row.Tone)
	label := sentenceCase(PlainInline(row.Label))
	if label == "" {
		label = "Check"
	}
	label = PadRight(TruncateText(label, labelWidth, caps), labelWidth)
	prefix := PadRight(status, 4) + " " + label + " | "
	valueWidth := width - VisibleWidth(prefix)
	if valueWidth < 8 {
		printDoctorASCIIText(w, width, status+" "+strings.TrimSpace(label)+" "+CleanInline(row.Value))
		return
	}
	for i, line := range WrapText(PlainInline(row.Value), valueWidth) {
		if i == 0 {
			fmt.Fprintln(w, prefix+line)
			continue
		}
		fmt.Fprintln(w, strings.Repeat(" ", VisibleWidth(prefix))+line)
	}
}

// sentenceCase capitalises the first letter of a check name ("result" reads
// "Result"); the rest stays as written ("API", "SSH env").
func sentenceCase(label string) string {
	first := []rune(label)
	if len(first) == 0 || !unicode.IsLower(first[0]) {
		return label
	}
	return string(unicode.ToUpper(first[0])) + string(first[1:])
}

func printDoctorASCIIText(w io.Writer, width int, value string) {
	for _, line := range WrapText(PlainInline(value), width) {
		fmt.Fprintln(w, line)
	}
}

func doctorLabelWidth(report DoctorReport) int {
	width := 6
	rows := append([]DoctorRow(nil), report.Rows...)
	rows = append(rows, report.Result)
	for _, row := range rows {
		if candidate := VisibleWidth(CleanInline(row.Label)); candidate > width {
			width = candidate
		}
	}
	if width > 12 {
		width = 12
	}
	return width
}

func doctorStatusWord(tone Tone) string {
	switch tone {
	case ToneWarn:
		return "WARN"
	case ToneFail:
		return "FAIL"
	case ToneDim:
		return "INFO"
	default:
		return "OK"
	}
}

// formatDoctorTime names the zone: "2026-09-07 12:00 UTC", or the local
// zone's abbreviation (or offset) when the report was made in local time.
func formatDoctorTime(when time.Time) string {
	if when.IsZero() {
		return ""
	}
	return when.Format("2006-01-02 15:04 MST")
}
