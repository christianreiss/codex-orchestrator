package terminalui

import (
	"fmt"
	"io"
	"strings"
)

// Tone names map to colour roles used across the UI.
type Tone string

const (
	ToneOK   Tone = "ok"
	ToneWarn Tone = "warn"
	ToneFail Tone = "fail"
	ToneDim  Tone = "dim"
)

// HealthDot is one entry in the health row.
type HealthDot struct {
	Name    string // "api", "auth", "skills", "mcp", "config"
	Tone    Tone
	Updated bool // true => render an "updated this run" marker (↑)
	// Note is a word after the name for a check that is information rather
	// than a verdict ("retries": it failed this run and repairs itself on the
	// next one). It also replaces the --minimal health word. Use it with
	// ToneDim; it never raises the card (needs.go).
	Note string
}

// PrintHealthRow renders a shape-and-colour encoded health summary. Colour is
// never the only signal: OK, warning, and failure use different glyphs, while
// an update is a separate suffix that cannot hide a failure.
// Dots whose Name is empty are skipped (so callers can elide a check that
// has no data).
func PrintHealthRow(w io.Writer, caps Caps, dots []HealthDot) {
	pieces := make([]string, 0, len(dots))
	for _, d := range dots {
		if d.Name == "" {
			continue
		}
		pieces = append(pieces, buildDot(caps, d))
	}
	if len(pieces) == 0 {
		return
	}
	lines := []string{strings.Join(pieces, "  ")}
	if caps.IsTTY && caps.Columns > 0 {
		lines = packPieces(pieces, max(8, caps.Columns-3), 2)
	}
	for _, line := range lines {
		fmt.Fprintln(w, onCanvas(caps, "  "+line))
	}
}

func buildDot(caps Caps, d HealthDot) string {
	col := caps.Palette.OK + caps.Palette.Bold
	switch d.Tone {
	case ToneWarn:
		col = caps.Palette.Warn + caps.Palette.Bold
	case ToneFail:
		col = caps.Palette.Fail + caps.Palette.Bold
	case ToneDim:
		col = caps.Palette.Dim
	}
	glyph := toneSymbol(caps, d.Tone, false)
	result := col + glyph + caps.Palette.Reset + " " + CleanInline(d.Name)
	if note := CleanInline(d.Note); note != "" {
		result += caps.Palette.Dim + " " + note + caps.Palette.Reset
	}
	if d.Updated {
		result += caps.Palette.Dim + " " + toneSymbol(caps, ToneOK, true) + caps.Palette.Reset
	}
	return result
}

// ConcurrentRow is the alternate single-row health display shown when the
// wrapper detected another instance was active and paused managed sync writes.
func PrintConcurrentRow(w io.Writer, caps Caps, note string) {
	if note == "" {
		note = "Managed content sync paused; auth freshness remains active."
	}
	fmt.Fprintln(w, "  concurrent  "+CleanInline(note))
}

// Result tagline drawn under the boot screen.
func PrintResult(w io.Writer, caps Caps, label string, tone Tone) {
	if label == "" {
		return
	}
	col := caps.Palette.OK + caps.Palette.Bold
	switch tone {
	case ToneWarn:
		col = caps.Palette.Warn + caps.Palette.Bold
	case ToneFail:
		col = caps.Palette.Fail + caps.Palette.Bold
	}
	printToneLines(w, caps, col, toneSymbol(caps, tone, false), CleanInline(label))
}
