package launchpad

import (
	"fmt"
	"slices"
	"strings"
	"testing"
	"unicode"

	tea "charm.land/bubbletea/v2"
	"github.com/charmbracelet/colorprofile"
	"github.com/charmbracelet/x/ansi"

	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/terminalui"
)

// previewShapes mirrors the sample catalogs of cmd/terminal-preview: Claude
// with a dated Haiku without an effort setting, Codex with six efforts and
// Grok with a long id and two models of one tier.
func previewShapes() map[string]Engine {
	efforts := []string{"low", "medium", "high", "xhigh"}
	more := func(extra ...string) []string { return append(slices.Clone(efforts), extra...) }
	return map[string]Engine{
		"codex": {Name: "codex", Model: "gpt-6-astra", Effort: "medium", Models: []Model{
			{ID: "gpt-6-astra", Tier: 5, Efforts: more("max", "ultra"), DefaultEffort: "medium"},
			{ID: "gpt-6.1-sol", Tier: 3, Efforts: more("max", "ultra"), DefaultEffort: "low"},
			{ID: "gpt-6.1-terra", Tier: 2, Efforts: more("max", "ultra"), DefaultEffort: "low"},
			{ID: "gpt-6-luna", Tier: 1, Efforts: more("max"), DefaultEffort: "medium"},
		}},
		"claude": {Name: "claude", Model: "claude-opus-5-5", Effort: "medium", Models: []Model{
			{ID: "claude-fable-5-2", Tier: 5, Efforts: more("max"), DefaultEffort: "medium"},
			{ID: "claude-opus-5-5", Tier: 4, Efforts: more("max"), DefaultEffort: "medium"},
			{ID: "claude-sonnet-5-5", Tier: 3, Efforts: more("max"), DefaultEffort: "medium"},
			{ID: "claude-haiku-5-5", Tier: 1, Efforts: more("max"), DefaultEffort: "medium"},
			{ID: "claude-haiku-4-5-20251001", Tier: 1},
		}},
		"grok": {Name: "grok", Model: "grok-4.7", Effort: "high", Models: []Model{
			{ID: "grok-4.7", Tier: 2, Efforts: efforts, DefaultEffort: "high"},
			{ID: "grok-4.7-build-fast", Tier: 2, Efforts: efforts, DefaultEffort: "high"},
		}},
	}
}

// cloudShapes is every catalog shape the clouds are checked on.
func cloudShapes() map[string]Engine {
	out := map[string]Engine{}
	for name, e := range previewShapes() {
		out["preview "+name] = e
	}
	for name, e := range crossShapes() {
		out["cross "+name] = e
	}
	out["mythos claude"] = mythosFleet() // the storm on ↑ (mythos_test.go)
	return out
}

var cloudSizes = [][2]int{{76, 23}, {80, 24}, {100, 30}, {132, 36}}

// setDefault gives the engine a confirmed fleet default.
func setDefault(p *picker, model, effort string) {
	p.defaults = &defaultsFake{}
	name := p.current().Name
	p.fleet[name] = &fleetState{generation: 1, value: &FleetDefault{Engine: name, Model: model, Effort: effort}}
}

// textLayer is the words of the frame, one string per screen row, without the
// sky: the cells the scene wrote, the rest blank. Double gaps stay gaps.
func textLayer(p *picker) []string {
	cv := p.composeNebula().cv
	lines := make([]string, cv.h)
	for y := 0; y < cv.h; y++ {
		var b strings.Builder
		for x := 0; x < cv.w; x++ {
			c := cv.buf.CellAt(x, y)
			if c == nil || !cv.text[y*cv.w+x] || c.Content == "" {
				b.WriteByte(' ')
				continue
			}
			b.WriteString(c.Content)
		}
		lines[y] = strings.TrimRight(b.String(), " ")
	}
	return lines
}

// stageText is the text layer of the stage's body rows, the footer and the
// title left out.
func stageText(p *picker) []string {
	st := p.stageGeometry()
	return textLayer(p)[st.y0:st.foot]
}

// settle runs the frames until nothing moves.
func settle(p *picker) {
	for i := 0; i < 64 && p.moving(); i++ {
		p.Update(frameMsg{gen: p.gen})
	}
}

// cloudPicker is a nebula picker on one engine, settled in the centre.
func cloudPicker(t *testing.T, e Engine, size [2]int) *picker {
	t.Helper()
	p, _ := nebulaPicker(t, []Engine{e}, size[0], size[1])
	if p.stage != stageModels || !p.cloudSkin() || p.open != -1 {
		t.Fatalf("stage %v skin %v open %d: one engine must start in the centre of its clouds", p.stage, p.cloudSkin(), p.open)
	}
	return p
}

func (p *picker) cursorID() string {
	return p.current().Models[p.cursors[p.focus].model].ID
}

func (p *picker) cursorEffort() string {
	c := p.cursors[p.focus]
	if m := p.current().Models[c.model]; c.effort < len(m.Efforts) {
		return m.Efforts[c.effort]
	}
	return ""
}

