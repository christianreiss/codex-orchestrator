package terminalui

import (
	"bytes"
	"fmt"
	"io"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/goldentest"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/updateprogress"
)

var updateCardEngines = []UpdateEngine{
	{Name: "codex", Label: "Codex"},
	{Name: "claude", Label: "Claude"},
	{Name: "grok", Label: "Grok"},
	{Name: "kimi", Label: "Kimi Code"},
}

var frozenStart = time.Date(2026, 12, 17, 9, 0, 0, 0, time.UTC)

// syncBuffer is an output a painter goroutine and a test can share.
type syncBuffer struct {
	mu sync.Mutex
	b  bytes.Buffer
}

func (s *syncBuffer) Write(p []byte) (int, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.b.Write(p)
}

func (s *syncBuffer) String() string {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.b.String()
}

// frozenCard is a framed card with its painter parked and its clock stopped:
// rows are added the way the command adds them, and the test composes or draws
// frames by hand. It never starts a goroutine.
func frozenCard(caps Caps, out io.Writer) *UpdateCard {
	c := StartUpdateCard(out, caps, UpdateCardOptions{LabelWidth: 9})
	c.painting = true
	c.began = frozenStart
	c.ended = frozenStart.Add(1400 * time.Millisecond)
	c.clock = func() time.Time { return frozenStart.Add(1400 * time.Millisecond) }
	c.host = "web01.example.org"
	return c
}

func asciiCardCaps(columns int) Caps {
	caps := goldenCaps(columns, false)
	caps.UTF8 = false
	caps.BannerSym = bannerGlyphs(true)
	return caps
}

type cardScenario struct {
	name  string
	build func(c *UpdateCard)
}

func finished(c *UpdateCard) {
	rows := c.Engines(updateCardEngines)
	rows[0].Finish(ToneOK, "0.161.0 → 0.162.0", "updated · synced", Updated())
	rows[1].Finish(ToneOK, "2.1.294 → 2.1.295", "updated · libc: glibc · synced", Updated())
	rows[2].Finish(ToneOK, "1.0.46 → 1.0.50", "updated · synced", Updated())
	rows[3].Finish(ToneOK, "2.5.3", "up to date · synced")
}

var cardScenarios = []cardScenario{
	{"updated", func(c *UpdateCard) {
		c.Wrapper("1.1.6").Finish(ToneOK, "1.1.6", "up to date")
		finished(c)
	}},
	{"current", func(c *UpdateCard) {
		c.Wrapper("1.1.6").Finish(ToneOK, "1.1.6", "up to date")
		rows := c.Engines(updateCardEngines)
		versions := []string{"0.162.0", "2.1.295", "1.0.50", "2.5.3"}
		for i, row := range rows {
			row.Finish(ToneOK, versions[i], "up to date · synced")
		}
	}},
	{"attention", func(c *UpdateCard) {
		c.Wrapper("1.1.6").Finish(ToneOK, "1.1.6", "up to date")
		rows := c.Engines(updateCardEngines)
		rows[0].Finish(ToneWarn, "0.161.0 → 0.162.0", "updated · sync paused: active session",
			Problem("sync paused: active session"), Hint("Close the active Codex session, then run cxx update again."))
		rows[1].Finish(ToneOK, "2.1.294 → 2.1.295", "updated · synced", Updated())
		rows[2].Finish(ToneOK, "1.0.50", "up to date · synced")
		rows[3].Finish(ToneWarn, "2.5.3", "skipped: binary override · synced", Informational())
	}},
	{"failed", func(c *UpdateCard) {
		c.Wrapper("1.1.6").Finish(ToneOK, "1.1.6", "up to date")
		rows := c.Engines(updateCardEngines)
		rows[0].Finish(ToneOK, "0.161.0 → 0.162.0", "updated · synced", Updated())
		rows[1].Finish(ToneFail, "2.1.294", `update failed: installed version "2.1.294" does not match target 2.1.295 · sync skipped`)
		rows[2].Finish(ToneOK, "1.0.50", "up to date · synced")
		rows[3].Finish(ToneWarn, "2.5.3", "skipped: binary updates disabled", Informational())
	}},
	{"skipped", func(c *UpdateCard) {
		c.Wrapper("1.1.6").Finish(ToneWarn, "1.1.6", "skipped: binary updates disabled", Informational())
		rows := c.Engines(updateCardEngines[:2])
		rows[0].Finish(ToneWarn, "0.162.0", "skipped: binary updates disabled · synced", Informational())
		rows[1].Finish(ToneWarn, "2.1.295", "skipped: binary updates disabled · synced", Informational())
	}},
}

