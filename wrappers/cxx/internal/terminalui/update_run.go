package terminalui

import (
	"fmt"
	"github.com/charmbracelet/x/ansi"
	"io"
	"strings"
	"sync"
	"time"

	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/updateprogress"
)

// UpdateRow animates one bounded physical row, then leaves one final receipt.
// Only this renderer writes while a row is active; worker events update state.
type UpdateRow struct {
	mu             sync.Mutex
	w              io.Writer
	caps           Caps
	label, version string
	event          updateprogress.Event
	frame          int
	live, closed   bool
	stop, done     chan struct{}
	run            *UpdateRun
	tone           Tone
	status         string
	// labelWidth is the label column of a frameless terminal row. The widest
	// engine label sets it, so "Kimi Code" no longer pushes its row out of line.
	labelWidth int
	// The framed card (UpdateCard) owns the rows it shows: they only record
	// state, the card paints. name picks the persona colour; the options below
	// are what a finished row tells the card beyond its tone and words.
	card     *UpdateCard
	name     string
	quiet    bool     // a warning nobody has to act on: drawn muted, not as "!"
	updated  bool     // changed this run: drawn with the "updated" glyph
	hint     string   // the Guidance step this row asks for
	problems []string // the parts of the words that carry the trouble
}

// UpdateOption refines a finished row for the framed card. Every other
// destination ignores them, so a pipe, --minimal and a narrow terminal print
// the same receipts as before the card existed.
type UpdateOption func(*UpdateRow)

// Informational marks a warning the operator has nothing to do about: a
// skipped update that policy asked for. The card draws it as a muted "·".
func Informational() UpdateOption { return func(r *UpdateRow) { r.quiet = true } }

// Updated marks a component this run installed or replaced (the "↑" glyph).
func Updated() UpdateOption { return func(r *UpdateRow) { r.updated = true } }

// Hint is the step the card lists under Guidance for this row.
func Hint(text string) UpdateOption { return func(r *UpdateRow) { r.hint = CleanInline(text) } }

// Problem names a part of a finished row's words that carries the trouble
// ("sync paused: active session"), so the card colours that part by its
// consequence and not the part that merely says what was done ("updated").
// A row without one has its first part as the problem. Several may be given.
func Problem(text string) UpdateOption {
	return func(r *UpdateRow) {
		if text = CleanInline(text); text != "" {
			r.problems = append(r.problems, text)
		}
	}
}

func StartUpdateRow(w io.Writer, caps Caps, label, version string) *UpdateRow {
	return startUpdateRow(w, caps, label, label, version, 0)
}

// startUpdateRow is StartUpdateRow with the engine name that picks the
// persona colour ("Kimi Code" is the label, "kimi" the name) and the label
// column the card shares with its other rows.
func startUpdateRow(w io.Writer, caps Caps, label, name, version string, labelWidth int) *UpdateRow {
	if caps.Columns <= 0 {
		caps.Columns = 80
	}
	if !caps.IsTTY || caps.Dumb {
		caps = MinimalCaps(caps)
	}
	r := &UpdateRow{w: w, caps: engineCaps(caps, name), label: label, name: name, version: version, labelWidth: labelWidth,
		event: updateprogress.Event{Phase: "checking"}, stop: make(chan struct{}), done: make(chan struct{})}
	r.live = caps.IsTTY && !caps.Dumb && caps.Columns >= 32
	if !r.live {
		close(r.done)
		return r
	}
	_, _ = io.WriteString(w, "\x1b[?25l")
	r.draw()
	go func() {
		defer close(r.done)
		ticker := time.NewTicker(90 * time.Millisecond)
		defer ticker.Stop()
		for {
			select {
			case <-r.stop:
				return
			case <-ticker.C:
				r.mu.Lock()
				r.frame++
				r.draw()
				r.mu.Unlock()
			}
		}
	}()
	return r
}

func (r *UpdateRow) Observe(event updateprogress.Event) {
	r.mu.Lock()
	defer r.mu.Unlock()
	if !r.closed {
		r.event = event
	}
}

