package terminalui

import (
	"bytes"
	"errors"
	"fmt"
	"image/color"
	"math"
	"sort"
	"strconv"
	"strings"
	"testing"
	"time"

	"charm.land/huh/v2"
	"charm.land/lipgloss/v2"
	"github.com/charmbracelet/colorprofile"
)

// FR-01: the cards must be readable at WCAG AA (4.5:1) on a white and on a
// black terminal. This test renders every coloured surface, replays the
// escapes on a small terminal model whose default colours are those of a
// light (black on white) or a dark (white on black) terminal, and measures
// the contrast of every text cell as the terminal would paint it.
//
// Box-drawing and block glyphs (frames, rules, quota bar cells) are graphics,
// not text, and are not measured. Run with -v to print every pair.

const wcagAA = 4.5

type termTheme struct {
	name   string
	fg, bg RGB
}

var termThemes = []termTheme{
	{"white terminal", RGB{0, 0, 0}, RGB{255, 255, 255}},
	{"black terminal", RGB{255, 255, 255}, RGB{0, 0, 0}},
}

type paintedCell struct {
	glyph  string
	fg, bg RGB
}

// replay interprets the SGR colour escapes of out the way a terminal does and
// returns the painted cells of every line. Cursor and erase controls carry no
// colour and are skipped.
func replay(out string, theme termTheme) [][]paintedCell {
	var lines [][]paintedCell
	var line []paintedCell
	fg, bg := theme.fg, theme.bg
	runes := []rune(out)
	for i := 0; i < len(runes); {
		r := runes[i]
		switch {
		case r == 0x1b && i+1 < len(runes) && runes[i+1] == '[':
			j := i + 2
			for j < len(runes) && (runes[j] < 0x40 || runes[j] > 0x7e) {
				j++
			}
			if j < len(runes) && runes[j] == 'm' {
				fg, bg = applyTestSGR(string(runes[i+2:j]), fg, bg, theme)
			}
			i = j + 1
		case r == '\n':
			lines = append(lines, line)
			line = nil
			i++
		case r == '\r':
			line = nil
			i++
		default:
			next, _ := nextCluster(runes, i)
			line = append(line, paintedCell{glyph: string(runes[i:next]), fg: fg, bg: bg})
			i = next
		}
	}
	if len(line) > 0 {
		lines = append(lines, line)
	}
	return lines
}

func applyTestSGR(params string, fg, bg RGB, theme termTheme) (RGB, RGB) {
	if params == "" {
		return theme.fg, theme.bg
	}
	parts := strings.Split(params, ";")
	for i := 0; i < len(parts); i++ {
		n, _ := strconv.Atoi(parts[i])
		switch {
		case n == 0:
			fg, bg = theme.fg, theme.bg
		case n == 39:
			fg = theme.fg
		case n == 49:
			bg = theme.bg
		case (n == 38 || n == 48) && i+1 < len(parts):
			var c RGB
			if parts[i+1] == "2" && i+4 < len(parts) {
				r, _ := strconv.Atoi(parts[i+2])
				g, _ := strconv.Atoi(parts[i+3])
				b, _ := strconv.Atoi(parts[i+4])
				c = RGB{float64(r), float64(g), float64(b)}
				i += 4
			} else if parts[i+1] == "5" && i+2 < len(parts) {
				idx, _ := strconv.Atoi(parts[i+2])
				c = xterm256(idx)
				i += 2
			}
			if n == 38 {
				fg = c
			} else {
				bg = c
			}
		case n >= 30 && n <= 37:
			fg = xterm256(n - 30)
		case n >= 90 && n <= 97:
			fg = xterm256(n - 90 + 8)
		case n >= 40 && n <= 47:
			bg = xterm256(n - 40)
		case n >= 100 && n <= 107:
			bg = xterm256(n - 100 + 8)
		}
	}
	return fg, bg
}

// xterm256 is xterm's default 256-colour table. Indexes 0-15 are terminal
// themed; xterm's defaults stand in for them.
func xterm256(i int) RGB {
	base := []RGB{{0, 0, 0}, {205, 0, 0}, {0, 205, 0}, {205, 205, 0}, {0, 0, 238}, {205, 0, 205}, {0, 205, 205}, {229, 229, 229},
		{127, 127, 127}, {255, 0, 0}, {0, 255, 0}, {255, 255, 0}, {92, 92, 255}, {255, 0, 255}, {0, 255, 255}, {255, 255, 255}}
	switch {
	case i < 16:
		return base[max(i, 0)]
	case i < 232:
		i -= 16
		step := func(v int) float64 {
			if v == 0 {
				return 0
			}
			return float64(55 + 40*v)
		}
		return RGB{step(i / 36), step(i / 6 % 6), step(i % 6)}
	default:
		v := float64(8 + 10*(i-232))
		return RGB{v, v, v}
	}
}