// Nothing is selected at the start: you stand in the centre, which names what
// enter starts, and enter starts exactly that.
func TestCloudsStartInTheCentre(t *testing.T) {
	t.Setenv("CXX_REDUCED_MOTION", "")
	p := cloudPicker(t, previewShapes()["claude"], [2]int{76, 23})
	if p.cursorID() != "claude-opus-5-5" || p.cursorEffort() != "medium" || p.homeRow != p.cursors[0].model {
		t.Fatalf("start %s %s home %d", p.cursorID(), p.cursorEffort(), p.homeRow)
	}
	if p.growing() || p.grow != [4]int{} {
		t.Fatalf("a cloud is open at the start: %v", p.grow)
	}
	text := strings.Join(stageText(p), "\n")
	for _, want := range []string{"●", "claude-opus-5-5", "medium · ↵ start", "F A B L E  5.2", "S O N N E T  5.5", "O P U S  5.5", "H A I K U  5.5"} {
		if !strings.Contains(text, want) {
			t.Fatalf("the centre lacks %q:\n%s", want, text)
		}
	}
	for _, gone := range []string{"Tier ", "Effort", "["} {
		if strings.Contains(text, gone) {
			t.Fatalf("a closed cloud shows %q:\n%s", gone, text)
		}
	}
	press(t, p, "enter")
	if p.result == nil || p.result.Model != "claude-opus-5-5" || p.result.Effort != "medium" {
		t.Fatalf("enter in the centre started %+v", p.result)
	}
}

// No filament, no node: the centre has no cross behind it.
func TestCloudsHaveNoCross(t *testing.T) {
	t.Setenv("CXX_REDUCED_MOTION", "")
	for name, e := range cloudShapes() {
		p := cloudPicker(t, e, [2]int{100, 30})
		for _, key := range []string{"", "up", "down", "left", "right"} {
			if key != "" {
				press(t, p, key)
				settle(p)
			}
			text := strings.Join(stageText(p), "\n")
			for _, thread := range []string{"─", "│", "━", "┃"} {
				if strings.Contains(text, thread) {
					t.Fatalf("%s after %q: a filament %q is drawn:\n%s", name, key, thread, text)
				}
			}
			if n := strings.Count(text, "●"); n > 1 || (n == 1) != (p.open < 0) {
				t.Fatalf("%s after %q (open %d): %d centre marks:\n%s", name, key, p.open, n, text)
			}
		}
	}
}

// The compass keys are the way in and the way out: an arrow opens the cloud
// on its side, the opposite arrow closes it, a key to the side jumps over.
func TestCloudsNavigation(t *testing.T) {
	t.Setenv("CXX_REDUCED_MOTION", "")
	// claude: ↑ fable, → opus (the start), ← sonnet, ↓ haiku.
	ids := map[string]string{"up": "claude-fable-5-2", "right": "claude-opus-5-5", "left": "claude-sonnet-5-5", "down": "claude-haiku-5-5"}
	slot := map[string]int{"left": 0, "right": 1, "down": 2, "up": 3}
	for _, tc := range []struct {
		name     string
		keys     []string
		wantOpen string // "" the centre
	}{
		{"arrow opens", []string{"up"}, "up"},
		{"arrow opens →", []string{"right"}, "right"},
		{"opposite closes", []string{"up", "down"}, ""},
		{"opposite closes →", []string{"right", "left"}, ""},
		{"the same arrow stays", []string{"left", "left"}, "left"},
		{"jump over", []string{"up", "left"}, "left"},
		{"jump across", []string{"left", "down"}, "down"},
		{"jump then close", []string{"up", "right", "left"}, ""},
		{"vim keys", []string{"k"}, "up"},
		{"vim keys close", []string{"k", "j"}, ""},
		{"vim keys sides", []string{"h", "l"}, ""},
		{"round trip", []string{"down", "up", "right", "left", "left"}, "left"},
	} {
		p := cloudPicker(t, previewShapes()["claude"], [2]int{76, 23})
		press(t, p, tc.keys...)
		if tc.wantOpen == "" {
			if p.open != -1 || p.cursorID() != "claude-opus-5-5" {
				t.Errorf("%s: open %d on %s, want the centre on the start", tc.name, p.open, p.cursorID())
			}
			continue
		}
		if p.open != slot[tc.wantOpen] || p.cursorID() != ids[tc.wantOpen] {
			t.Errorf("%s: open %d on %s, want %s on %s", tc.name, p.open, p.cursorID(), tc.wantOpen, ids[tc.wantOpen])
		}
	}
}

// Slots the catalog does not fill do nothing, and a cloud with nothing on its
// opposite side still closes.
func TestCloudsEmptySlots(t *testing.T) {
	t.Setenv("CXX_REDUCED_MOTION", "")
	for _, tc := range []struct {
		shape      string
		empty      []string
		filled     string
		wantOpened int
	}{
		{"preview grok", []string{"left", "down"}, "right", 1},
		{"cross three", []string{"down"}, "left", 0},
		{"cross two", []string{"left", "down"}, "up", 3},
	} {
		p := cloudPicker(t, cloudShapes()[tc.shape], [2]int{100, 30})
		start := p.cursorID()
		for _, key := range tc.empty {
			press(t, p, key)
			if p.open != -1 || p.cursorID() != start || p.growing() {
				t.Fatalf("%s: %s opened %d on %s", tc.shape, key, p.open, p.cursorID())
			}
		}
		press(t, p, tc.filled)
		if p.open != tc.wantOpened {
			t.Fatalf("%s: %s opened %d, want %d", tc.shape, tc.filled, p.open, tc.wantOpened)
		}
		// Whatever stands opposite, the way back is always there.
		press(t, p, [4]string{"right", "left", "up", "down"}[tc.wantOpened])
		if p.open != -1 || p.cursorID() != start {
			t.Fatalf("%s: the opposite arrow left %d on %s", tc.shape, p.open, p.cursorID())
		}
	}
}