func composeFrozen(t *testing.T, caps Caps, build func(c *UpdateCard), final bool) string {
	t.Helper()
	c := frozenCard(caps, io.Discard)
	build(c)
	c.mu.Lock()
	defer c.mu.Unlock()
	return strings.Join(c.compose(final), "\n") + "\n"
}

func TestUpdateCardGoldens(t *testing.T) {
	for _, sc := range cardScenarios {
		got := composeFrozen(t, goldenCaps(80, false), sc.build, true)
		goldentest.Assert(t, "update_card_"+sc.name+".golden", got)
	}
	goldentest.Assert(t, "update_card_ascii.golden",
		composeFrozen(t, asciiCardCaps(80), cardScenarios[2].build, true))
	goldentest.Assert(t, "update_card_attention.rich.golden",
		goldentest.Escapes(composeFrozen(t, goldenCaps(80, true), cardScenarios[2].build, true)))
}

// A live frame: the wrapper is done, two engines work, two wait.
func liveScenario(c *UpdateCard) {
	c.Announce(updateCardEngines)
	wrapper := c.Wrapper("1.1.6")
	wrapper.Finish(ToneOK, "1.1.6", "up to date")
	rows := c.Engines(updateCardEngines)
	rows[0].SetVersion("0.161.0 → 0.162.0")
	rows[0].Observe(updateprogress.Event{Phase: "downloading", Artifact: "CLI", Bytes: 45 << 20, Total: 100 << 20})
	rows[1].SetVersion("2.1.294 → 2.1.295")
	rows[1].Observe(updateprogress.Event{Phase: "installing"})
	rows[2].SetVersion("1.0.46")
	rows[2].Observe(updateprogress.Event{Phase: "waiting for sync"})
}

func TestUpdateCardLiveGolden(t *testing.T) {
	got := composeFrozen(t, goldenCaps(80, false), liveScenario, false)
	goldentest.Assert(t, "update_card_live.golden", got)
	// No colour: the bar is block-filled, never the thin glyph (TD-3).
	if strings.Contains(got, "━") || !strings.Contains(got, "█") {
		t.Fatalf("a colourless progress bar must be block-filled:\n%s", got)
	}
}

func TestUpdateCardVerdictFollowsTheRowsAndTheExitCode(t *testing.T) {
	cases := []struct {
		name  string
		build func(c *UpdateCard)
		tone  Tone
		word  string
		exit  int // what the command exits with for the same rows
	}{
		{"updated", cardScenarios[0].build, ToneOK, "Updated", 0},
		{"current", cardScenarios[1].build, ToneOK, "Up to date", 0},
		{"attention", cardScenarios[2].build, ToneWarn, "Needs attention", 1},
		{"failed", cardScenarios[3].build, ToneFail, "Failed", 1},
		{"skipped", cardScenarios[4].build, ToneDim, "Skipped", 0},
		{"failure outranks attention", func(c *UpdateCard) {
			rows := c.Engines(updateCardEngines[:2])
			rows[0].Finish(ToneWarn, "1", "sync paused: active session")
			rows[1].Finish(ToneFail, "2", "update failed")
		}, ToneFail, "Failed", 1},
		{"a muted skip beside a current component is current", func(c *UpdateCard) {
			rows := c.Engines(updateCardEngines[:2])
			rows[0].Finish(ToneWarn, "1", "skipped: binary override", Informational())
			rows[1].Finish(ToneOK, "2", "up to date")
		}, ToneOK, "Up to date", 0},
	}
	for _, tc := range cases {
		c := frozenCard(goldenCaps(80, false), io.Discard)
		tc.build(c)
		snaps := make([]rowSnap, len(c.rows))
		for i, r := range c.rows {
			snaps[i] = r.snapshot()
		}
		tone, word := summarize(snaps).verdict()
		if tone != tc.tone || word != tc.word {
			t.Errorf("%s: verdict = %s/%q, want %s/%q", tc.name, tone, word, tc.tone, tc.word)
		}
		// The exit status is non-zero exactly when the verdict asks for
		// attention or reports a failure: the word and the code share a source.
		exit := 0
		if tone == ToneFail || tone == ToneWarn {
			exit = 1
		}
		if exit != tc.exit {
			t.Errorf("%s: verdict %q implies exit %d, the command exits %d", tc.name, word, exit, tc.exit)
		}
	}
}

