package terminalui

import (
	"bytes"
	"context"
	"errors"
	"io"
	"strings"
	"testing"
	"unicode/utf8"

	"github.com/charmbracelet/colorprofile"
)

func richTestCaps(columns int) Caps {
	return Caps{
		IsTTY: true, UTF8: true, Columns: columns,
		Palette:   Palette{Bold: "\x1b[1m", Dim: "\x1b[2m", Reset: "\x1b[0m", Green: "\x1b[32m", Orange: "\x1b[33m", Red: "\x1b[31m", Violet: "\x1b[35m", OK: "\x1b[32m", Warn: "\x1b[33m", Fail: "\x1b[31m"},
		BannerSym: BannerGlyphs{BoxH: "─"},
	}
}

func TestPlainNoticeKeepsGreppableSingleLine(t *testing.T) {
	long := "remove /tmp/" + strings.Repeat("a", 120) + "/auth.json: permission denied"
	got := FormatNotice(Caps{Columns: 40}, Notice{Prefix: "cdx", Topic: TopicUninstall, Tone: ToneFail, Message: long, Details: []string{"retry as root"}})
	want := "cdx uninstall: " + long + "\n  retry as root\n"
	if got != want {
		t.Fatalf("plain notice:\n got %q\nwant %q", got, want)
	}
	if got := FormatNotice(Caps{}, Notice{Prefix: "clx", Message: "ready"}); got != "clx: ready\n" {
		t.Fatalf("topic-less notice = %q", got)
	}
}

func TestPlainNoticeSanitizesForgedRows(t *testing.T) {
	got := FormatNotice(Caps{}, Notice{Prefix: "cdx", Topic: "auth", Message: "denied\n\x1b[31mcdx auth: forged → ok"})
	if strings.Count(got, "\n") != 1 || strings.Contains(got, "\x1b") || !strings.Contains(got, "->") {
		t.Fatalf("unsanitized plain notice: %q", got)
	}
}

func TestRichNoticeGrammarAndWidth(t *testing.T) {
	caps := richTestCaps(60)
	got := FormatNotice(caps, Notice{Prefix: "clx", Topic: TopicQuota, Tone: ToneWarn, Message: strings.Repeat("usage is high ", 8), Details: []string{"5h window: 97% used"}})
	plain := StripANSI(got)
	if !strings.HasPrefix(plain, "! clx quota       usage is high") {
		t.Fatalf("rich lead = %q", plain)
	}
	for _, line := range strings.Split(strings.TrimRight(plain, "\n"), "\n") {
		if VisibleWidth(line) > 60 {
			t.Fatalf("line exceeds width: %q", line)
		}
	}
	if !strings.Contains(got, "\x1b[35m\x1b[1mclx") {
		t.Fatalf("clx badge not in violet accent: %q", got)
	}
	if !strings.Contains(plain, "\n                  5h window: 97% used\n") {
		t.Fatalf("detail does not hang under the message column: %q", plain)
	}
}

func TestRichNoticeASCIIFallback(t *testing.T) {
	caps := richTestCaps(80)
	caps.UTF8 = false
	// TD-2: the ASCII glyphs are the card's (OK, !, X, -), never "+" or "x",
	// and each takes the same two-column slot.
	for tone, want := range map[Tone]string{
		ToneOK:   "OK cdx sync        Codex updated 1 -> 2\n",
		ToneWarn: "!  cdx sync        Codex updated 1 -> 2\n",
		ToneFail: "X  cdx sync        Codex updated 1 -> 2\n",
		ToneDim:  "-  cdx sync        Codex updated 1 -> 2\n",
	} {
		got := StripANSI(FormatNotice(caps, Notice{Prefix: "cdx", Topic: TopicSync, Tone: tone, Message: "Codex updated 1 → 2"}))
		if got != want {
			t.Fatalf("ascii rich notice (%s) = %q, want %q", tone, got, want)
		}
	}
}

func TestLineSelectSemantics(t *testing.T) {
	q := Question{Prefix: "cdx", Topic: TopicQuota, Title: "Recommend Claude (clx)"}
	opts := []Option{{Key: "1", Label: "Keep Codex (cdx)"}, {Key: "2", Label: "Switch to Claude (clx)"}}
	for _, tc := range []struct {
		in, want string
		err      bool
	}{
		{in: "\n", want: "1"},
		{in: "2\n", want: "2"},
		{in: "q\n", err: true},
		{in: "maybe\n", err: true},
		{in: "", err: true},
	} {
		var out bytes.Buffer
		got, err := Select(context.Background(), Caps{}, strings.NewReader(tc.in), &out, q, opts, "1")
		if tc.err != errors.Is(err, ErrPromptCancelled) || (!tc.err && got != tc.want) {
			t.Fatalf("%q: got %q err %v", tc.in, got, err)
		}
		if !strings.Contains(out.String(), "cdx quota: Recommend Claude (clx)\n[1] Keep Codex (cdx)  [2] Switch to Claude (clx)  [q] Cancel  (Enter: 1): ") {
			t.Fatalf("line prompt = %q", out.String())
		}
	}
}