// Going back restores the start pair as it stood, and a cloud keeps the
// effort it was left with.
func TestCloudsBackRestoresTheStart(t *testing.T) {
	t.Setenv("CXX_REDUCED_MOTION", "")
	p := cloudPicker(t, previewShapes()["claude"], [2]int{100, 30})
	press(t, p, "+") // the centre's effort: medium → high
	if p.open != -1 || p.cursorID() != "claude-opus-5-5" || p.cursorEffort() != "high" {
		t.Fatalf("+ in the centre: open %d on %s %s", p.open, p.cursorID(), p.cursorEffort())
	}
	press(t, p, "left") // sonnet opens at its own default
	if p.cursorID() != "claude-sonnet-5-5" || p.cursorEffort() != "medium" {
		t.Fatalf("← opened %s %s", p.cursorID(), p.cursorEffort())
	}
	press(t, p, "+", "+", "right") // sonnet: medium → xhigh; back to the centre
	if p.open != -1 || p.cursorID() != "claude-opus-5-5" || p.cursorEffort() != "high" {
		t.Fatalf("back: open %d on %s %s, want the start with high", p.open, p.cursorID(), p.cursorEffort())
	}
	press(t, p, "left")
	if p.cursorEffort() != "xhigh" {
		t.Fatalf("sonnet reopened with %s, want the xhigh it was left with", p.cursorEffort())
	}
	press(t, p, "right", "enter")
	if p.result == nil || p.result.Model != "claude-opus-5-5" || p.result.Effort != "high" {
		t.Fatalf("enter after going back started %+v", p.result)
	}
}

// d, +, - and enter act on what the cursor shows: the start in the centre, the
// model in an open cloud.
func TestCloudsKeysActOnTheCursor(t *testing.T) {
	t.Setenv("CXX_REDUCED_MOTION", "")
	p := cloudPicker(t, previewShapes()["claude"], [2]int{100, 30})
	fake := &defaultsFake{}
	p.defaults = fake
	for _, key := range []string{"-", "-", "-"} {
		press(t, p, key)
	}
	if p.cursorEffort() != "low" {
		t.Fatalf("- in the centre: %s", p.cursorEffort())
	}
	cmd := p.saveFleet()
	if cmd == nil {
		t.Fatal("d in the centre saves nothing")
	}
	p.Update(cmd())
	if fake.saved.Model != "claude-opus-5-5" || fake.saved.Effort != "low" {
		t.Fatalf("d in the centre saved %+v, want the start pair", fake.saved)
	}
	press(t, p, "up")
	cmd = p.saveFleet()
	if cmd == nil {
		t.Fatal("d in an open cloud saves nothing")
	}
	p.Update(cmd())
	if fake.saved.Model != "claude-fable-5-2" || fake.saved.Effort != "medium" {
		t.Fatalf("d in the open cloud saved %+v, want its model", fake.saved)
	}
	press(t, p, "c")
	if p.result == nil || p.result.Model != "claude-fable-5-2" || p.result.Mode != ModeContinue {
		t.Fatalf("c in an open cloud started %+v", p.result)
	}
}

// esc, q and ctrl+c leave the launchpad from every state of the clouds.
func TestCloudsQuitKeys(t *testing.T) {
	t.Setenv("CXX_REDUCED_MOTION", "")
	for _, key := range []string{"esc", "q", "ctrl+c"} {
		for _, open := range []string{"", "up", "left"} {
			p := cloudPicker(t, previewShapes()["claude"], [2]int{76, 23})
			if open != "" {
				press(t, p, open)
			}
			press(t, p, key)
			if !p.cancelled || p.result != nil {
				t.Errorf("%s with %q open: cancelled %v result %v", key, open, p.cancelled, p.result)
			}
		}
	}
}

// tab opens the full grid on the cursor's model and esc returns to the state
// it left; a model chosen in the grid has its cloud open on the way back.
func TestCloudsTabAndEscRoundTrip(t *testing.T) {
	t.Setenv("CXX_REDUCED_MOTION", "")
	p := cloudPicker(t, claudeFleet(), [2]int{100, 30})
	home := p.cursorID()
	pressTab(p)
	if p.stage != stageGrid || p.cursorID() != home {
		t.Fatalf("tab from the centre: stage %v on %s", p.stage, p.cursorID())
	}
	press(t, p, "esc")
	if p.stage != stageModels || p.open != -1 || p.cursorID() != home {
		t.Fatalf("esc to the centre: stage %v open %d on %s", p.stage, p.open, p.cursorID())
	}
	press(t, p, "left")
	pressTab(p)
	press(t, p, "esc")
	if p.open != 0 || p.cursorID() != "claude-sonnet-5-5" {
		t.Fatalf("esc to the open ←: open %d on %s", p.open, p.cursorID())
	}
	// A model from the grid: its cloud opens.
	pressTab(p)
	press(t, p, "up", "up", "up", "esc") // sonnet-5-5 → … → opus-5-5's neighbours
	if p.stage != stageModels || p.open < 0 || p.slots[p.open] != p.cursors[0].model {
		t.Fatalf("esc after browsing: stage %v open %d slots %v on %s", p.stage, p.open, p.slots, p.cursorID())
	}
	chosen := p.cursorID()
	frames(p)
	press(t, p, "enter")
	if p.result == nil || p.result.Model != chosen {
		t.Fatalf("enter started %+v, want %s", p.result, chosen)
	}
}

