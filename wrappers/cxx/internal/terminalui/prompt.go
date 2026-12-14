package terminalui

import (
	"context"
	"errors"
	"fmt"
	"image/color"
	"io"
	"os"
	"strings"

	"charm.land/bubbles/v2/key"
	tea "charm.land/bubbletea/v2"
	"charm.land/huh/v2"
	"charm.land/lipgloss/v2"
	"golang.org/x/term"
)

// ErrPromptCancelled reports Ctrl-C, Esc, q, EOF, or a cancelled context.
// Callers map it to the same outcome as an explicit "Cancel" choice.
var ErrPromptCancelled = errors.New("prompt cancelled")

// Question is the shared header for Select and Confirm. Prefix/Topic place the
// question in the same notice grammar as every other wrapper message.
type Question struct {
	Prefix  string
	Topic   string
	Tone    Tone
	Title   string
	Details []string
	// Body replaces Details on rich destinations with pre-styled lines
	// (for example QuotaCompareLines). Plain destinations keep Details.
	Body []string
	// DefaultYes makes Confirm answer Yes on a bare Enter ([Y/n]) and
	// preselects Yes in the rich form. EOF and cancellation still refuse.
	DefaultYes bool
}

// Option is one Select choice. Key is what a line-mode user types and what
// Select returns; Label is shown in both modes. A single-character Key is
// also a hotkey in the rich menu: pressing it selects without Enter.
type Option struct {
	Key   string
	Label string
}

// Select asks for one option. Rich terminals get an arrow-key menu; every
// other destination gets a single line prompt on the same reader:
//
//	[1] Keep Codex (cdx)  [2] Switch to Claude (clx)  [q] Cancel (Enter: 1):
//
// In line mode Enter picks def, a listed key picks that option and anything
// else (including EOF) cancels, so an ambiguous answer never switches.
func Select(ctx context.Context, caps Caps, in io.Reader, out io.Writer, q Question, options []Option, def string) (string, error) {
	if len(options) == 0 {
		return "", ErrPromptCancelled
	}
	if def == "" {
		def = options[0].Key
	}
	if interactiveTerminal(caps, in, out) {
		return selectRich(ctx, caps, in, out, q, options, def)
	}
	printQuestionHeader(out, caps, q, true)
	fmt.Fprint(out, lineOptions(caps, q.Prefix, options, def))
	answer, err := readLine(ctx, in)
	if err != nil {
		return "", ErrPromptCancelled
	}
	if answer == "" {
		return def, nil
	}
	for _, o := range options {
		if strings.EqualFold(answer, o.Key) {
			return o.Key, nil
		}
	}
	return "", ErrPromptCancelled
}

// Confirm asks a yes/no question that defaults to No (Yes with DefaultYes).
// Line mode accepts y or yes, plus a bare Enter under DefaultYes; any other
// answer is No and a read failure is ErrPromptCancelled.
func Confirm(ctx context.Context, caps Caps, in io.Reader, out io.Writer, q Question) (bool, error) {
	if interactiveTerminal(caps, in, out) {
		return confirmRich(ctx, caps, in, out, q)
	}
	printQuestionHeader(out, caps, q, false)
	fmt.Fprint(out, lineConfirm(caps, q))
	answer, err := readLine(ctx, in)
	if err != nil {
		return false, ErrPromptCancelled
	}
	if answer == "" {
		return q.DefaultYes, nil
	}
	return answer == "y" || answer == "yes", nil
}

// lineOptions renders the one-line menu. Plain destinations get the exact
// historical "[1] Label  [q] Cancel (Enter: 1): " form; styled terminals add
// the engine accent to the keys and mute the hint, never changing the text.
func lineOptions(caps Caps, prefix string, options []Option, def string) string {
	caps = engineCaps(caps, prefix)
	key, dim, reset := "", "", ""
	if !noticePlain(caps) {
		key, dim, reset = caps.BannerColor(), caps.Palette.Dim, caps.Palette.Reset
	}
	parts := make([]string, 0, len(options)+2)
	for _, o := range options {
		parts = append(parts, key+"["+PlainInline(o.Key)+"]"+reset+" "+lineLabel(caps, o.Label))
	}
	parts = append(parts, key+"[q]"+reset+" Cancel")
	parts = append(parts, dim+"(Enter: "+PlainInline(def)+")"+reset+":")
	width := promptWidth(caps)
	var lines []string
	for _, line := range packPieces(parts, width, 2) {
		if VisibleWidth(line) > width {
			// Only a very narrow terminal gets here; wrapping drops the
			// styling but keeps every word visible.
			lines = append(lines, WrapText(line, width)...)
			continue
		}
		if noticePlain(caps) {
			// A plain destination keeps the exact historical text, unpainted.
			lines = append(lines, line)
			continue
		}
		lines = append(lines, onCanvas(caps, line))
	}
	return strings.Join(lines, "\n") + " "
}