func (r *UpdateRow) SetVersion(version string) {
	r.mu.Lock()
	defer r.mu.Unlock()
	if !r.closed {
		r.version = version
	}
}

func (r *UpdateRow) draw() {
	_, _ = io.WriteString(r.w, progressClearLine+r.content())
}

// content is called with the row lock held by its sole renderer.
func (r *UpdateRow) content() string {
	if r.closed {
		return r.line(r.resultGlyph(r.tone), r.status)
	}
	frames := []string{"⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"}
	if !r.caps.UTF8 {
		frames = []string{"|", "/", "-", "\\"}
	}
	status := r.event.Phase
	if status == "downloading" && r.event.Total > 0 {
		percent := max(0, min(100, int(100*float64(r.event.Bytes)/float64(r.event.Total))))
		width := 16
		if r.caps.Columns < 75 {
			width = 8
		}
		if r.caps.Columns < 48 {
			width = 4
		}
		fill, empty := "━", "─"
		if !r.caps.UTF8 {
			fill, empty = "=", "-"
		}
		filled := width * percent / 100
		status = fmt.Sprintf("%3d%% %s%s %s/%s", percent, strings.Repeat(fill, filled), strings.Repeat(empty, width-filled), updateBytes(r.event.Bytes), updateBytes(r.event.Total))
	} else if status == "downloading" && r.event.Bytes > 0 {
		status += " " + updateBytes(r.event.Bytes)
	}
	if r.event.Artifact != "" {
		status = r.event.Artifact + " " + status
	}
	glyph := frames[r.frame%len(frames)]
	if r.event.Phase == "waiting for sync" {
		glyph = "·"
		if !r.caps.UTF8 {
			glyph = "-"
		}
	}
	return r.line(glyph, status)
}

func (r *UpdateRow) line(glyph, status string) string {
	if !r.caps.IsTTY {
		return fmt.Sprintf("%s %-7s %-23s %s", glyph, PlainInline(r.label), PlainInline(r.version), PlainInline(status))
	}
	labelWidth := max(7, r.labelWidth)
	versionWidth := 23
	if r.caps.Columns < 75 {
		versionWidth = max(9, r.caps.Columns-47-(labelWidth-7))
	}
	tail := "…"
	if !r.caps.UTF8 {
		tail = "..."
	}
	version := ansi.Truncate(inlineFor(r.caps, r.version), versionWidth, tail)
	line := fmt.Sprintf("%s %-*s %-*s %s", glyph, labelWidth, inlineFor(r.caps, r.label), versionWidth, version, inlineFor(r.caps, status))
	line = ansi.Truncate(line, max(1, r.caps.Columns-1), tail)
	return onCanvas(r.caps, r.caps.BannerColor()+line+r.caps.Palette.Reset)
}

func (r *UpdateRow) Finish(tone Tone, version, status string, opts ...UpdateOption) {
	r.mu.Lock()
	if r.closed {
		r.mu.Unlock()
		return
	}
	r.closed = true
	r.tone, r.version, r.status = tone, version, status
	for _, opt := range opts {
		opt(r)
	}
	if r.run != nil || r.card != nil {
		r.mu.Unlock()
		return
	}
	close(r.stop)
	r.mu.Unlock()
	<-r.done
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.live {
		_, _ = io.WriteString(r.w, progressClearLine+"\x1b[?25h")
	}
	fmt.Fprintln(r.w, r.content())
}

func (r *UpdateRow) resultGlyph(tone Tone) string {
	glyph := "✓"
	if tone == ToneWarn {
		glyph = "!"
	} else if tone == ToneFail {
		glyph = "×"
	}
	if !r.caps.UTF8 || r.caps.Dumb {
		glyph = map[Tone]string{ToneOK: "OK", ToneWarn: "WARN", ToneFail: "FAIL"}[tone]
	}
	return glyph
}

func updateBytes(n int64) string {
	if n < 1<<20 {
		return fmt.Sprintf("%.0fK", float64(n)/1024)
	}
	return fmt.Sprintf("%.1fM", float64(n)/(1<<20))
}