// A model picked in the grid can displace the start model from the clouds.
// The centre still names it, the opposite arrow brings it back, enter starts
// it, and tab from the centre pans up, where the grid's models lead.
func TestCloudsStartModelDisplacedByTheGrid(t *testing.T) {
	t.Setenv("CXX_REDUCED_MOTION", "")
	p := cloudPicker(t, claudeFleet(), [2]int{100, 30})
	home := p.homeRow
	if p.current().Models[home].ID != "claude-opus-5-5" || p.cloudSlotOf(home) != 1 {
		t.Fatalf("start %s in slot %d", p.current().Models[home].ID, p.cloudSlotOf(home))
	}
	pressTab(p)
	press(t, p, "down", "esc") // claude-opus-5: the same tier takes opus-5-5's cloud
	if p.cursorID() != "claude-opus-5" || p.cloudSlotOf(home) >= 0 || p.open != 1 {
		t.Fatalf("after the grid: on %s, start in slot %d, open %d", p.cursorID(), p.cloudSlotOf(home), p.open)
	}
	press(t, p, "left") // the opposite of →: back to the centre
	if p.open != -1 || p.current().Models[p.cursors[0].model].ID != "claude-opus-5-5" {
		t.Fatalf("back: open %d on %s", p.open, p.cursorID())
	}
	settle(p)
	text := strings.Join(stageText(p), "\n")
	if !strings.Contains(text, "claude-opus-5-5") || !strings.Contains(text, "↵ start") {
		t.Fatalf("the centre does not name the displaced start model:\n%s", text)
	}
	if got := p.selectedSlot(); got != 3 {
		t.Fatalf("selectedSlot of a model without a cloud = %d, want ↑", got)
	}
	pressTab(p)
	if p.panSlot != 3 || !p.panIn {
		t.Fatalf("tab from the centre: pan slot %d in %v, want up", p.panSlot, p.panIn)
	}
	press(t, p, "esc")
	press(t, p, "enter")
	if p.result == nil || p.result.Model != "claude-opus-5-5" {
		t.Fatalf("enter started %+v, want the start model", p.result)
	}
}

// The cards keep the old selection: the start model is selected and an arrow
// selects another. They never tick, and a resize into the nebula finds the
// cloud of what the cards selected.
func TestCloudsCardsKeepTheOldSelectionAndNeverTick(t *testing.T) {
	t.Setenv("CXX_REDUCED_MOTION", "")
	caps := terminalui.Caps{IsTTY: true, UTF8: true, Palette: terminalui.RichPalette(colorprofile.ANSI256)}
	p := newPicker([]Engine{previewShapes()["claude"]}, nil, caps)
	p.useProfile(colorprofile.ANSI256)
	p.Update(tea.WindowSizeMsg{Width: 132, Height: 36})
	if p.nebula() || p.stage != stageModels || p.cursorID() != "claude-opus-5-5" {
		t.Fatalf("cards: nebula %v stage %v on %s", p.nebula(), p.stage, p.cursorID())
	}
	frames(p)
	press(t, p, "left")
	if p.cursorID() != "claude-sonnet-5-5" || p.moving() || p.growing() {
		t.Fatalf("← on the cards: on %s moving %v", p.cursorID(), p.moving())
	}
	if _, cmd := p.Update(frameMsg{gen: p.gen}); cmd != nil {
		t.Fatal("cards scheduled a frame after an arrow")
	}
	press(t, p, "left") // an arrow toward an empty side or the selection does nothing
	if p.cursorID() != "claude-sonnet-5-5" {
		t.Fatalf("← again moved to %s", p.cursorID())
	}
	if view := ansi.Strip(p.render()); !strings.Contains(view, "▸ claude-sonnet-5-5") {
		t.Fatalf("the cards lost the selection mark:\n%s", view)
	}
	// Grow into the nebula: truecolor, same terminal.
	p.useProfile(colorprofile.TrueColor)
	p.caps.Palette = terminalui.RichPalette(colorprofile.TrueColor)
	if !p.nebula() || p.open != 0 {
		t.Fatalf("nebula %v open %d, want the cloud of the card's selection", p.nebula(), p.open)
	}
	if p.growing() {
		t.Fatal("the cloud grows after a resize instead of standing open")
	}
}