func lineConfirm(caps Caps, q Question) string {
	caps = engineCaps(caps, q.Prefix)
	width := promptWidth(caps)
	choice := "[y/N]"
	if q.DefaultYes {
		choice = "[Y/n]"
	}
	if noticePlain(caps) {
		return strings.Join(WrapText(PlainInline(q.Title)+" "+choice+":", width), "\n") + " "
	}
	p := caps.Palette
	tone := questionTone(q)
	lead := noticeGlyph(caps, tone) + " "
	lines := WrapText(inlineFor(caps, q.Title)+" "+choice+":", width-VisibleWidth(lead))
	out := make([]string, len(lines))
	for i, line := range lines {
		head := strings.Repeat(" ", VisibleWidth(lead))
		if i == 0 {
			head = tonePalette(caps, tone) + lead + p.Reset
		}
		line = strings.Replace(line, choice+":", p.Dim+choice+p.Reset+":", 1)
		out[i] = onCanvas(caps, head+p.Bold+line+p.Reset)
	}
	return strings.Join(out, "\n") + " "
}

// promptWidth leaves one cell for the cursor after the trailing space. Unlike
// notices, prompt lines wrap on every destination: options are packed whole,
// so wrapping never splits a key from its label, and a menu is not a log
// record anyone greps.
func promptWidth(caps Caps) int {
	w := caps.Columns
	if w <= 0 {
		w = 80
	}
	if w > 2 {
		w -= 2
	}
	return w
}

func lineLabel(caps Caps, label string) string {
	if noticePlain(caps) {
		return PlainInline(label)
	}
	return inlineFor(caps, label)
}

// printQuestionHeader prints the context lines of a line-mode question. The
// title is part of the notice for Select and of the prompt line for Confirm.
func printQuestionHeader(out io.Writer, caps Caps, q Question, titleInNotice bool) {
	if titleInNotice {
		if len(q.Body) > 0 && !noticePlain(caps) {
			PrintNotice(out, caps, Notice{Prefix: q.Prefix, Topic: q.Topic, Tone: questionTone(q), Message: q.Title})
			pad := strings.Repeat(" ", noticeIndent(caps, q.Prefix, q.Topic))
			var body strings.Builder
			for _, line := range q.Body {
				body.WriteString(pad + line + "\n")
			}
			fmt.Fprint(out, canvasBlock(caps, body.String()))
			return
		}
		PrintNotice(out, caps, Notice{Prefix: q.Prefix, Topic: q.Topic, Tone: questionTone(q), Message: q.Title, Details: q.Details})
		return
	}
	if len(q.Details) > 0 {
		PrintNotice(out, caps, Notice{Prefix: q.Prefix, Topic: q.Topic, Tone: questionTone(q), Message: q.Details[0], Details: q.Details[1:]})
	}
}

func questionTone(q Question) Tone {
	if q.Tone == "" {
		return ToneWarn
	}
	return q.Tone
}

// interactiveTerminal requires a rich-capable destination and real terminal
// descriptors on both ends. Tests, pipes, --minimal and TERM=dumb all take
// the line path, which reads exactly one line from the caller's reader.
func interactiveTerminal(caps Caps, in io.Reader, out io.Writer) bool {
	if !caps.IsTTY || caps.Dumb || caps.Columns < minRichColumns {
		return false
	}
	fin, ok := in.(*os.File)
	if !ok || !term.IsTerminal(int(fin.Fd())) {
		return false
	}
	fout, ok := out.(*os.File)
	return ok && term.IsTerminal(int(fout.Fd()))
}

