package terminalui

import (
	"fmt"
	"strconv"
	"strings"
)

// QuotaAccount is one account of an engine's provider pool. The startup and
// status screens list the pool under the quota bars when an engine has more
// than one account, so the operator sees which account this scope runs on.
type QuotaAccount struct {
	ID       int64
	Label    string
	Short    *int   // 5h used percent; nil when the account has no reading
	Weekly   *int   // weekly used percent; nil when the account has no reading
	Bound    bool   // this scope runs on the account
	Target   bool   // a pending switch moves this scope to the account
	Note     string // short state: "in use", "switching here", "paused", …
	NoteTone Tone   // dim when empty; warn for paused/unverified/at limit
	// Thresholds colour the percentages like the quota bars (0: 80/95).
	WarnAtPct  int
	BlockAtPct int
}

func accountMarker(caps Caps, a QuotaAccount) string {
	ascii := caps.Dumb || !caps.UTF8
	switch {
	case a.Bound && ascii:
		return "*"
	case a.Bound:
		if neb := newNebula(caps); neb != nil {
			return paintBold(neb.accent, "●")
		}
		return "●"
	case a.Target && ascii:
		return ">"
	case a.Target:
		return "→"
	}
	return " "
}

// usageCell is one window's percentage, or "-" without a reading.
func usageCell(v *int) string {
	if v == nil {
		return "-"
	}
	return fmt.Sprintf("%d%%", clampPct(*v))
}

// usageWidths are the widest 5h and 7d cells of the pool, so every row's
// "7d" and note start in the same column whatever the 5h value is.
type usageWidths struct{ short, weekly int }

func poolUsageWidths(rows []QuotaAccount) usageWidths {
	w := usageWidths{short: 1, weekly: 1}
	for _, a := range rows {
		if a.Short == nil && a.Weekly == nil {
			continue
		}
		w.short = max(w.short, len(usageCell(a.Short)))
		w.weekly = max(w.weekly, len(usageCell(a.Weekly)))
	}
	return w
}

func accountUsageText(a QuotaAccount, w usageWidths) string {
	if a.Short == nil && a.Weekly == nil {
		return "no reading"
	}
	return "5h " + PadRight(usageCell(a.Short), w.short) + "  7d " + PadRight(usageCell(a.Weekly), w.weekly)
}

func accountUsageStyled(caps Caps, a QuotaAccount, w usageWidths) string {
	if a.Short == nil && a.Weekly == nil {
		return caps.Palette.Dim + "no reading" + caps.Palette.Reset
	}
	cell := func(v *int, width int) string {
		text := usageCell(v)
		pad := strings.Repeat(" ", max(0, width-len(text)))
		if v == nil {
			return caps.Palette.Dim + text + caps.Palette.Reset + pad
		}
		// By consequence: one account at its limit is information while the
		// pool has room; its note says "at limit" in words.
		return consequencePalette(caps, ToneOK) + text + caps.Palette.Reset + pad
	}
	return caps.Palette.Dim + "5h " + caps.Palette.Reset + cell(a.Short, w.short) + caps.Palette.Dim + "  7d " + caps.Palette.Reset + cell(a.Weekly, w.weekly)
}

// formatAccountLines renders the pool as aligned rows within width:
//
//	● #1  email@example.com     5h 12%  7d 87%  in use
//	  #8  other@example.com     no reading      next launch
//
// Every row shares one label width so the usage column lines up. Labels
// shrink before anything else; when the longest note would leave less than
// eight cells for labels, every note moves to an indented continuation line.
func formatAccountLines(caps Caps, rows []QuotaAccount, width int) []string {
	if len(rows) == 0 {
		return nil
	}
	ascii := !caps.UTF8 || caps.Dumb
	clean := func(s string) string {
		if ascii {
			return PlainInline(s)
		}
		return CleanInline(s)
	}
	cells := poolUsageWidths(rows)
	idWidth, labelWidth, usageWidth, noteWidth := 0, 0, 0, 0
	for _, a := range rows {
		idWidth = max(idWidth, len(strconv.FormatInt(a.ID, 10))+1)
		labelWidth = max(labelWidth, VisibleWidth(clean(a.Label)))
		usageWidth = max(usageWidth, VisibleWidth(accountUsageText(a, cells)))
		noteWidth = max(noteWidth, VisibleWidth(clean(a.Note)))
	}
	headWidth := 2 + idWidth + 2 // marker, space, id, gap
	fixed := headWidth + 2 + usageWidth
	wrapNotes := noteWidth > 0 && width-fixed-2-noteWidth < 8
	room := width - fixed
	if noteWidth > 0 && !wrapNotes {
		room -= 2 + noteWidth
	}
	labelCells := max(1, min(labelWidth, room))
	lines := make([]string, 0, len(rows))
	for _, a := range rows {
		head := accountMarker(caps, a) + " " + caps.Palette.Bold + PadRight("#"+strconv.FormatInt(a.ID, 10), idWidth) + caps.Palette.Reset + "  "
		usage := accountUsageStyled(caps, a, cells) + strings.Repeat(" ", usageWidth-VisibleWidth(accountUsageText(a, cells)))
		note := clean(a.Note)
		tone := a.NoteTone
		if tone == "" {
			tone = ToneDim
		}
		line := head + PadRight(TruncateText(clean(a.Label), labelCells, caps), labelCells) + "  " + usage
		if note != "" && !wrapNotes {
			line += "  " + styleTone(caps, tone, note)
		}
		lines = append(lines, strings.TrimRight(line, " "))
		if note != "" && wrapNotes {
			for _, wrapped := range WrapText(note, max(1, width-headWidth)) {
				lines = append(lines, strings.Repeat(" ", headWidth)+styleTone(caps, tone, wrapped))
			}
		}
	}
	return lines
}

// accountPlainLine is the compact log form of one pool account.
func accountPlainLine(a QuotaAccount) string {
	fields := []string{"account", "id=" + strconv.FormatInt(a.ID, 10)}
	if label := PlainInline(a.Label); label != "" {
		fields = append(fields, "label="+label)
	}
	if a.Short == nil && a.Weekly == nil {
		fields = append(fields, "usage=none")
	} else {
		cell := func(v *int) string {
			if v == nil {
				return "-"
			}
			return fmt.Sprintf("%d%%", clampPct(*v))
		}
		fields = append(fields, "5h="+cell(a.Short), "7d="+cell(a.Weekly))
	}
	if a.Bound {
		fields = append(fields, "bound=true")
	}
	if a.Target {
		fields = append(fields, "switch_target=true")
	}
	if note := PlainInline(a.Note); note != "" {
		fields = append(fields, note)
	}
	return strings.Join(fields, " | ")
}