// A resize between the clouds and the cards keeps what is selected, in the
// centre and with a cloud open.
func TestCloudsResizeKeepsTheState(t *testing.T) {
	t.Setenv("CXX_REDUCED_MOTION", "")
	for _, keys := range [][]string{nil, {"left"}, {"up"}} {
		p, _ := nebulaPicker(t, []Engine{previewShapes()["claude"]}, 132, 36)
		press(t, p, keys...)
		settle(p)
		open, id, effort := p.open, p.cursorID(), p.cursorEffort()
		p.Update(tea.WindowSizeMsg{Width: 70, Height: 20})
		if p.nebula() {
			t.Fatal("70x20 kept the nebula")
		}
		if p.cursorID() != id || p.cursorEffort() != effort || p.open != open {
			t.Fatalf("%v cards: on %s %s open %d, want %s %s open %d", keys, p.cursorID(), p.cursorEffort(), p.open, id, effort, open)
		}
		if view := ansi.Strip(p.render()); !strings.Contains(view, id) {
			t.Fatalf("%v: the cards do not show %s:\n%s", keys, id, view)
		}
		p.Update(tea.WindowSizeMsg{Width: 132, Height: 36})
		if !p.nebula() || p.cursorID() != id || p.open != open || p.growing() {
			t.Fatalf("%v nebula again: nebula %v on %s open %d growing %v", keys, p.nebula(), p.cursorID(), p.open, p.growing())
		}
	}
}

// A cloud grows one eighth a frame and shrinks the same way; a change of
// mind turns around where it stands; the centre's words and an open cloud's
// are never on screen together.
func TestCloudsGrowAndShrinkFrameByFrame(t *testing.T) {
	t.Setenv("CXX_REDUCED_MOTION", "")
	p := cloudPicker(t, previewShapes()["claude"], [2]int{100, 30})
	both := func(stage string) {
		t.Helper()
		text := strings.Join(stageText(p), "\n")
		centre := strings.Contains(text, "↵ start")
		opened := strings.Contains(text, "Effort")
		if centre && opened {
			t.Fatalf("%s: the centre and an open cloud share the screen:\n%s", stage, text)
		}
	}
	press(t, p, "up")
	if p.grow[3] != 0 || !p.moving() {
		t.Fatalf("up: grow %v moving %v", p.grow, p.moving())
	}
	var seen []int
	for i := 0; i < growFrames; i++ {
		p.Update(frameMsg{gen: p.gen})
		seen = append(seen, p.grow[3])
		both(fmt.Sprintf("growing %d", i))
	}
	if !slices.Equal(seen, []int{1, 2, 3, 4, 5, 6, 7, 8}) {
		t.Fatalf("grow steps %v", seen)
	}
	if p.moving() {
		t.Fatal("an open cloud keeps moving")
	}
	press(t, p, "down")
	for i := 0; i < 3; i++ {
		p.Update(frameMsg{gen: p.gen})
		both(fmt.Sprintf("shrinking %d", i))
	}
	if p.grow[3] != 5 {
		t.Fatalf("after three frames of shrinking: %d, want 5", p.grow[3])
	}
	// Mid-flight: up again turns around from 5, no jump.
	press(t, p, "up")
	p.Update(frameMsg{gen: p.gen})
	if p.grow[3] != 6 || p.open != 3 {
		t.Fatalf("turning around: grow %d open %d, want 6 and ↑", p.grow[3], p.open)
	}
	settle(p)
	// A jump over: one shrinks while the other grows; never both past half.
	press(t, p, "left")
	for i := 0; i < growFrames; i++ {
		p.Update(frameMsg{gen: p.gen})
		if p.grow[3] > growFrames/2 && p.grow[0] > growFrames/2 {
			t.Fatalf("two clouds are both more than half open: %v", p.grow)
		}
		both(fmt.Sprintf("jump %d", i))
	}
	if p.grow != [4]int{growFrames, 0, 0, 0} {
		t.Fatalf("after the jump: %v", p.grow)
	}
}

// Without motion nothing animates: a cloud stands open at once and nothing
// schedules a frame.
func TestCloudsReducedMotionIsStill(t *testing.T) {
	t.Setenv("CXX_REDUCED_MOTION", "1")
	p := cloudPicker(t, previewShapes()["claude"], [2]int{100, 30})
	if p.idles() || p.Init() != nil {
		t.Fatal("reduced motion keeps a clock")
	}
	press(t, p, "up")
	if p.grow[3] != growFrames || p.moving() {
		t.Fatalf("up: grow %v moving %v, want it open at once", p.grow, p.moving())
	}
	press(t, p, "down")
	if p.grow != [4]int{} || p.moving() {
		t.Fatalf("down: grow %v moving %v", p.grow, p.moving())
	}
}

