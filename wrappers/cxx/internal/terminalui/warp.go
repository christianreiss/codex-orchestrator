package terminalui

import (
	"io"
	"math"
	"os"
	"os/signal"
	"strconv"
	"strings"
	"time"

	"golang.org/x/term"
)

// The warp-in is a quarter-second entrance for the startup card on an
// interactive truecolor terminal: the finished card is shown a few times on
// the same lines, lit by a diagonal sweep that brightens it from the canvas.
// The last frame is byte-identical to the static card, so scrollback, logs
// and screen readers end up with exactly what a static print leaves.

const (
	warpFrames = 8
	warpTick   = 30 * time.Millisecond
)

// Seams for tests.
var (
	warpSleep    = time.Sleep
	stdinIsTTY   = func() bool { return term.IsTerminal(int(os.Stdin.Fd())) }
	terminalRows = func(w io.Writer) int {
		if f, ok := w.(*os.File); ok {
			if _, rows, err := term.GetSize(int(f.Fd())); err == nil {
				return rows
			}
		}
		return 0
	}
)

// warpAllowed adds the process-level conditions to the card's own (nebula
// skin on a TTY): an interactive stdin and no opt-out. CXX_REDUCED_MOTION=1
// is the same switch that keeps the launchpad still.
func warpAllowed() bool {
	if os.Getenv("CXX_REDUCED_MOTION") == "1" || os.Getenv("NO_COLOR") != "" || os.Getenv("CI") != "" {
		return false
	}
	return stdinIsTTY()
}

// playWarp writes frame (the finished card, one line per row) with the
// entrance animation. An interrupt during the quarter second jumps to the
// final frame and restores the cursor. It is only observed here, never
// consumed: Go delivers a signal to every registered channel, and each
// launcher already listens through nativeprocess.NotifyContext before the
// card is drawn, so re-raising it would deliver the interrupt twice.
func playWarp(w io.Writer, frame string, width int) {
	lines := strings.Split(strings.TrimSuffix(frame, "\n"), "\n")
	if len(lines) >= terminalRows(w) {
		// Cursor-up stops at the top of the screen: a card taller than the
		// terminal would leave partial frames in scrollback.
		_, _ = io.WriteString(w, frame)
		return
	}
	cells := make([][]warpCell, len(lines))
	for y, line := range lines {
		cells[y] = parseWarpLine(line)
	}
	interrupt := make(chan os.Signal, 1)
	signal.Notify(interrupt, os.Interrupt)
	defer signal.Stop(interrupt)

	interrupted := false
	var out strings.Builder
	out.WriteString("\033[?25l")
	for k := 1; k < warpFrames && !interrupted; k++ {
		if k > 1 {
			out.WriteString("\033[" + strconv.Itoa(len(lines)) + "F")
		}
		t := float64(k) / float64(warpFrames)
		for y := range cells {
			out.WriteString(warpFrame(cells[y], y, t, width))
			out.WriteByte('\n')
		}
		_, _ = io.WriteString(w, out.String())
		out.Reset()
		warpSleep(warpTick)
		select {
		case <-interrupt:
			interrupted = true
		default:
		}
	}
	out.WriteString("\033[" + strconv.Itoa(len(lines)) + "F")
	out.WriteString(frame)
	out.WriteString("\033[?25h")
	_, _ = io.WriteString(w, out.String())
}

type warpCell struct {
	glyph string
	fg    *RGB
	bold  bool
}

// parseWarpLine splits a rendered line into cells with their foreground.
// The card only emits reset, bold and 24-bit foreground sequences; anything
// else is dropped from the intermediate frames (never from the final one).
func parseWarpLine(line string) []warpCell {
	var cells []warpCell
	var fg *RGB
	bold := false
	runes := []rune(line)
	for i := 0; i < len(runes); {
		if runes[i] == 0x1b && i+1 < len(runes) && runes[i+1] == '[' {
			j := i + 2
			for j < len(runes) && (runes[j] < 0x40 || runes[j] > 0x7e) {
				j++
			}
			if j < len(runes) && runes[j] == 'm' {
				fg, bold = applySGR(string(runes[i+2:j]), fg, bold)
			}
			i = j + 1
			continue
		}
		next, _ := nextCluster(runes, i)
		cells = append(cells, warpCell{glyph: string(runes[i:next]), fg: fg, bold: bold})
		i = next
	}
	return cells
}

func applySGR(params string, fg *RGB, bold bool) (*RGB, bool) {
	if params == "" {
		return nil, false
	}
	parts := strings.Split(params, ";")
	for i := 0; i < len(parts); i++ {
		switch parts[i] {
		case "0":
			fg, bold = nil, false
		case "1":
			bold = true
		case "22":
			bold = false
		case "39":
			fg = nil
		case "38":
			if i+4 < len(parts) && parts[i+1] == "2" {
				r, _ := strconv.Atoi(parts[i+2])
				g, _ := strconv.Atoi(parts[i+3])
				b, _ := strconv.Atoi(parts[i+4])
				fg = &RGB{R: float64(r), G: float64(g), B: float64(b)}
				i += 4
			}
		}
	}
	return fg, bold
}

// warpFrame lights row y at time t (0..1): a sweep runs diagonally from the
// top left; cells behind it rise from the canvas to their colour, the sweep
// front glows, and cells ahead stay a faint ghost.
func warpFrame(cells []warpCell, y int, t float64, width int) string {
	canvas, text, white := HexRGB(HexCanvas), HexRGB(HexText), RGB{R: 255, G: 255, B: 255}
	front := t*float64(width+24) - 12 - 1.6*float64(y)
	ease := 1 - math.Pow(1-t, 3)
	var b strings.Builder
	for x, cell := range cells {
		base := text
		if cell.fg != nil {
			base = *cell.fg
		}
		d := float64(x) - front
		lit := Clamp01(1 - d/8)
		col := canvas.Mix(base, 0.08+0.92*lit*ease)
		col = col.Mix(white, 0.65*math.Exp(-d*d/14)*(1-0.5*t))
		b.WriteString(canvas.BG())
		if cell.bold {
			b.WriteString("\033[1m")
		}
		b.WriteString(col.FG())
		b.WriteString(cell.glyph)
		b.WriteString(nebReset)
	}
	return b.String()
}