func luminance(c RGB) float64 {
	ch := func(v float64) float64 {
		v /= 255
		if v <= 0.04045 {
			return v / 12.92
		}
		return math.Pow((v+0.055)/1.055, 2.4)
	}
	return 0.2126*ch(c.R) + 0.7152*ch(c.G) + 0.0722*ch(c.B)
}

func contrast(a, b RGB) float64 {
	la, lb := luminance(a), luminance(b)
	if la < lb {
		la, lb = lb, la
	}
	return (la + 0.05) / (lb + 0.05)
}

func hexOf(c RGB) string {
	return fmt.Sprintf("#%02x%02x%02x", int(math.Round(c.R)), int(math.Round(c.G)), int(math.Round(c.B)))
}

// graphic reports frame, rule and bar glyphs, which are not text.
func graphic(glyph string) bool {
	for _, r := range glyph {
		if r == ' ' || (r >= 0x2500 && r <= 0x259F) || r == '▪' {
			continue
		}
		return false
	}
	return true
}

type contrastScene struct {
	name    string
	out     string
	columns int
}

func contrastCaps(profile colorprofile.Profile, columns int) Caps {
	caps := goldenCaps(columns, true)
	caps.Palette = richPalette(profile)
	caps.TrueColor = profile == colorprofile.TrueColor
	return caps
}