// The words never overlap and never leave the stage, in every state of every
// catalog shape the nebula takes, at every size: the centre and each open
// cloud, with and without a fleet default.
func TestCloudsFitEveryState(t *testing.T) {
	t.Setenv("CXX_REDUCED_MOTION", "")
	for shape, e := range cloudShapes() {
		for _, size := range cloudSizes {
			for _, fleet := range []bool{false, true} {
				for _, key := range []string{"", "up", "left", "right", "down"} {
					name := fmt.Sprintf("%s %v fleet=%v %q", shape, size, fleet, key)
					p, _ := nebulaPicker(t, []Engine{e}, size[0], size[1])
					if fleet {
						withFleet(p)
					}
					if key != "" {
						press(t, p, key)
					}
					settle(p)
					if key != "" && p.open < 0 {
						continue // an empty side
					}
					st := p.stageGeometry()
					scene := p.cloudScene(st, 0, 0)
					type box struct{ x0, y0, x1, y1 int }
					var boxes []box
					var labels []string
					for _, tx := range scene.texts {
						if tx.alpha < 0.99 {
							continue
						}
						for i, line := range tx.block.lines {
							w := ansi.StringWidth(line)
							if w == 0 {
								continue
							}
							b := box{tx.block.x, tx.block.y + i, tx.block.x + w, tx.block.y + i + 1}
							if b.x0 < 0 || b.x1 > st.w || b.y0 < 0 || b.y1 > st.body {
								t.Fatalf("%s: %q leaves the stage (%dx%d): %+v", name, ansi.Strip(line), st.w, st.body, b)
							}
							for k, other := range boxes {
								if b.x0 < other.x1+1 && other.x0 < b.x1+1 && b.y0 < other.y1 && other.y0 < b.y1 {
									t.Fatalf("%s: %q and %q overlap or touch:\n%s", name, ansi.Strip(line), labels[k], strings.Join(stageText(p), "\n"))
								}
							}
							boxes = append(boxes, b)
							labels = append(labels, ansi.Strip(line))
						}
					}
					if len(boxes) == 0 {
						t.Fatalf("%s: nothing drawn", name)
					}
					// The footer never moves: the facts take the last body row.
					text := strings.Join(stageText(p), "\n")
					lines := stageText(p)
					if !strings.Contains(lines[len(lines)-1], "week") && !strings.Contains(lines[len(lines)-1], "usage not reported") {
						t.Fatalf("%s: the engine's facts are not on the last body row:\n%s", name, text)
					}
					if key == "" && !strings.Contains(text, "↵ start") {
						t.Fatalf("%s: the centre does not say what enter starts:\n%s", name, text)
					}
					if key != "" && !strings.Contains(text, "Tier ") {
						t.Fatalf("%s: the open cloud shows no tier:\n%s", name, text)
					}
				}
			}
		}
	}
}

// The gate and the name style depend on the terminal and the catalog alone:
// whichever models stand on the cross, the nebula keeps its answer.
func TestCloudsGateIgnoresWhichModelsStandOnTheCross(t *testing.T) {
	t.Setenv("CXX_REDUCED_MOTION", "")
	for shape, e := range cloudShapes() {
		for _, size := range cloudSizes {
			p, _ := nebulaPicker(t, []Engine{e}, size[0], size[1])
			wantFit := p.modelSceneFits()
			wantTier, _ := p.cloudTier(p.stageGeometry().w)
			for anchor, m := range p.current().Models {
				slots, ok := modelCross(p.current().Name, p.current().Models, anchor)
				if !ok || !crossEligible(m) {
					continue
				}
				p.slots = slots
				tier, _ := p.cloudTier(p.stageGeometry().w)
				if p.modelSceneFits() != wantFit || tier != wantTier {
					t.Fatalf("%s %v: anchor %s changed the gate (%v→%v) or the style (%d→%d)", shape, size, m.ID, wantFit, p.modelSceneFits(), wantTier, tier)
				}
			}
		}
	}
}

// Names are set as wide as the room allows: Claude's keep their spaced
// capitals even in the smallest terminal, Grok's long one gives way to plain
// capitals there and takes the spaced style where the width allows it; a
// catalog whose plain ids do not fit leaves the clouds to the cards.
func TestCloudNameStyleFollowsTheRoom(t *testing.T) {
	t.Setenv("CXX_REDUCED_MOTION", "")
	style := func(e Engine, size [2]int) (nameTier, bool) {
		p, _ := nebulaPicker(t, []Engine{e}, size[0], size[1])
		return p.cloudTier(p.stageGeometry().w)
	}
	for _, size := range cloudSizes {
		if tier, ok := style(previewShapes()["claude"], size); !ok || tier != nameSpaced {
			t.Errorf("claude %v: style %d ok %v, want spaced", size, tier, ok)
		}
	}
	if tier, ok := style(previewShapes()["grok"], [2]int{76, 23}); !ok || tier != namePlain {
		t.Errorf("grok 76x23: style %d ok %v, want plain", tier, ok)
	}
	if tier, ok := style(previewShapes()["grok"], [2]int{132, 36}); !ok || tier != nameSpaced {
		t.Errorf("grok 132x36: style %d ok %v, want spaced", tier, ok)
	}
	long := Engine{Name: "claude", Model: "claude-opus-5-5-extended-thinking-preview", Effort: "high", Models: []Model{
		tiered("claude-opus-5-5-extended-thinking-preview", 4), tiered("claude-sonnet-5-5-extended-thinking-preview", 3),
	}}
	caps := terminalui.Caps{IsTTY: true, UTF8: true, Palette: terminalui.RichPalette(colorprofile.TrueColor)}
	p := newPicker([]Engine{long}, nil, caps)
	p.useProfile(colorprofile.TrueColor)
	p.Update(tea.WindowSizeMsg{Width: 76, Height: 23})
	if p.nebula() {
		t.Fatal("ids too long for the clouds still took the nebula")
	}
	if view := ansi.Strip(p.render()); !strings.Contains(view, "claude-opus-5-5-extended-thinking-preview") {
		t.Fatalf("the cards lack the long id:\n%s", view)
	}
}