func TestUpdateCardSentenceNamesWhatHappened(t *testing.T) {
	want := map[string]string{
		"updated":   "Updated Codex, Claude and Grok.",
		"current":   "All components are current.",
		"attention": "Codex needs attention. Updated Claude.",
		"failed":    "Claude failed. Updated Codex.",
		"skipped":   "Nothing was updated.",
	}
	for _, sc := range cardScenarios {
		out := StripANSI(composeFrozen(t, goldenCaps(100, false), sc.build, true))
		if !strings.Contains(out, want[sc.name]) {
			t.Errorf("%s: sentence %q missing in\n%s", sc.name, want[sc.name], out)
		}
	}
}

func TestUpdateCardFits(t *testing.T) {
	good := Caps{IsTTY: true, UTF8: true, Columns: 80}
	cases := []struct {
		name string
		caps Caps
		want bool
	}{
		{"terminal", good, true},
		{"narrowest", Caps{IsTTY: true, UTF8: true, Columns: updateCardMinColumns}, true},
		{"one short", Caps{IsTTY: true, UTF8: true, Columns: updateCardMinColumns - 1}, false},
		{"pipe", Caps{Columns: 120}, false},
		{"dumb", Caps{IsTTY: true, Dumb: true, Columns: 120}, false},
		{"ascii locale", Caps{IsTTY: true, UTF8: false, Columns: 80}, true},
		{"no colour", Caps{IsTTY: true, NoColor: true, UTF8: true, Columns: 80}, true},
	}
	for _, tc := range cases {
		if got := UpdateCardFits(io.Discard, tc.caps); got != tc.want {
			t.Errorf("%s: fits = %v, want %v", tc.name, got, tc.want)
		}
	}
	// --minimal is a pipe's caps, so it never gets the card.
	if UpdateCardFits(io.Discard, MinimalCaps(good)) {
		t.Error("--minimal must not get the framed card")
	}
}

// Outside the card the display is the compact rows, byte for byte: pipes,
// logs and --minimal parse them (docs/terminal-design.md).
func TestUpdateCardWithoutAFrameIsTheCompactRows(t *testing.T) {
	for _, caps := range []Caps{{}, MinimalCaps(Caps{IsTTY: true, UTF8: true, Columns: 100})} {
		var want bytes.Buffer
		StartUpdateRow(&want, caps, "cxx", "1.1.6").Finish(ToneOK, "1.1.6", "up to date")
		run := StartUpdateRun(&want, caps, []string{"Codex", "Kimi Code"})
		run.Row(0).Finish(ToneOK, "0.162.0", "updated · synced")
		run.Row(1).Finish(ToneWarn, "2.5.3", "sync paused: active session")
		run.Close()

		var got bytes.Buffer
		card := StartUpdateCard(&got, caps, UpdateCardOptions{LabelWidth: 9})
		card.SetHost("web01.example.org")
		// The options are for the framed card; nowhere else do they show.
		card.Wrapper("1.1.6").Finish(ToneOK, "1.1.6", "up to date", Informational(), Updated(), Hint("ignored"), Problem("up to date"))
		card.Announce(updateCardEngines)
		rows := card.Engines([]UpdateEngine{updateCardEngines[0], updateCardEngines[3]})
		rows[0].Finish(ToneOK, "0.162.0", "updated · synced", Updated())
		rows[1].Finish(ToneWarn, "2.5.3", "sync paused: active session", Hint("ignored"))
		card.Close()
		card.Close()
		if card.Framed() {
			t.Fatal("a pipe's card claims a frame")
		}
		if got.String() != want.String() {
			t.Errorf("rows differ:\n--- want\n%s\n--- got\n%s", want.String(), got.String())
		}
		if strings.Contains(got.String(), "\x1b") {
			t.Errorf("plain output carries escapes: %q", got.String())
		}
	}
}