// readLine reads one answer and honours ctx cancellation. It reads byte by
// byte so a caller asking several questions on one reader never loses input
// to read-ahead. On cancellation the reading goroutine lingers until the next
// newline; every caller is about to exit or exec, so that is harmless.
func readLine(ctx context.Context, in io.Reader) (string, error) {
	type answer struct {
		text string
		err  error
	}
	ch := make(chan answer, 1)
	go func() {
		s, err := readOneLine(in)
		ch <- answer{s, err}
	}()
	select {
	case <-ctx.Done():
		return "", ctx.Err()
	case a := <-ch:
		if a.err != nil && strings.TrimSpace(a.text) == "" {
			return "", a.err
		}
		return strings.ToLower(strings.TrimSpace(a.text)), nil
	}
}

func readOneLine(r io.Reader) (string, error) {
	var b strings.Builder
	buf := make([]byte, 1)
	for {
		n, err := r.Read(buf)
		if n == 1 {
			if buf[0] == '\n' {
				return b.String(), nil
			}
			b.WriteByte(buf[0])
		}
		if err != nil {
			return b.String(), err
		}
	}
}

func selectRich(ctx context.Context, caps Caps, in io.Reader, out io.Writer, q Question, options []Option, def string) (string, error) {
	value := def
	hotkeys := []string{}
	opts := make([]huh.Option[string], 0, len(options))
	for _, o := range options {
		label := CleanInline(o.Label)
		if len([]rune(o.Key)) == 1 {
			hotkeys = append(hotkeys, o.Key)
			label = o.Key + "  " + label
		}
		opts = append(opts, huh.NewOption(label, o.Key))
	}
	description := strings.Join(cleanDetails(q.Details), "\n")
	if len(q.Body) > 0 {
		// Body lines carry status colours; like every coloured line they
		// sit on the canvas, not on the terminal's unknown background.
		description = strings.TrimSuffix(canvasBlock(caps, strings.Join(q.Body, "\n")+"\n"), "\n")
	}
	field := huh.NewSelect[string]().
		Title(richQuestionTitle(caps, q)).
		Description(description).
		Options(opts...).
		Value(&value)
	hot := ""
	var filter func(tea.Model, tea.Msg) tea.Msg
	if len(hotkeys) > 0 {
		// Intercept hotkeys before huh sees them: record the choice and
		// quit, leaving the field and its bound value untouched.
		filter = func(_ tea.Model, msg tea.Msg) tea.Msg {
			if k, ok := msg.(tea.KeyPressMsg); ok && hot == "" {
				for _, h := range hotkeys {
					if k.String() == h {
						hot = h
						return tea.QuitMsg{}
					}
				}
			}
			return msg
		}
	}
	if err := runForm(ctx, caps, in, out, q.Prefix, field, filter, hotkeyHelp(hotkeys), selectHint(hotkeyHelp(hotkeys))); err != nil {
		return "", err
	}
	if hot != "" {
		value = hot
	}
	for _, o := range options {
		if o.Key == value {
			printReceipt(out, caps, q, o.Label)
		}
	}
	return value, nil
}

func confirmRich(ctx context.Context, caps Caps, in io.Reader, out io.Writer, q Question) (bool, error) {
	value := q.DefaultYes
	field := huh.NewConfirm().
		Title(richQuestionTitle(caps, q)).
		Description(strings.Join(cleanDetails(q.Details), "\n")).
		Affirmative("Yes").
		Negative("No").
		Value(&value)
	if err := runForm(ctx, caps, in, out, q.Prefix, field, nil, "", "←/→ toggle · y yes · n no · enter submit · q cancel"); err != nil {
		return false, err
	}
	answer := "No"
	if value {
		answer = "Yes"
	}
	printReceipt(out, caps, q, answer)
	return value, nil
}

// printReceipt leaves one line in scrollback after an interactive prompt,
// which clears itself on exit: the question and the answer that was given.
func printReceipt(out io.Writer, caps Caps, q Question, answer string) {
	arrow := " → "
	if !caps.UTF8 {
		arrow = " -> "
	}
	PrintNotice(out, caps, Notice{Prefix: q.Prefix, Topic: q.Topic, Tone: ToneDim, Message: q.Title + arrow + answer})
}

// selectHint is the help line of a menu, drawn as a note on the canvas.
func selectHint(hotkeys string) string {
	if hotkeys == "" {
		return "↑ up · ↓ down · enter choose · q cancel"
	}
	return "↑ up · ↓ down · " + hotkeys + "/enter choose · q cancel"
}