// bodyOf is what the stage's body rows say, trailing space trimmed.
func bodyOf(p *picker) string {
	return strings.Join(stageText(p), "\n")
}

// The fleet default is said once in every state: in words where it is the
// centre or the open cloud, as a bare ★ on its small cloud with the legend in
// the navigation row otherwise, and on the facts row only when no cloud has
// the model.
func TestCloudsSayTheFleetDefaultOnce(t *testing.T) {
	t.Setenv("CXX_REDUCED_MOTION", "")
	const star = "★"
	type state struct {
		key        string
		wantWords  int // "fleet default" in the body
		wantBare   int // ★ right after a name
		wantLegend bool
	}
	for _, tc := range []struct {
		name   string
		model  string
		effort string
		states []state
	}{
		{"the start pair is the default", "claude-opus-5-5", "medium", []state{
			{"", 1, 0, false},      // the centre says it
			{"right", 1, 0, false}, // the open cloud itself says it
			{"up", 0, 1, true},     // ↑ is open; the start's small cloud carries ★
		}},
		{"another model with a cloud", "claude-fable-5-2", "", []state{
			{"", 0, 1, true}, // Fable's small cloud carries ★
			{"up", 1, 0, false},
			{"left", 0, 1, true},
		}},
		{"a model without a cloud", "claude-haiku-4-5-20251001", "", []state{
			{"", 1, 0, false}, // the facts row names the pair
			{"up", 1, 0, false},
		}},
	} {
		for _, st := range tc.states {
			p := cloudPicker(t, previewShapes()["claude"], [2]int{100, 30})
			setDefault(p, tc.model, tc.effort)
			if st.key != "" {
				press(t, p, st.key)
			}
			settle(p)
			body := bodyOf(p)
			if got := strings.Count(body, "fleet default"); got != st.wantWords {
				t.Errorf("%s %q: %d statements in words, want %d:\n%s", tc.name, st.key, got, st.wantWords, body)
			}
			bare := 0
			for _, line := range stageText(p) {
				for _, name := range []string{"F A B L E  5.2", "S O N N E T  5.5", "O P U S  5.5", "H A I K U  5.5"} {
					if strings.Contains(line, name+" "+star) {
						bare++
					}
				}
			}
			if bare != st.wantBare {
				t.Errorf("%s %q: %d bare stars on names, want %d:\n%s", tc.name, st.key, bare, st.wantBare, body)
			}
			nav := ansi.Strip(p.navLine())
			if legend := strings.Contains(nav, star+" fleet default"); legend != st.wantLegend {
				t.Errorf("%s %q: legend %v in %q, want %v", tc.name, st.key, legend, nav, st.wantLegend)
			}
		}
	}
	// A default that is not known yet is explained on the facts row.
	p := cloudPicker(t, previewShapes()["claude"], [2]int{100, 30})
	p.defaults = &defaultsFake{}
	p.fleet["claude"] = &fleetState{generation: 1, loading: true}
	if body := bodyOf(p); strings.Count(body, "fleet default") != 1 || !strings.Contains(body, "loading") {
		t.Fatalf("an unknown default is not said once on the facts row:\n%s", body)
	}
}

// The effort pair of the default is named where the shown effort differs.
func TestCloudsNameTheDefaultPairWhenTheEffortDiffers(t *testing.T) {
	t.Setenv("CXX_REDUCED_MOTION", "")
	p := cloudPicker(t, previewShapes()["claude"], [2]int{100, 30})
	setDefault(p, "claude-opus-5-5", "max")
	if body := bodyOf(p); !strings.Contains(body, "fleet default · max") {
		t.Fatalf("the centre does not name the default's effort:\n%s", body)
	}
	press(t, p, "right")
	settle(p)
	if body := bodyOf(p); !strings.Contains(body, "fleet default · max") {
		t.Fatalf("the open cloud does not name the default's effort:\n%s", body)
	}
}

// Every word of every state reads at 4.5:1 on the light behind it, on a dark
// and a light terminal theme, the centre and each open cloud included.
func TestCloudsTextReadsOnItsOwnBackground(t *testing.T) {
	t.Setenv("CXX_REDUCED_MOTION", "")
	for shape, e := range cloudShapes() {
		for _, size := range cloudSizes {
			for _, key := range []string{"", "up", "left", "right", "down"} {
				p, _ := nebulaPicker(t, []Engine{e}, size[0], size[1])
				withFleet(p)
				if key != "" {
					press(t, p, key)
				}
				settle(p)
				for _, termFG := range []terminalui.RGB{{}, {R: 255, G: 255, B: 255}} {
					for y, row := range lpReplay(p.render(), termFG, terminalui.RGB{}) {
						for x, cell := range row {
							r := []rune(cell.glyph)
							if len(r) == 0 || !(unicode.IsLetter(r[0]) || unicode.IsDigit(r[0]) || strings.ContainsRune("[]★↵●", r[0])) {
								continue
							}
							if c := lpContrast(cell.fg, cell.bg); c < 4.5 {
								t.Fatalf("%s %v %q: %q at %d,%d is %.2f:1", shape, size, key, cell.glyph, x, y, c)
							}
						}
					}
				}
			}
		}
	}
}