var cursorUp = regexp.MustCompile(`\x1b\[(\d+)A`)

func TestUpdateCardRepaintsInPlace(t *testing.T) {
	for _, caps := range []Caps{goldenCaps(80, true), goldenCaps(80, false), asciiCardCaps(80)} {
		var out bytes.Buffer
		c := frozenCard(caps, &out)
		c.Announce(updateCardEngines)
		wrapper := c.Wrapper("1.1.6")
		c.draw(false)
		c.frame++
		c.draw(false)
		wrapper.Finish(ToneOK, "1.1.6", "up to date")
		rows := c.Engines(updateCardEngines)
		rows[0].Observe(updateprogress.Event{Phase: "installing"})
		c.draw(false)
		for _, r := range rows {
			r.Finish(ToneOK, "1.0", "up to date · synced")
		}
		c.draw(true)

		// Every repaint climbs exactly the height of the frame before it.
		raw := out.String()
		matches := cursorUp.FindAllStringSubmatchIndex(raw, -1)
		if len(matches) != 3 {
			t.Fatalf("repaints = %d, want 3 in %q", len(matches), raw)
		}
		start := 0
		for i, m := range matches {
			prev := raw[start:m[0]]
			up, _ := strconv.Atoi(raw[m[2]:m[3]])
			if lines := strings.Count(prev, "\n"); lines != up {
				t.Errorf("repaint %d climbs %d lines after a %d-line frame", i, up, lines)
			}
			start = m[1]
		}
		if !strings.HasSuffix(raw, "\x1b[J") {
			t.Errorf("the settled frame must erase what is left below it: %q", raw[len(raw)-20:])
		}
	}
}

func TestUpdateCardOneWritePerFrame(t *testing.T) {
	counter := &countingWriter{}
	c := frozenCard(goldenCaps(80, true), counter)
	c.Wrapper("1.1.6")
	c.Engines(updateCardEngines)
	c.draw(false)
	c.frame++
	c.draw(false)
	if counter.writes != 2 {
		t.Fatalf("writes = %d for two frames: a frame must reach the terminal in one write", counter.writes)
	}
}

type countingWriter struct{ writes int }

func (w *countingWriter) Write(p []byte) (int, error) { w.writes++; return len(p), nil }

func TestUpdateCardReducedMotionHoldsStill(t *testing.T) {
	// Time passes between the frames, as it does in a run: a still card must
	// not repaint for it. (The elapsed time is on the settled card only.)
	movingClock := func() func() time.Time {
		now := frozenStart
		return func() time.Time { now = now.Add(150 * time.Millisecond); return now }
	}
	var out bytes.Buffer
	c := frozenCard(goldenCaps(80, true), &out)
	c.clock = movingClock()
	c.still = true
	c.Wrapper("1.1.6")
	c.Engines(updateCardEngines)
	c.draw(false)
	first := out.Len()
	c.draw(false)
	c.draw(false)
	if out.Len() != first {
		t.Fatalf("a still card repainted although nothing but the clock changed: %q", StripANSI(out.String()[first:]))
	}
	if live := StripANSI(out.String()); strings.ContainsAny(live, "⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏") || strings.Contains(live, " s ") || strings.HasSuffix(strings.Split(live, "\n")[3], " s │") {
		t.Fatalf("a still card shows a spinner or a ticking time: %q", live)
	}
	// Something changed: the frame is drawn again.
	c.rows[0].Finish(ToneOK, "1.1.6", "up to date")
	c.draw(false)
	if out.Len() == first {
		t.Fatal("a changed row must repaint")
	}

	var moving bytes.Buffer
	m := frozenCard(goldenCaps(80, true), &moving)
	m.clock = movingClock()
	m.Wrapper("1.1.6")
	m.draw(false)
	lengthBefore := moving.Len()
	m.draw(false)
	frame2 := StripANSI(moving.String()[lengthBefore:])
	if frame2 == StripANSI(moving.String()[:lengthBefore]) {
		t.Fatal("a moving card's frames should differ with the time")
	}
	m.frame++
	m.draw(false)
	if !strings.ContainsAny(StripANSI(moving.String()), "⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏") {
		t.Fatal("a moving card shows a spinner")
	}
}