// contrastScenes renders every coloured surface once per persona at one
// terminal width; compact widths take other emit paths.
func contrastScenes(profile colorprofile.Profile, columns int) []contrastScene {
	var scenes []contrastScene
	add := func(name string, f func(*bytes.Buffer)) {
		var b bytes.Buffer
		f(&b)
		scenes = append(scenes, contrastScene{fmt.Sprintf("%s @%d", name, columns), b.String(), columns})
	}
	long := "Every account in the pool has reached its five-hour limit; the next window opens in forty-one minutes, or switch engines now."
	for _, pe := range [][2]string{{"cdx", "codex"}, {"clx", "claude"}, {"cgx", "grok"}, {"ckx", "kimi"}} {
		prefix, engine := pe[0], pe[1]
		caps := contrastCaps(profile, columns)
		add(prefix+" boot", func(b *bytes.Buffer) { printBootScreen(b, goldenScreen(prefix, engine, false), caps) })
		red := goldenScreen(prefix, engine, true)
		red.QuotaRows[1].Projection, red.QuotaRows[1].ProjectionTone, red.QuotaRows[1].Projected = " ~120% at reset", ToneWarn, 120
		red.BypassPermissions = true
		red.Launch.Problems = []string{"Managed settings drifted from the fleet."}
		add(prefix+" boot red", func(b *bytes.Buffer) { printBootScreen(b, red, caps) })
		add(prefix+" doctor", func(b *bytes.Buffer) { PrintDoctor(b, engineCaps(caps, prefix), goldenDoctor(true)) })
		add(prefix+" help", func(b *bytes.Buffer) {
			PrintWrapperHelp(b, caps, prefix, engine, []HelpItem{{Usage: prefix + " login", Description: "Sign in."}}, []HelpItem{{Usage: "--minimal", Description: "Portable output."}})
		})
		add(prefix+" footer", func(b *bytes.Buffer) {
			PrintExitFooter(b, caps, prefix, ExitFooter{RunDuration: 3 * time.Minute, ExitCode: 1, AuthStatus: "upload failed", AuthTone: ToneFail, EngineName: engine, EngineVersion: "1.2.3"})
		})
		add(prefix+" notices", func(b *bytes.Buffer) {
			for _, tone := range []Tone{ToneOK, ToneWarn, ToneFail, ToneDim} {
				PrintNotice(b, caps, Notice{Prefix: prefix, Topic: TopicQuota, Tone: tone, Message: "Recommend Claude (clx)", Details: []string{"5h window: 97% used"}})
			}
			PrintNotice(b, caps, Notice{Prefix: prefix, Topic: TopicAuth, Tone: ToneFail, Message: long, Details: []string{long}})
			PrintNotice(b, caps, Notice{Prefix: prefix, Topic: TopicStatus, Tone: ToneOK, Message: "agents", Table: [][]string{{"Engine", "Live", "Idle"}, {prefix, "2", "0"}}})
		})
		add(prefix+" progress", func(b *bytes.Buffer) {
			StartProgress(b, caps, prefix, TopicSync, "syncing with orchestrator").Done("synced")
			StartProgress(b, caps, prefix, TopicAuth, "checking").Fail("rejected")
		})
		add(prefix+" health", func(b *bytes.Buffer) {
			c := engineCaps(caps, prefix)
			PrintHealthRow(b, c, []HealthDot{{Name: "api", Tone: ToneOK, Updated: true}, {Name: "auth", Tone: ToneWarn}, {Name: "runner", Tone: ToneFail}, {Name: "mcp", Tone: ToneDim}})
			PrintResult(b, c, "Ready.", ToneOK)
			PrintResult(b, c, "Attention.", ToneWarn)
			PrintResult(b, c, "Blocked.", ToneFail)
			PrintResult(b, c, long, ToneFail)
			PrintHealthRow(b, c, []HealthDot{{Name: "api", Tone: ToneOK}, {Name: "auth", Tone: ToneWarn}, {Name: "runner", Tone: ToneFail},
				{Name: "mcp", Tone: ToneDim}, {Name: "skills", Tone: ToneOK, Updated: true}, {Name: "agents", Tone: ToneOK}, {Name: "config", Tone: ToneWarn}, {Name: "memory", Tone: ToneOK}})
		})
		add(prefix+" quota", func(b *bytes.Buffer) {
			c := engineCaps(caps, prefix)
			PrintQuotaRow(b, c, QuotaRow{Label: "5h", Used: 97, ResetAfter: time.Hour, WindowDuration: 5 * time.Hour, Projection: " ~130% at reset", ProjectionTone: ToneFail})
			PrintQuotaRow(b, c, QuotaRow{Label: "weekly", Used: 50, ResetAfter: 48 * time.Hour, WindowDuration: 168 * time.Hour, Stale: true})
			PrintQuotaReason(b, c, "", "weekly window nearly used", ToneWarn)
			PrintQuotaReason(b, c, "", "weekly limit reached", ToneFail)
			PrintQuotaReason(b, c, "", long, ToneWarn)
		})
		add(prefix+" updates", func(b *bytes.Buffer) {
			fmt.Fprintln(b, UpdateComplete(caps, prefix, "wrapper", "0.9.256", true))
			row := StartUpdateRow(b, caps, prefix, "0.9.255")
			row.Finish(ToneOK, "0.9.256", "updated")
		})
		add(prefix+" prompt", func(b *bytes.Buffer) {
			c := engineCaps(caps, prefix)
			printQuestionHeader(b, c, Question{Prefix: prefix, Topic: TopicQuota, Tone: ToneWarn, Title: "Switch to Codex (cdx)?", Details: []string{"5h window: 97% used"}}, true)
			fmt.Fprint(b, lineOptions(c, prefix, []Option{{Key: "1", Label: "Keep"}, {Key: "2", Label: "Switch"}}, "1"))
			fmt.Fprintln(b)
			fmt.Fprint(b, lineConfirm(c, Question{Prefix: prefix, Title: "Continue?"}))
			fmt.Fprintln(b)
			body := QuotaCompareLines(c, []QuotaCompare{
				{Label: "cdx", Used: 97, Projected: 130, Window: 5 * time.Hour, ResetIn: time.Hour},
				{Label: "clx", Used: 20, Window: 5 * time.Hour, ResetIn: 3 * time.Hour, Age: 10 * time.Minute},
			}, PromptBodyWidth(c, prefix, TopicQuota))
			printQuestionHeader(b, c, Question{Prefix: prefix, Topic: TopicQuota, Title: "Switch?", Body: body}, true)
		})
		add(prefix+" update run", func(b *bytes.Buffer) {
			run := StartUpdateRun(b, caps, []string{prefix, "cxx"})
			run.Row(0).Finish(ToneOK, "0.9.256", "updated")
			run.Row(1).Finish(ToneFail, "0.9.255", "update skipped")
			run.Close()
		})
		add(prefix+" failure", func(b *bytes.Buffer) {
			PrintFailure(b, caps, prefix, "config", errors.New("signed wrapper configuration unavailable"))
		})
	}
	add("update card", func(b *bytes.Buffer) {
		// Every tone a row can carry, in one card: failure, attention with its
		// guidance, a muted skip, an update and a current component.
		card := StartUpdateCard(b, contrastCaps(profile, columns), UpdateCardOptions{LabelWidth: 9})
		card.SetHost("web01.example.org")
		wrapper := card.Wrapper("1.1.6")
		rows := card.Engines(updateCardEngines)
		wrapper.Finish(ToneOK, "1.1.6", "up to date")
		rows[0].Finish(ToneOK, "0.161.0 → 0.162.0", "updated · synced", Updated())
		rows[1].Finish(ToneFail, "2.1.294", "update failed: installed version does not match target 2.1.295 · sync skipped")
		rows[2].Finish(ToneWarn, "1.0.46 → 1.0.50", "updated · sync paused: active session", Problem("sync paused: active session"), Hint("Close the active Grok session, then run cxx update again."))
		rows[3].Finish(ToneWarn, "2.5.3", "skipped: binary override", Informational())
		card.Close()
	})
	add("approval", func(b *bytes.Buffer) {
		started := time.Date(2026, 12, 14, 10, 0, 0, 0, time.UTC)
		drawApprovalBox(b, contrastCaps(profile, columns), approvalBoxData{StartedAt: started, LastCheck: started.Add(time.Minute), Checks: 3, Status: "insecure"})
	})
	return scenes
}