func TestLineConfirmSharesReaderWithoutReadAhead(t *testing.T) {
	in := strings.NewReader("yes\nn\n")
	var out bytes.Buffer
	q := Question{Prefix: "clx", Topic: TopicAuth, Title: "Continue?"}
	first, err := Confirm(context.Background(), Caps{}, in, &out, q)
	if err != nil || !first {
		t.Fatalf("first confirm = %v %v", first, err)
	}
	second, err := Confirm(context.Background(), Caps{}, in, &out, q)
	if err != nil || second {
		t.Fatalf("second confirm lost its line: %v %v", second, err)
	}
	if _, err := Confirm(context.Background(), Caps{}, in, &out, q); !errors.Is(err, ErrPromptCancelled) {
		t.Fatalf("EOF confirm err = %v", err)
	}
}

func TestLineConfirmHonoursContext(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	r, w := io.Pipe()
	defer w.Close()
	if _, err := Confirm(ctx, Caps{}, r, &bytes.Buffer{}, Question{Title: "Continue?"}); !errors.Is(err, ErrPromptCancelled) {
		t.Fatalf("cancelled context err = %v", err)
	}
}

func TestForceMinimalReachesDeepCallers(t *testing.T) {
	SetForceMinimal(true)
	t.Cleanup(func() { SetForceMinimal(false) })
	caps := DetectCaps("")
	if caps.IsTTY || !caps.Dumb || caps.UTF8 || caps.Palette != (Palette{}) {
		t.Fatalf("forced minimal caps = %+v", caps)
	}
}

func TestLineConfirmDefaultYes(t *testing.T) {
	q := Question{Prefix: "cdx", Topic: TopicAuth, Title: "Run `codex login` now?", DefaultYes: true}
	for _, tc := range []struct {
		in   string
		want bool
		err  bool
	}{
		{in: "\n", want: true},
		{in: "y\n", want: true},
		{in: "n\n", want: false},
		{in: "", err: true},
	} {
		var out bytes.Buffer
		got, err := Confirm(context.Background(), Caps{}, strings.NewReader(tc.in), &out, q)
		if tc.err != errors.Is(err, ErrPromptCancelled) || (!tc.err && got != tc.want) {
			t.Fatalf("%q: got %v err %v", tc.in, got, err)
		}
		if !strings.Contains(out.String(), "Run `codex login` now? [Y/n]: ") {
			t.Fatalf("default-yes prompt = %q", out.String())
		}
	}
}

func TestNoticeTableKeepsAlignmentAndUsesNarrowRecords(t *testing.T) {
	n := Notice{Prefix: "cdx", Topic: "communicator", Message: "running", Table: [][]string{{"ENGINE", "LEASE", "PROVIDER"}, {"codex", "29", "13"}, {"grok", "1", "?"}}}
	plain := FormatNotice(Caps{}, n)
	if !strings.Contains(plain, "ENGINE | LEASE | PROVIDER") || !strings.Contains(plain, "codex  | 29    | 13") {
		t.Fatalf("unaligned table: %s", plain)
	}
	narrow := FormatNotice(Caps{IsTTY: true, Dumb: true, Columns: 22}, n)
	if strings.Contains(narrow, " | ") || !strings.Contains(narrow, "lease=29") || !strings.Contains(narrow, "provider=13") {
		t.Fatalf("narrow table: %s", narrow)
	}
	for _, line := range strings.Split(strings.TrimSuffix(narrow, "\n"), "\n") {
		if VisibleWidth(line) > 22 {
			t.Fatalf("line too wide: %q", line)
		}
	}
	n.Table = [][]string{{"ENGINE", "COUNT"}, {"\x1b[31mco\ndex\x1b[0m", "2"}}
	if out := FormatNotice(Caps{}, n); strings.Contains(out, "\x1b") || strings.Contains(out, "co\ndex") {
		t.Fatalf("unsafe table: %q", out)
	}
}

func TestNoticeTableRichDrawsRuleAndDimsZeros(t *testing.T) {
	n := Notice{Prefix: "cdx", Topic: "communicator", Message: "running", Table: [][]string{{"ENGINE", "LEASE"}, {"codex", "29"}, {"claude", "0"}}}
	caps := DetectCapsFor(&strings.Builder{}, "")
	caps.IsTTY, caps.UTF8, caps.Dumb, caps.NoColor, caps.Columns = true, true, false, false, 100
	caps.Palette = Palette{Dim: "<d>", Reset: "<r>"}
	caps.BannerSym.BoxV, caps.BannerSym.BoxH = "│", "─"
	out := FormatNotice(caps, n)
	if !strings.Contains(out, "─┼─") || !strings.Contains(out, "<d>    0<r>") || strings.Contains(out, "<d>   29<r>") {
		t.Fatalf("rich table: %q", out)
	}
	if strings.Contains(out, "-+-") {
		t.Fatalf("plain rule leaked: %q", out)
	}
}