func TestUpdateCardEveryLineFitsTheTerminal(t *testing.T) {
	for _, columns := range []int{60, 64, 72, 80, 100, 120, 200} {
		for _, caps := range []Caps{goldenCaps(columns, true), goldenCaps(columns, false), asciiCardCaps(columns)} {
			for _, sc := range cardScenarios {
				for _, final := range []bool{true, false} {
					out := StripANSI(composeFrozen(t, caps, sc.build, final))
					for _, line := range strings.Split(strings.TrimSuffix(out, "\n"), "\n") {
						if w := VisibleWidth(line); w > columns-2 {
							t.Fatalf("%s at %d columns (final=%v): line is %d cells: %q", sc.name, columns, final, w, line)
						}
					}
				}
			}
		}
	}
}

func TestUpdateCardLiveRowsStayOnOneLine(t *testing.T) {
	long := strings.Repeat("an error that goes on and on ", 8)
	for _, columns := range []int{60, 80, 120} {
		caps := goldenCaps(columns, false)
		build := func(c *UpdateCard) {
			c.Wrapper("1.1.6").Finish(ToneOK, "1.1.6", "up to date")
			rows := c.Engines(updateCardEngines)
			rows[0].Finish(ToneFail, "1", long+"· "+long)
			rows[1].Observe(updateprogress.Event{Phase: "downloading", Artifact: "an artifact with a long name", Bytes: 5, Total: 10})
		}
		live := composeFrozen(t, caps, build, false)
		settled := composeFrozen(t, caps, build, true)
		// Height is the same whatever the rows say, so the repaint can
		// climb a known number of lines (TD-6).
		if got, want := strings.Count(live, "\n"), 7+5; got != want {
			t.Errorf("live frame at %d columns is %d lines, want %d:\n%s", columns, got, want, live)
		}
		if strings.Count(settled, "\n") <= strings.Count(live, "\n") {
			t.Errorf("the settled card should wrap the long status:\n%s", settled)
		}
	}
}

func TestUpdateCardHidesAndShowsTheCursorOnce(t *testing.T) {
	for _, finish := range []string{"close", "handoff"} {
		out := &syncBuffer{}
		card := StartUpdateCard(out, goldenCaps(80, true), UpdateCardOptions{LabelWidth: 9})
		wrapper := card.Wrapper("1.1.4")
		card.Announce(updateCardEngines)
		wrapper.Observe(updateprogress.Event{Phase: "downloading", Artifact: "cxx", Bytes: 1, Total: 4})
		time.Sleep(200 * time.Millisecond) // the painter ticks a few times
		wrapper.Finish(ToneOK, "1.1.4 → 1.1.6", "updated · restarting", Updated())
		if finish == "close" {
			rows := card.Engines(updateCardEngines)
			for _, r := range rows {
				r.Finish(ToneOK, "1", "up to date")
			}
			card.Close()
		} else {
			card.Handoff()
		}
		card.Close() // a second call changes nothing
		card.Handoff()
		raw := out.String()
		if h, s := strings.Count(raw, "\x1b[?25l"), strings.Count(raw, "\x1b[?25h"); h != 1 || s != 1 {
			t.Errorf("%s: cursor hidden %d times and shown %d times, want once each", finish, h, s)
		}
		if strings.Index(raw, "\x1b[?25l") > strings.Index(raw, "\x1b[?25h") {
			t.Errorf("%s: cursor shown before it was hidden", finish)
		}
	}
}