// bleed reports the first place where a background is still set when the
// output starts a new line or erases: a terminal fills the rest of that row
// (or the scrolled-in row) with it.
func bleed(out string, theme termTheme) string {
	_, bg := theme.fg, theme.bg
	fg := theme.fg
	for i := 0; i < len(out); i++ {
		if out[i] == '\n' || out[i] == '\r' {
			if bg != theme.bg {
				return fmt.Sprintf("byte %d: background %s across a line end", i, hexOf(bg))
			}
			continue
		}
		if out[i] != 0x1b || i+1 >= len(out) || out[i+1] != '[' {
			continue
		}
		j := i + 2
		for j < len(out) && (out[j] < 0x40 || out[j] > 0x7e) {
			j++
		}
		if j >= len(out) {
			break
		}
		switch out[j] {
		case 'm':
			fg, bg = applyTestSGR(out[i+2:j], fg, bg, theme)
		case 'K', 'J':
			if bg != theme.bg {
				return fmt.Sprintf("byte %d: erase with background %s", i, hexOf(bg))
			}
		}
		i = j
	}
	if bg != theme.bg {
		return "output ends with a background set"
	}
	return ""
}

// TestCardsAreReadableOnLightAndDarkTerminals is the FR-01 gate.
func TestCardsAreReadableOnLightAndDarkTerminals(t *testing.T) {
	type pair struct{ fg, bg string }
	// ANSI (16 colours) is measured against xterm's default table; real
	// 16-colour terminals substitute their theme's colours for it.
	var scenes []contrastScene
	for _, profile := range []colorprofile.Profile{colorprofile.TrueColor, colorprofile.ANSI256, colorprofile.ANSI} {
		pairs := map[pair]float64{}
		scenes = scenes[:0]
		for _, columns := range []int{32, 40, 60, 80, 120} {
			scenes = append(scenes, contrastScenes(profile, columns)...)
		}
		for _, scene := range scenes {
			// Under 40 columns most surfaces fall back to plain text.
			if scene.columns >= 40 && !strings.Contains(scene.out, "\x1b[") {
				t.Errorf("%v %s rendered no colour: %q", profile, scene.name, scene.out)
			}
			if where := bleed(scene.out, termThemes[0]); where != "" {
				t.Errorf("%v %s: %s", profile, scene.name, where)
			}
			// A painted line wider than the terminal auto-wraps with the
			// background set, and a scroll fills the new row with it. A
			// line exactly as wide is reset before its newline.
			for i, line := range strings.FieldsFunc(scene.out, func(r rune) bool { return r == '\n' || r == '\r' }) {
				if strings.Contains(line, "\x1b[4") && VisibleWidth(line) > scene.columns {
					t.Errorf("%v %s: painted line %d is %d cells on a %d-column terminal", profile, scene.name, i+1, VisibleWidth(line), scene.columns)
				}
			}
			for _, theme := range termThemes {
				worst, at := math.Inf(1), ""
				for y, line := range replay(scene.out, theme) {
					for x, cell := range line {
						if graphic(cell.glyph) {
							continue
						}
						ratio := contrast(cell.fg, cell.bg)
						pairs[pair{hexOf(cell.fg), hexOf(cell.bg)}] = ratio
						if ratio < worst {
							worst, at = ratio, fmt.Sprintf("line %d col %d %q %s on %s", y+1, x+1, cell.glyph, hexOf(cell.fg), hexOf(cell.bg))
						}
					}
				}
				if worst < wcagAA {
					t.Errorf("%v %s on a %s: %.2f:1 at %s", profile, scene.name, theme.name, worst, at)
				}
			}
		}
		keys := make([]pair, 0, len(pairs))
		for k := range pairs {
			keys = append(keys, k)
		}
		sort.Slice(keys, func(i, j int) bool { return pairs[keys[i]] < pairs[keys[j]] })
		for _, k := range keys {
			t.Logf("%v %s on %s: %.2f:1", profile, k.fg, k.bg, pairs[k])
		}
	}
}