// TD-2: notices, updates and progress rows use one status glyph set,
// ✓ ! × · ↑ (docs/terminal-design.md section 3), plus words. The retired
// ▲ ✗ ↻ › must not come back.
func TestStatusGlyphsAreTheTD2Set(t *testing.T) {
	caps := richTestCaps(80)
	caps.Palette = Palette{}
	for _, tone := range []Tone{ToneOK, ToneWarn, ToneFail, ToneDim} {
		got := StripANSI(FormatNotice(caps, Notice{Prefix: "cdx", Topic: TopicQuota, Tone: tone, Message: "message"}))
		if first, _ := utf8.DecodeRuneInString(got); !strings.ContainsRune("✓!×·↑", first) {
			t.Errorf("tone %v starts with %q: %q", tone, first, got)
		}
	}
	var all strings.Builder
	all.WriteString(UpdateProgress(caps, "cdx", "wrapper", "0.6.41", "0.6.42"))
	all.WriteString(UpdateComplete(caps, "cdx", "wrapper", "0.6.42", false))
	all.WriteString(UpdateFailure(caps, "cdx", "wrapper", "0.6.42", errors.New("checksum mismatch")))
	var out bytes.Buffer
	p := StartProgress(&out, caps, "cdx", TopicSync, "syncing")
	p.Done("synced")
	all.WriteString(out.String())
	for _, banned := range "▲✗↻›✔✘⚠" {
		if strings.ContainsRune(all.String(), banned) {
			t.Errorf("status glyph %q is outside the TD-2 set:\n%s", banned, all.String())
		}
	}
	for _, tone := range []Tone{ToneOK, ToneWarn, ToneFail, ToneDim} {
		row := &UpdateRow{caps: caps}
		if glyph := row.resultGlyph(tone); !strings.Contains("✓!×", glyph) {
			t.Errorf("update row glyph for %v is %q", tone, glyph)
		}
	}
}

// Notices printed one after another share one right edge on the canvas, so a
// light terminal shows one dark surface, not a patchwork of runs.
func TestRichNoticesShareOneCanvasWidth(t *testing.T) {
	for _, cols := range []int{60, 80, 100, 140} {
		caps := Caps{IsTTY: true, TrueColor: true, UTF8: true, Columns: cols, Palette: RichPalette(colorprofile.TrueColor)}
		want := min(cols-2, maxCardWidth)
		for _, n := range []Notice{
			{Prefix: "cdx", Topic: TopicSync, Tone: ToneOK, Message: "Codex updated"},
			{Prefix: "cdx", Topic: TopicUpload, Tone: ToneFail, Message: "server rejected the credential upload", Details: []string{"Retry with `cdx auth-upload` later."}},
		} {
			for _, line := range strings.Split(strings.TrimSuffix(FormatNotice(caps, n), "\n"), "\n") {
				if got := VisibleWidth(line); got != want {
					t.Fatalf("cols %d: line %q is %d wide, want %d", cols, line, got, want)
				}
			}
		}
	}
}

// T-2: routine information (another session is active, a routine update) is a
// muted "·", never a bold "!" or a green tick.
func TestRoutineNoticesAreMutedInformation(t *testing.T) {
	caps := goldenCaps(80, true)
	for _, n := range []Notice{
		{Prefix: "cdx", Topic: TopicSession, Tone: ToneDim, Message: "another session is active; managed sync paused"},
		{Prefix: "cdx", Topic: TopicSync, Tone: ToneDim, Message: "Codex updated 0.144.0 → 0.144.1"},
	} {
		out := FormatNotice(caps, n)
		plain := StripANSI(out)
		if !strings.Contains(plain, "· cdx") || strings.ContainsAny(plain, "!✓") || strings.Count(out, caps.Palette.Bold) > 1 { // the engine badge is the only bold
			t.Fatalf("a routine notice must be a muted note: %q", out)
		}
	}
}

// T-10: every named topic shares one message column, the longest included,
// and a command in a message or detail prints without backticks.
func TestNoticeTopicsShareOneMessageColumn(t *testing.T) {
	caps := richTestCaps(80)
	column := -1
	for _, topic := range []string{TopicSync, TopicAuth, TopicUpload, TopicUninstall} {
		got := StripANSI(FormatNotice(caps, Notice{Prefix: "cdx", Topic: topic, Tone: ToneFail, Message: "server rejected the upload", Details: []string{"Retry with `cdx auth-upload` later."}}))
		lines := strings.Split(got, "\n")
		at := strings.Index(lines[0], "server rejected")
		if column == -1 {
			column = at
		}
		if at != column {
			t.Fatalf("topic %q starts its message at %d, want %d:\n%s", topic, at, column, got)
		}
		if strings.Contains(got, "`") || !strings.Contains(lines[1], "Retry with cdx auth-upload later.") {
			t.Fatalf("detail keeps its backticks or lost its column:\n%s", got)
		}
	}
	plain := FormatNotice(Caps{}, Notice{Prefix: "cdx", Topic: TopicUpload, Tone: ToneFail, Message: "run `cdx doctor`", Details: []string{"Retry with `cdx auth-upload` later."}})
	if strings.Contains(plain, "`") {
		t.Fatalf("plain notice keeps backticks: %q", plain)
	}
}