func TestUpdateCardWithoutRowsDrawsNothing(t *testing.T) {
	out := &syncBuffer{}
	card := StartUpdateCard(out, goldenCaps(80, true), UpdateCardOptions{LabelWidth: 9})
	card.SetHost("web01.example.org")
	card.Close()
	card.Handoff()
	if out.String() != "" {
		t.Fatalf("an empty card wrote %q", out.String())
	}
}

func TestUpdateCardHandoffLeavesOneReceiptAndNoFrame(t *testing.T) {
	out := &syncBuffer{}
	card := StartUpdateCard(out, goldenCaps(80, false), UpdateCardOptions{LabelWidth: 9})
	wrapper := card.Wrapper("1.1.4")
	card.Announce(updateCardEngines)
	time.Sleep(150 * time.Millisecond)
	wrapper.Finish(ToneOK, "1.1.4 → 1.1.6", "updated · restarting", Updated())
	card.Handoff()
	if card.Framed() {
		t.Fatal("a handed-off card still claims the screen")
	}
	raw := out.String()
	// Everything up to the last repaint is the card; what follows the final
	// erase is what stays on screen for the next release to build on.
	idx := strings.LastIndex(raw, "\x1b[J")
	if idx < 0 {
		t.Fatalf("handoff must erase the card: %q", raw)
	}
	left := raw[idx+len("\x1b[J"):]
	plain := StripANSI(left)
	if !strings.Contains(plain, "cxx update") || !strings.Contains(plain, "wrapper 1.1.4 → 1.1.6 updated · restarting") {
		t.Fatalf("receipt missing after the erase: %q", plain)
	}
	if strings.Contains(plain, "╭") || strings.Contains(plain, "Components") {
		t.Fatalf("a frame is left on screen: %q", plain)
	}
	if strings.Count(plain, "\n") != 1 {
		t.Fatalf("the receipt is one line: %q", plain)
	}

	// After the handoff a row is a plain receipt line, as in any run that
	// could not draw the card: a failed restart reports itself this way.
	skipped := card.Row(updateCardEngines[0], "")
	skipped.Finish(ToneWarn, "", "skipped: wrapper continuation failed", Informational())
	tail := StripANSI(out.String()[len(raw):])
	if !strings.Contains(tail, "Codex") || !strings.Contains(tail, "skipped: wrapper continuation failed") || strings.Contains(tail, "╭") {
		t.Fatalf("after a handoff rows print as lines: %q", tail)
	}
}

func TestUpdateCardCloseMarksUnfinishedRowsInterrupted(t *testing.T) {
	out := &syncBuffer{}
	card := StartUpdateCard(out, goldenCaps(80, false), UpdateCardOptions{LabelWidth: 9})
	card.Wrapper("1.1.6").Finish(ToneOK, "1.1.6", "up to date")
	rows := card.Engines(updateCardEngines)
	rows[0].Finish(ToneOK, "1", "up to date")
	card.Close()
	final := out.String()[strings.LastIndex(out.String(), "╭"):]
	plain := StripANSI(final)
	if !strings.Contains(plain, "Failed") || strings.Count(plain, "interrupted") != 3 {
		t.Fatalf("unfinished rows must read as interrupted and fail the card:\n%s", plain)
	}
}

func TestUpdateCardIsRaceFree(t *testing.T) {
	out := &syncBuffer{}
	card := StartUpdateCard(out, goldenCaps(100, true), UpdateCardOptions{LabelWidth: 9})
	wrapper := card.Wrapper("1.1.6")
	card.Announce(updateCardEngines)
	wrapper.Finish(ToneOK, "1.1.6", "up to date")
	rows := card.Engines(updateCardEngines)
	var workers sync.WaitGroup
	for i, row := range rows {
		workers.Add(1)
		go func() {
			defer workers.Done()
			for n := int64(0); n < 20; n++ {
				row.Observe(updateprogress.Event{Phase: "downloading", Bytes: n, Total: 20})
				row.SetVersion(fmt.Sprintf("1.%d.%d", i, n))
				time.Sleep(2 * time.Millisecond)
			}
			row.Finish(ToneOK, "1.0.0", "up to date")
		}()
	}
	workers.Wait()
	card.SetHost("web01.example.org")
	card.Close()
	if !strings.Contains(StripANSI(out.String()), "Up to date") {
		t.Fatalf("settled card lacks its verdict: %q", StripANSI(out.String()))
	}
}