// Without colour nothing is painted: NO_COLOR, --minimal and redirected
// output carry no escape at all.
func TestPlainOutputHasNoEscapes(t *testing.T) {
	for name, caps := range map[string]Caps{
		"NO_COLOR": goldenCaps(80, false),
		"minimal":  MinimalCaps(contrastCaps(colorprofile.TrueColor, 80)),
	} {
		var b bytes.Buffer
		printBootScreen(&b, goldenScreen("cdx", "codex", true), caps)
		PrintNotice(&b, caps, Notice{Prefix: "cdx", Topic: TopicQuota, Tone: ToneWarn, Message: "Recommend Claude (clx)"})
		PrintHealthRow(&b, caps, []HealthDot{{Name: "api", Tone: ToneFail}})
		PrintQuotaReason(&b, caps, "", "weekly limit reached", ToneFail)
		PrintDoctor(&b, caps, goldenDoctor(true))
		if strings.Contains(b.String(), "\x1b") {
			t.Fatalf("%s output carries escapes: %q", name, b.String())
		}
	}
}

// The interactive prompt (huh) never learns the terminal background, so its
// isDark is always false. Every foreground it can draw must pass on a white
// and on a black terminal, or on the chip it brings along. Styles without a
// foreground use the terminal's own pair.
func TestPromptThemeIsReadableLightAndDark(t *testing.T) {
	rgb := func(c color.Color) (RGB, bool) {
		if c == nil {
			return RGB{}, false
		}
		if _, none := c.(lipgloss.NoColor); none {
			return RGB{}, false
		}
		r, g, b, _ := c.RGBA()
		return RGB{float64(r >> 8), float64(g >> 8), float64(b >> 8)}, true
	}
	for _, prefix := range []string{"cdx", "clx", "cgx", "ckx"} {
		for _, dark := range []bool{false, true} {
			s := promptTheme(goldenCaps(80, true), prefix).Theme(dark)
			for name, style := range map[string]lipgloss.Style{
				"title": s.Focused.Title, "description": s.Focused.Description, "selector": s.Focused.SelectSelector,
				"option": s.Focused.Option, "selected": s.Focused.SelectedOption, "error": s.Focused.ErrorMessage,
				"error indicator": s.Focused.ErrorIndicator, "focused button": s.Focused.FocusedButton,
				"blurred button": s.Focused.BlurredButton, "help key": s.Help.ShortKey,
				"help": s.Help.ShortDesc, "help separator": s.Help.ShortSeparator,
				"group description": s.Group.Description,
			} {
				if style.GetFaint() {
					t.Errorf("prompt %s %s is faint, which lowers its contrast by an unknown amount", prefix, name)
				}
				fg, ok := rgb(style.GetForeground())
				if !ok {
					continue
				}
				backgrounds := []RGB{{255, 255, 255}, {0, 0, 0}}
				if bg, ok := rgb(style.GetBackground()); ok {
					backgrounds = []RGB{bg}
				}
				for _, bg := range backgrounds {
					ratio := contrast(fg, bg)
					t.Logf("prompt %s dark=%v %s: %s on %s %.2f:1", prefix, dark, name, hexOf(fg), hexOf(bg), ratio)
					if ratio < wcagAA {
						t.Errorf("prompt %s dark=%v %s: %s on %s is %.2f:1", prefix, dark, name, hexOf(fg), hexOf(bg), ratio)
					}
				}
			}
		}
	}
}