// The clouds' golden: the words of the five states of Claude's sample
// catalog at the smallest size the nebula takes, without the sky.
func TestCloudsGolden(t *testing.T) {
	t.Setenv("CXX_REDUCED_MOTION", "")
	var b strings.Builder
	for _, key := range []string{"", "up", "left", "right", "down"} {
		p, _ := nebulaPicker(t, []Engine{previewShapes()["claude"]}, 76, 23)
		setDefault(p, "claude-fable-5-2", "")
		if key != "" {
			press(t, p, key)
		}
		settle(p)
		title := "centre"
		if key != "" {
			title = "open " + slotWords[p.open]
		}
		fmt.Fprintf(&b, "== %s\n", title)
		for y, line := range stageText(p) {
			fmt.Fprintf(&b, "%2d|%s\n", y, line)
		}
		fmt.Fprintf(&b, "nav|%s\n\n", ansi.Strip(p.navLine()))
	}
	assertEngineFactsGolden(t, "model_clouds.golden", strings.TrimRight(b.String(), "\n")+"\n")
}

// A name stays in its column whatever happens around it: another cloud opens
// or closes, the fleet default's ★ comes and goes.
func TestCloudNamesNeverMove(t *testing.T) {
	t.Setenv("CXX_REDUCED_MOTION", "")
	for shape, e := range cloudShapes() {
		for _, size := range cloudSizes {
			for _, def := range e.Models {
				if !crossEligible(def) {
					continue
				}
				columns := map[string]int{}
				for _, key := range []string{"", "up", "left", "right", "down"} {
					p, _ := nebulaPicker(t, []Engine{e}, size[0], size[1])
					setDefault(p, def.ID, "")
					if key != "" {
						press(t, p, key)
					}
					settle(p)
					if key != "" && p.open < 0 {
						continue
					}
					tier, _ := p.cloudTier(p.stageGeometry().w)
					lines := stageText(p)
					for slot, row := range p.slots {
						if row < 0 || slot == p.open {
							continue
						}
						name := p.titles[row].name(tier)
						col := -1
						for _, line := range lines {
							if i := strings.Index(line, name); i >= 0 {
								col = ansi.StringWidth(line[:i])
							}
						}
						if col < 0 {
							t.Fatalf("%s %v default %s %q: %s is not drawn", shape, size, def.ID, key, name)
						}
						if was, ok := columns[name]; ok && was != col {
							t.Fatalf("%s %v default %s: %s moved from column %d to %d when %q opened", shape, size, def.ID, name, was, col, key)
						}
						columns[name] = col
					}
				}
			}
		}
	}
}

// A terminal that falls back to the cards keeps the selected model on a card,
// even when the grid displaced the start model from the clouds.
func TestCloudsResizeToCardsPutsTheLaunchedModelOnACard(t *testing.T) {
	t.Setenv("CXX_REDUCED_MOTION", "")
	p := cloudPicker(t, claudeFleet(), [2]int{100, 30})
	pressTab(p)
	press(t, p, "down", "esc", "left") // claude-opus-5 displaces the start; back to the centre
	settle(p)
	if p.open != -1 || p.cloudSlotOf(p.homeRow) >= 0 || p.cursorID() != "claude-opus-5-5" {
		t.Fatalf("setup: open %d, start in slot %d, on %s", p.open, p.cloudSlotOf(p.homeRow), p.cursorID())
	}
	p.Update(tea.WindowSizeMsg{Width: 70, Height: 20})
	if p.nebula() || p.cloudSlotOf(p.cursors[0].model) < 0 || p.cursorID() != "claude-opus-5-5" {
		t.Fatalf("cards: nebula %v, selected in slot %d on %s", p.nebula(), p.cloudSlotOf(p.cursors[0].model), p.cursorID())
	}
	if view := ansi.Strip(p.render()); !strings.Contains(view, "claude-opus-5-5") || !strings.Contains(view, "enter") {
		t.Fatalf("the cards do not show what enter launches:\n%s", view)
	}
	press(t, p, "enter")
	if p.result == nil || p.result.Model != "claude-opus-5-5" {
		t.Fatalf("enter started %+v", p.result)
	}
}

// The grid's navigation row never explains a ★ it does not show: the legend
// belongs to the clouds' own stage, not to the pan toward the grid.
func TestCloudsLegendDoesNotFollowTheCameraIntoTheGrid(t *testing.T) {
	t.Setenv("CXX_REDUCED_MOTION", "")
	p := cloudPicker(t, previewShapes()["claude"], [2]int{100, 30})
	setDefault(p, "claude-fable-5-2", "")
	p.render()
	if !p.legend {
		t.Fatal("the clouds do not explain the bare ★")
	}
	pressTab(p)
	p.Update(frameMsg{gen: p.gen})
	if p.stage != stageGrid || p.camera() <= 0 || p.camera() >= 1 {
		t.Fatalf("setup: stage %v camera %.2f", p.stage, p.camera())
	}
	p.render()
	if p.legend {
		t.Fatalf("the grid's navigation row carries the clouds' legend while the camera pans: %q", ansi.Strip(p.navLine()))
	}
}