func TestUpdateCardStatusKeepsContextMuted(t *testing.T) {
	caps := goldenCaps(100, true)
	c := frozenCard(caps, io.Discard)
	dim := caps.Palette.Dim
	snap := rowSnap{tone: ToneOK, closed: true}

	// It fits: one line, the first part in the text ink, the rest muted.
	lines := c.statusLines(snap, "updated · libc: glibc · synced", 60, true)
	if len(lines) != 1 || StripANSI(lines[0]) != "updated · libc: glibc · synced" {
		t.Fatalf("lines = %q", lines)
	}
	if strings.HasPrefix(lines[0], dim) || !strings.Contains(lines[0], dim+"libc: glibc") || !strings.Contains(lines[0], dim+"synced") {
		t.Fatalf("context is not muted after the first part: %q", lines[0])
	}

	// It does not fit: the break falls between parts, never inside one that
	// fits on a line of its own.
	lines = c.statusLines(snap, "updated · libc: glibc · synced", 22, true)
	var plain []string
	for _, l := range lines {
		plain = append(plain, StripANSI(l))
	}
	if strings.Join(plain, "|") != "updated · libc: glibc|· synced" {
		t.Fatalf("wrapped = %q", plain)
	}

	// A part longer than a line wraps by itself; later parts stay muted.
	lines = c.statusLines(snap, "update failed: a very long reason that cannot fit · sync skipped", 20, true)
	for _, l := range lines {
		if VisibleWidth(l) > 20 {
			t.Fatalf("line %q is wider than the column", StripANSI(l))
		}
	}
	if last := lines[len(lines)-1]; !strings.Contains(last, dim) || StripANSI(last) != "· sync skipped" {
		t.Fatalf("the context part is lost or not muted: %q", lines)
	}

	// A live row is one line cut at the width, with an ellipsis, and keeps
	// its colours.
	live := c.statusLines(snap, "updated · libc: glibc · synced", 14, false)
	if len(live) != 1 || VisibleWidth(live[0]) > 14 || !strings.HasSuffix(StripANSI(live[0]), "…") {
		t.Fatalf("live = %q", live)
	}

	// A failure's first part is red, a muted skip is dim, a warning amber.
	fail := c.statusLines(rowSnap{tone: ToneFail, closed: true}, "update failed · sync skipped", 60, true)
	if !strings.HasPrefix(fail[0], tonePalette(caps, ToneFail)) {
		t.Fatalf("failure not in the failure colour: %q", fail[0])
	}
	skip := c.statusLines(rowSnap{tone: ToneWarn, quiet: true, closed: true}, "skipped: binary override", 60, true)
	if !strings.HasPrefix(skip[0], dim) {
		t.Fatalf("an informational skip must be muted: %q", skip[0])
	}
}

func TestUpdateProgressTextFitsItsColumn(t *testing.T) {
	events := []updateprogress.Event{
		{Phase: "checking"},
		{Phase: "installing"},
		{Phase: "waiting for sync"},
		{Phase: "downloading", Artifact: "CLI", Bytes: 5 << 20, Total: 10 << 20},
		{Phase: "downloading", Artifact: "a long artifact name", Bytes: 5 << 20, Total: 10 << 20},
		{Phase: "downloading", Bytes: 7 << 20, Total: 0},
		{Phase: "downloading", Artifact: "CLI", Bytes: 99 << 20, Total: 100 << 20},
	}
	for _, caps := range []Caps{goldenCaps(80, true), goldenCaps(80, false), asciiCardCaps(80)} {
		for _, ev := range events {
			for width := 8; width <= 70; width++ {
				text := updateProgressText(caps, ev, width)
				if VisibleWidth(text) > width {
					t.Fatalf("%+v at width %d is %d cells: %q", ev, width, VisibleWidth(text), StripANSI(text))
				}
			}
		}
	}
	got := StripANSI(updateProgressText(goldenCaps(80, true), events[3], 60))
	if !strings.HasPrefix(got, "CLI downloading  50% ") || !strings.HasSuffix(got, "5.0M/10.0M") {
		t.Fatalf("progress = %q", got)
	}
}