// hotkeyHelp names the hotkey range for the help line: "1-4".
func hotkeyHelp(keys []string) string {
	switch len(keys) {
	case 0:
		return ""
	case 1:
		return keys[0]
	}
	return keys[0] + "-" + keys[len(keys)-1]
}

// runForm runs one huh field. A non-nil filter sees every message first
// (Select hotkeys); hotkeys names them in the help line and disables huh's
// "/" filter so typed characters never land in a filter box.
func runForm(ctx context.Context, caps Caps, in io.Reader, out io.Writer, prefix string, field huh.Field, filter func(tea.Model, tea.Msg) tea.Msg, hotkeys, hint string) error {
	keys := huh.NewDefaultKeyMap()
	keys.Quit = key.NewBinding(key.WithKeys("ctrl+c", "esc", "q"), key.WithHelp("q", "cancel"))
	if hotkeys != "" {
		keys.Select.Filter = key.NewBinding(key.WithKeys("/"), key.WithDisabled())
		keys.Select.Submit = key.NewBinding(key.WithKeys("enter"), key.WithHelp(hotkeys+"/enter", "choose"))
	}
	width := caps.Columns - 2
	if width > maxCardWidth {
		width = maxCardWidth
	}
	// The hint is a note, never huh's help line: huh joins its help items with
	// a plain " • " the theme can neither paint nor change, which would leave
	// terminal-coloured specks on the canvas and a bullet the design forbids.
	group := huh.NewGroup(field, huh.NewNote().Description(hint))
	form := huh.NewForm(group)
	if filter != nil {
		// WithProgramOptions replaces huh's option list, so it must run
		// before WithInput/WithOutput append theirs.
		form = form.WithProgramOptions(tea.WithFilter(filter))
	}
	form = form.
		WithInput(in).
		WithOutput(out).
		WithKeyMap(keys).
		WithTheme(promptTheme(engineCaps(caps, prefix), prefix)).
		WithWidth(width).
		WithShowHelp(false)
	err := form.RunWithContext(ctx)
	switch {
	case err == nil:
		return nil
	case errors.Is(err, huh.ErrUserAborted), errors.Is(err, context.Canceled), errors.Is(err, context.DeadlineExceeded):
		return ErrPromptCancelled
	default:
		return err
	}
}

func richQuestionTitle(caps Caps, q Question) string {
	prefix := CleanInline(q.Prefix)
	if prefix == "" {
		prefix = "cxx"
	}
	head := noticeGlyph(caps, questionTone(q)) + " " + prefix
	if topic := CleanInline(q.Topic); topic != "" {
		head += " · " + topic
	}
	return head + "  " + CleanInline(q.Title)
}

func cleanDetails(details []string) []string {
	out := make([]string, 0, len(details))
	for _, d := range details {
		if d = CleanInline(d); d != "" {
			out = append(out, d)
		}
	}
	return out
}