// Where the card canvas is painted the prompt is drawn on it completely, so a
// light terminal never shows half of it on white: the rail is a graphic at
// 3:1 and every text style at 4.5:1 on the canvas, whatever the terminal.
func TestPromptIsDrawnOnTheCanvas(t *testing.T) {
	canvas := HexRGB(HexCanvas)
	for _, prefix := range []string{"cdx", "clx", "cgx", "ckx"} {
		s := promptTheme(goldenCaps(80, true), prefix).Theme(false)
		for name, style := range map[string]lipgloss.Style{
			"base": s.Focused.Base, "title": s.Focused.Title, "description": s.Focused.Description,
			"option": s.Focused.Option, "note": s.Focused.NoteTitle, "help": s.Help.ShortDesc,
			// The header (title and description above the options) and the
			// blurred card the hint note is drawn in.
			"group title": s.Group.Title, "group description": s.Group.Description,
			"hint card": s.Blurred.Card, "blurred title": s.Blurred.Title, "blurred option": s.Blurred.Option,
		} {
			r, g, b, _ := style.GetBackground().RGBA()
			if got := (RGB{float64(r >> 8), float64(g >> 8), float64(b >> 8)}); got != canvas {
				t.Errorf("prompt %s %s is not on the canvas: background %s", prefix, name, hexOf(got))
			}
		}
		r, g, b, _ := s.Focused.Base.GetBorderLeftForeground().RGBA()
		rail := RGB{float64(r >> 8), float64(g >> 8), float64(b >> 8)}
		if got := contrast(rail, canvas); got < 3 {
			t.Errorf("prompt %s rail %s on the canvas is %.2f:1, want 3:1", prefix, hexOf(rail), got)
		}
	}
	// Without colour nothing changes: the terminal's own pair.
	plain := promptTheme(goldenCaps(80, false), "cdx").Theme(false)
	if _, none := plain.Focused.Title.GetBackground().(lipgloss.NoColor); !none {
		t.Error("a NO_COLOR prompt paints a background")
	}
}

// The whole menu is one rectangle on the canvas: the header, the body rows,
// the options, the row between the options and the hint, and the hint. A
// cell on the terminal's own background shows as a grey strip on a light page.
func TestSelectMenuIsOneRectangleOnTheCanvas(t *testing.T) {
	canvas := HexRGB(HexCanvas)
	for _, prefix := range []string{"cdx", "clx", "cgx", "ckx"} {
		caps := goldenCaps(80, true)
		accent := promptTheme(caps, prefix).Theme(false).Focused.SelectSelector.GetBackground()
		ar, ag, ab, _ := accent.RGBA()
		chip := RGB{float64(ar >> 8), float64(ag >> 8), float64(ab >> 8)}
		value := "1"
		field := huh.NewSelect[string]().
			Title(richQuestionTitle(caps, Question{Prefix: prefix, Topic: TopicQuota, Title: "Recommend Claude (clx)"})).
			Description(strings.TrimSuffix(canvasBlock(caps, "Codex  97%\nClaude  18%\n"), "\n")).
			Options(huh.NewOption("1  Keep", "1"), huh.NewOption("2  Switch", "2")).
			Value(&value)
		form := huh.NewForm(huh.NewGroup(field, huh.NewNote().Description(selectHint("1-2")))).
			WithTheme(promptTheme(caps, prefix)).WithWidth(70).WithShowHelp(false)
		form.Init()
		view := form.View()
		// A bare unstyled last row is the viewport's own padding, which only
		// exists outside a running program; the live frame is checked in the
		// real-terminal captures.
		if i := strings.LastIndex(view, "\n"); i >= 0 && !strings.Contains(view[i:], "\x1b") {
			view = view[:i]
		}
		if strings.Contains(view, " • ") || !strings.Contains(StripANSI(view), "q cancel") {
			t.Errorf("%s: the hint must use · and name the cancel key:\n%s", prefix, StripANSI(view))
		}
		for _, theme := range termThemes {
			lines := replay(view, theme)
			if len(lines) < 7 {
				t.Fatalf("%s: menu too short:\n%s", prefix, StripANSI(view))
			}
			for y, line := range lines {
				if len(line) == 0 {
					t.Errorf("%s/%s row %d is empty, so it is unpainted:\n%s", prefix, theme.name, y, StripANSI(view))
					continue
				}
				for x, cell := range line {
					if cell.bg != canvas && cell.bg != chip {
						t.Errorf("%s/%s cell %d,%d %q is on %s, not the canvas", prefix, theme.name, y, x, cell.glyph, hexOf(cell.bg))
						break
					}
				}
			}
		}
	}
}