func TestUpdateElapsed(t *testing.T) {
	for in, want := range map[time.Duration]string{
		-time.Second:                          "0.0 s",
		1400 * time.Millisecond:               "1.4 s",
		9940 * time.Millisecond:               "9.9 s",
		9990 * time.Millisecond:               "10 s",
		42 * time.Second:                      "42 s",
		59*time.Second + 999*time.Millisecond: "1m 00s",
		72 * time.Second:                      "1m 12s",
		(12*60 + 5) * time.Second:             "12m 05s",
	} {
		if got := updateElapsed(in); got != want {
			t.Errorf("updateElapsed(%v) = %q, want %q", in, got, want)
		}
	}
}

func TestUpdateCardColoursThePartThatCarriesTheTrouble(t *testing.T) {
	caps := goldenCaps(100, true)
	c := frozenCard(caps, io.Discard)
	warn, fail, dim := tonePalette(caps, ToneWarn), tonePalette(caps, ToneFail), caps.Palette.Dim

	// A held sync: what was done stays in the text ink, the pause is amber.
	held := rowSnap{tone: ToneWarn, closed: true, problems: []string{"sync paused: active session"}}
	line := c.statusLines(held, "updated · sync paused: active session", 80, true)[0]
	if !strings.HasPrefix(line, "updated") || !strings.Contains(line, warn+"sync paused: active session") || strings.Contains(line, warn+"updated") {
		t.Fatalf("the pause must be amber and the update plain: %q", line)
	}

	// A failed sync after a current component: only the failure is red.
	failed := rowSnap{tone: ToneFail, closed: true, problems: []string{"sync failed: connection refused"}}
	line = c.statusLines(failed, "up to date · libc: glibc · sync failed: connection refused", 100, true)[0]
	if !strings.HasPrefix(line, "up to date") || !strings.Contains(line, dim+"libc: glibc") || !strings.Contains(line, fail+"sync failed: connection refused") {
		t.Fatalf("only the sync failure may be red: %q", line)
	}

	// Several problems are each coloured; the context between them is muted.
	both := rowSnap{tone: ToneFail, closed: true, problems: []string{"update failed: checksum mismatch", "version report failed: HTTP 500"}}
	line = c.statusLines(both, "update failed: checksum mismatch · synced · version report failed: HTTP 500", 120, true)[0]
	if !strings.HasPrefix(line, fail+"update failed: checksum mismatch") || !strings.Contains(line, dim+"synced") || !strings.Contains(line, fail+"version report failed: HTTP 500") {
		t.Fatalf("both failures must be red around a muted context: %q", line)
	}

	// Without a named problem the first part is the problem, as for
	// "update failed: …" and for the wrapper's own rows.
	plain := rowSnap{tone: ToneFail, closed: true}
	if line = c.statusLines(plain, "update failed: x · sync skipped", 80, true)[0]; !strings.HasPrefix(line, fail+"update failed: x") || !strings.Contains(line, dim+"sync skipped") {
		t.Fatalf("the first part is the problem by default: %q", line)
	}

	// A row that succeeded keeps the text ink on its first part, and a muted
	// skip is muted from the first word.
	if line = c.statusLines(rowSnap{tone: ToneOK, closed: true}, "up to date · synced", 80, true)[0]; !strings.HasPrefix(line, "up to date") {
		t.Fatalf("a good row is in the text ink: %q", line)
	}
	if line = c.statusLines(rowSnap{tone: ToneWarn, quiet: true, closed: true}, "skipped: binary override · synced", 80, true)[0]; !strings.HasPrefix(line, dim+"skipped: binary override") {
		t.Fatalf("an informational skip is muted: %q", line)
	}

	// The same holds in the one-line live form, whatever is cut off.
	live := c.statusLines(held, "updated · sync paused: active session", 24, false)[0]
	if !strings.HasPrefix(live, "updated") || !strings.Contains(live, warn+"sync paused") || VisibleWidth(live) > 24 {
		t.Fatalf("live row: %q", live)
	}
}