// promptTheme maps the wrapper design tokens onto huh so a prompt reads as
// part of the same product as the boot card: engine accent for focus, muted
// descriptions, and the shared green/red for the confirm buttons.
//
// huh never learns the terminal background (it does not ask, and asking
// could leave a late reply in the engine's input), so its isDark is always
// false. Every style therefore has to read on a white and on a black
// terminal: ink is the terminal's own foreground, muted text is a mid grey
// that passes on both, and accent or status colour only ever appears as a
// chip behind dark text.
//
// Where the wrapper paints the card canvas, the whole prompt sits on it too:
// the rail, header, options and help all take the canvas background and the
// card ink, so the prompt reads the same on a light and a dark terminal and
// never splits into a canvas half and a terminal half.
func promptTheme(caps Caps, prefix string) huh.Theme {
	accentHex := hexPersonaCodex
	switch {
	case caps.Theme == ThemeKimi || strings.EqualFold(prefix, "ckx"):
		accentHex = hexPersonaKimi
	case caps.Theme == ThemeViolet || strings.EqualFold(prefix, "clx"):
		accentHex = hexPersonaClaude
	case caps.Theme == ThemeGrok || caps.Theme == ThemeGreen || strings.EqualFold(prefix, "cgx"):
		accentHex = hexPersonaGrok
	case caps.Theme == ThemePink:
		accentHex = hexPink
	}
	return huh.ThemeFunc(func(isDark bool) *huh.Styles {
		t := huh.ThemeBase(isDark)
		accent := lipgloss.Color(accentHex)
		muted := lipgloss.Color(hexPromptMuted)
		onAccent := lipgloss.Color("#101218")
		chipInk, chip := lipgloss.Color("#1F2330"), lipgloss.Color("#E6E8F0")
		fail := lipgloss.Color(hexStatusFail)

		t.Focused.Base = t.Focused.Base.BorderForeground(accent)
		t.Focused.Card = t.Focused.Base
		t.Focused.Title = lipgloss.NewStyle().Bold(true)
		t.Focused.Description = lipgloss.NewStyle().Foreground(muted)
		t.Focused.SelectSelector = lipgloss.NewStyle().Foreground(onAccent).Background(accent).SetString("❯ ")
		t.Focused.Option = lipgloss.NewStyle()
		t.Focused.SelectedOption = lipgloss.NewStyle().Foreground(onAccent).Background(accent).Bold(true)
		t.Focused.ErrorIndicator = t.Focused.ErrorIndicator.Foreground(onAccent).Background(fail)
		t.Focused.ErrorMessage = t.Focused.ErrorMessage.Foreground(onAccent).Background(fail)
		t.Focused.FocusedButton = t.Focused.FocusedButton.Foreground(onAccent).Background(accent).Bold(true)
		t.Focused.BlurredButton = t.Focused.BlurredButton.Foreground(chipInk).Background(chip)
		t.Focused.Next = t.Focused.FocusedButton

		t.Blurred = t.Focused
		t.Blurred.Base = t.Focused.Base.BorderStyle(lipgloss.HiddenBorder())
		t.Blurred.Card = t.Focused.Base // the hint note keeps the rail
		t.FieldSeparator = lipgloss.NewStyle().SetString("\n")
		t.Group.Title = t.Focused.Title
		t.Group.Description = t.Focused.Description
		t.Help.ShortKey = lipgloss.NewStyle().Foreground(muted)
		t.Help.ShortDesc = lipgloss.NewStyle().Foreground(muted)
		t.Help.ShortSeparator = lipgloss.NewStyle().Foreground(muted)
		if paintsCanvas(caps) && caps.Palette.Canvas != "" {
			onCanvasTheme(t, lipgloss.Color(HexCanvas), lipgloss.Color(HexText), lipgloss.Color(hexPromptMutedOnCanvas))
		}
		return t
	})
}

// onCanvasTheme puts every prompt style on the canvas. Chips keep their own
// background; everything else takes the canvas, the card ink or the muted
// grey that passes on it, and the rail is drawn on the canvas too.
func onCanvasTheme(t *huh.Styles, canvas, ink, muted color.Color) {
	plain := func(s lipgloss.Style, fg color.Color) lipgloss.Style { return s.Foreground(fg).Background(canvas) }
	t.Focused.Base = t.Focused.Base.Foreground(ink).Background(canvas).BorderBackground(canvas)
	t.Focused.Card = t.Focused.Base
	t.Focused.Title = plain(t.Focused.Title, ink)
	t.Focused.Description = plain(t.Focused.Description, muted)
	t.Focused.Option = plain(t.Focused.Option, ink)
	t.Focused.NoteTitle = plain(t.Focused.NoteTitle, muted)
	t.Blurred = t.Focused
	t.Blurred.Base = t.Focused.Base.BorderStyle(lipgloss.HiddenBorder()).BorderBackground(canvas)
	// The hint is a blurred note under the focused field. It keeps the rail,
	// and the fields sit on consecutive rows: the note's own blank first row
	// is the only gap, painted like every other row (huh's default separator
	// is an unpainted blank row that would cut the canvas in two).
	t.Blurred.Card = t.Focused.Base
	t.FieldSeparator = lipgloss.NewStyle().SetString("\n")
	t.Group.Title = t.Focused.Title
	t.Group.Description = t.Focused.Description
	t.Help.ShortKey = plain(t.Help.ShortKey, muted)
	t.Help.ShortDesc = plain(t.Help.ShortDesc, muted)
	t.Help.ShortSeparator = plain(t.Help.ShortSeparator, muted)
}
