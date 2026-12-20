package launchpad

import (
	"context"
	"os"
	"time"

	tea "charm.land/bubbletea/v2"
	"github.com/charmbracelet/colorprofile"

	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/terminalui"
)

type stage int

const (
	// stageHub is the compass: engines around a centre, nothing chosen yet.
	stageHub stage = iota
	// stageGrid is one engine's model (↑↓) by effort (←→) grid.
	stageGrid
	// stageModels is the single-engine model cross: the engine's models in
	// the compass slots, the arrows select one (models.go).
	stageModels
)

const (
	frameInterval = time.Second / 30
	idleInterval  = time.Second / 12
	pathFrames    = 8
	branchFrames  = 4
	// The nebula's camera pan between compass and engine page, the meter's
	// charge after an effort change and the glow band's slide after a model
	// change are counted in 30 fps frames, so tests can step them.
	panFrames    = 12
	chargeFrames = 6
	bandFrames   = 4
	// standbyAfter is the quiet time before the sky livens up.
	standbyAfter = 30 * time.Second
)

// Compass slots, filled in screen order by the engines present.
var slotKeys = [][]string{{"left", "h"}, {"right", "l"}, {"down", "j"}, {"up", "k"}}

type cursor struct {
	model, effort, offset int
}

type frameMsg struct{ gen int }

// picker is the Bubble Tea model. Update is pure so tests can drive it with
// key messages and inspect the outcome without a terminal.
type picker struct {
	engines []Engine
	cursors []cursor
	stage   stage
	focus   int

	animate    bool
	gen        int
	frame      int // path and row reveal after entering the grid
	branch     int // effort strip reveal after a model change
	transition int // six frames, independent of catalog length
	glow       int

	// profile is the colour depth Bubble Tea renders with; the nebula needs
	// truecolor (see useProfile).
	profile colorprofile.Profile
	// The terminal probe (probe.go): whether it asked at all, its stage,
	// the DA1 answers still due, and whether an answer proved truecolor.
	probeAsked      bool
	probe           probeStage
	probeFences     int
	trueColorProven bool
	// pan is how many frames of panFrames the camera has travelled toward
	// the engine page (panIn) or back to the compass or the model cross, for
	// compass slot panSlot. charge and band count frames since the effort or
	// the model changed; bandFrom is the model row the glow band leaves.
	pan, panSlot  int
	panIn         bool
	charge, band  int
	bandFrom      int
	clock         func() time.Time
	born, lastKey time.Time

	width, height int
	caps          terminalui.Caps
	notice        string
	context       context.Context
	defaults      DefaultsAPI
	fleet         map[string]*fleetState
	saving        bool
	// legend is set while rendering when a narrow card shows a bare ★; the
	// navigation row then says what the star means.
	legend bool

	// slots holds the model cross's model per compass slot (-1 empty);
	// crossReady is set once the cross applies to this host. picked keeps
	// the effort each model was last shown with.
	slots      [4]int
	crossReady bool
	picked     map[int]int

	// The model clouds (clouds.go). open is the slot of the cloud that stands
	// open, -1 in the centre; homeRow is the start model, which the centre
	// launches; grow counts each cloud's frames of openness, 0 to growFrames.
	// tabOpen and tabModel remember where tab left the cross, so esc comes
	// back to the same place. titles are the models' names (modelart.go).
	open, homeRow     int
	grow              [4]int
	tabOpen, tabModel int
	titles            []modelTitle

	result    *Selection
	cancelled bool
}

func newPicker(engines []Engine, last *Selection, caps terminalui.Caps) *picker {
	p := &picker{engines: append([]Engine(nil), engines...), cursors: make([]cursor, len(engines)), caps: caps, animate: caps.IsTTY && !caps.Dumb && caps.UTF8 && !caps.NoColor && os.Getenv("CXX_REDUCED_MOTION") != "1"}
	p.context, p.fleet, p.picked = context.Background(), make(map[string]*fleetState), map[int]int{}
	for i, e := range engines {
		if len(e.Models) == 0 && e.Disabled == "" {
			p.engines[i].Disabled = noModelsReason
		}
		p.cursors[i] = cursorFor(e)
		if last != nil && last.Engine == e.Name {
			p.focus = i
		}
	}
	p.slots = [4]int{-1, -1, -1, -1}
	p.open, p.tabOpen = -1, -1
	p.homeRow = p.cursors[p.focus].model
	if len(engines) == 1 {
		p.titles = modelTitles(engines[0].Models)
		if !p.openCross() {
			p.stage = stageGrid
		}
	}
	p.frame, p.branch = p.doneFrames(), branchFrames
	p.transition = 6
	p.pan, p.panSlot, p.panIn = panFrames, p.focus, p.stage == stageGrid
	p.charge, p.band, p.bandFrom = chargeFrames, bandFrames, p.cursors[p.focus].model
	p.clock = time.Now
	p.born = p.clock()
	p.lastKey = p.born
	if len(p.current().Models) > 0 {
		p.notice = p.current().Models[p.cursors[p.focus].model].Unavailable
	}
	return p
}

func cursorFor(e Engine) cursor {
	var c cursor
	if len(e.Models) == 0 {
		return c
	}
	for i, m := range e.Models {
		if m.ID == e.Model {
			c.model = i
			break
		}
	}
	m := e.Models[c.model]
	for i, effort := range m.Efforts {
		if effort == e.Effort {
			c.effort = i
		}
	}
	return c
}

func (p *picker) doneFrames() int { return pathFrames + len(p.current().Models) }

// useProfile records the colour depth Bubble Tea renders with. A truecolor
// output gets the exact design tokens even when the environment check behind
// the palette promised less (tmux hides COLORTERM; Bubble Tea also asks
// terminfo and tmux itself).
func (p *picker) useProfile(profile colorprofile.Profile) {
	p.profile = profile
	if profile == colorprofile.TrueColor && p.caps.Palette.Reset != "" {
		p.caps.Palette = terminalui.RichPalette(profile)
	}
}

// startPan turns the camera toward the engine page (in) or back to the
// compass or the model cross. Reversing mid-flight continues from where the
// camera is.
func (p *picker) startPan(slot int, in bool) {
	switch {
	case !p.animate:
		p.pan = panFrames
	case p.pan < panFrames && p.panIn != in && p.panSlot == slot:
		p.pan = panFrames - p.pan
	default:
		p.pan = 0
	}
	p.panSlot, p.panIn = slot, in
}

// moving reports whether a frame-counted effect still runs at 30 fps.
func (p *picker) moving() bool {
	return p.transition < 6 || p.pan < panFrames || p.charge < chargeFrames || p.band < bandFrames || p.growing()
}

// idles reports whether the picker keeps ticking once everything settled:
// only the nebula breathes. The card renderer, a truecolor terminal too small
// for the nebula included, never redraws while idle. Before the first size
// report the size is unknown, so a capable terminal starts its clock.
func (p *picker) idles() bool {
	return p.animate && p.nebulaCapable() && (p.width == 0 || p.nebula())
}

// wake restarts the idle clock when a message made the nebula possible;
// a new generation, so a reveal still running does not tick twice.
func (p *picker) wake(idled bool) tea.Cmd {
	if idled || !p.idles() {
		return nil
	}
	p.gen++
	return p.tick()
}

func (p *picker) current() Engine { return p.engines[p.focus] }

func (p *picker) Init() tea.Cmd {
	switch p.stage {
	case stageGrid:
		return tea.Batch(p.probeStart(), p.restart(true), p.loadFleet())
	case stageModels:
		return tea.Batch(p.probeStart(), p.idleTick(), p.loadFleet()) // no reveal: the cross opens in place, as the compass does
	}
	return tea.Batch(p.probeStart(), p.idleTick(), p.prefetchFleet())
}

// idleTick starts the nebula's ambient clock; nil when nothing idles.
func (p *picker) idleTick() tea.Cmd {
	if !p.idles() {
		return nil
	}
	return p.tick()
}

// restart replays the reveal animation; path=false replays only the branch.
func (p *picker) restart(path bool) tea.Cmd {
	if !p.animate {
		p.frame, p.branch = p.doneFrames(), branchFrames
		p.pan, p.charge, p.band = panFrames, chargeFrames, bandFrames
		return nil
	}
	if path {
		p.frame = 0
	}
	p.branch = 0
	p.transition = 0
	p.gen++
	return p.tick()
}

func (p *picker) tick() tea.Cmd {
	gen := p.gen
	interval := idleInterval
	if p.moving() {
		interval = frameInterval
	}
	return tea.Tick(interval, func(time.Time) tea.Msg { return frameMsg{gen: gen} })
}

func (p *picker) Update(msg tea.Msg) (tea.Model, tea.Cmd) {
	if cmd, handled := p.probeUpdate(msg); handled {
		return p, cmd
	}
	switch msg := msg.(type) {
	case fleetMsg:
		p.acceptFleet(msg)
		return p, nil
	case tea.WindowSizeMsg:
		idled := p.idles() && p.width > 0
		p.width, p.height = msg.Width, msg.Height
		p.keepSelectionOnCross()
		return p, p.wake(idled)
	case tea.ColorProfileMsg:
		if cmd, reverted := p.profileUpdate(msg.Profile); reverted {
			return p, cmd
		}
		idled := p.idles()
		p.useProfile(msg.Profile)
		p.keepSelectionOnCross()
		return p, p.wake(idled)
	case frameMsg:
		if msg.gen != p.gen || !p.animate || p.result != nil || p.cancelled {
			return p, nil
		}
		p.glow = (p.glow + 1) % 720
		if p.transition < 6 {
			p.transition++
			p.frame = min(p.doneFrames(), p.transition*p.doneFrames()/6)
			p.branch = min(branchFrames, p.transition*branchFrames/6)
		}
		p.pan = min(panFrames, p.pan+1)
		p.charge = min(chargeFrames, p.charge+1)
		p.band = min(bandFrames, p.band+1)
		p.stepGrow()
		if !p.moving() && !p.idles() {
			return p, nil // settled cards: no idle redraws
		}
		return p, p.tick()
	case tea.KeyPressMsg:
		// Any key ends standby, and the same key still does its job.
		p.lastKey = p.clock()
		return p.key(msg.String())
	}
	return p, nil
}

func (p *picker) key(k string) (tea.Model, tea.Cmd) {
	if p.saving {
		if k == "q" || k == "ctrl+c" {
			return p.cancel()
		}
		return p, nil
	}
	p.notice = ""
	if len(p.current().Models) > 0 {
		p.notice = p.current().Models[p.cursors[p.focus].model].Unavailable
	}
	switch k {
	case "d":
		return p, p.saveFleet()
	case "ctrl+c", "q":
		return p.cancel()
	case "enter":
		return p.choose(ModeNew)
	case "c":
		return p.choose(ModeContinue)
	case "r":
		return p.choose(ModePick)
	}
	if p.stage == stageHub {
		if k == "esc" {
			return p.cancel()
		}
		for slot, keys := range slotKeys {
			if slot < len(p.engines) && (k == keys[0] || k == keys[1]) {
				return p.enter(slot)
			}
		}
		return p, nil
	}
	if p.stage == stageModels {
		switch k {
		case "esc":
			return p.cancel()
		case "tab":
			// The full grid: effort and the models beyond the cross.
			p.tabOpen, p.tabModel = p.open, p.cursors[p.focus].model
			p.stage = stageGrid
			p.startPan(p.selectedSlot(), true)
			return p, p.restart(true)
		case "+", "=": // "=" is the unshifted + of US layouts
			p.stepEffort(1)
			return p, nil
		case "-":
			p.stepEffort(-1)
			return p, nil
		}
		for slot, keys := range slotKeys {
			if k == keys[0] || k == keys[1] {
				switch {
				case p.nebula():
					p.cloudArrow(slot) // the clouds: open, close, jump
				case p.slots[slot] >= 0:
					// The cards keep the old selection; open follows it, so a
					// resize into the nebula finds the cloud of the selection.
					p.selectSlot(slot)
					p.setOpen(slot)
				}
				return p, nil
			}
		}
		return p, nil
	}
	c := &p.cursors[p.focus]
	models := p.current().Models
	switch k {
	case "esc", "backspace":
		if len(p.engines) == 1 {
			if p.crossReady {
				// Back to the cross, around the model chosen here; a model
				// the cross cannot hold leaves the launchpad as before.
				p.picked[c.model] = c.effort
				if p.openCross() {
					p.returnToCross()
					p.startPan(p.selectedSlot(), false)
					return p, p.restart(false)
				}
			}
			return p.cancel()
		}
		p.stage = stageHub
		p.startPan(p.focus, false)
		return p, p.restart(false)
	case "up", "k":
		return p, p.moveModel(c, models, -1)
	case "down", "j":
		return p, p.moveModel(c, models, 1)
	case "left", "h":
		if c.effort > 0 {
			c.effort--
			p.charge = 0
			return p, p.restart(false)
		}
	case "right", "l":
		if len(models) > 0 && c.effort < len(models[c.model].Efforts)-1 {
			c.effort++
			p.charge = 0
			return p, p.restart(false)
		}
	}
	return p, nil
}

func (p *picker) enter(slot int) (tea.Model, tea.Cmd) {
	p.focus = slot
	if reason := p.engines[slot].Disabled; reason != "" {
		p.notice = p.engines[slot].Label() + ": " + reason
		return p, nil
	}
	p.stage = stageGrid
	p.startPan(slot, true)
	// A compass prefetch that found an older server said nothing; the grid
	// says it once, as its own GET would have.
	if state := p.fleet[p.current().Name]; state != nil && state.unavailable && p.notice == "" {
		p.notice = unavailableNotice
	}
	return p, tea.Batch(p.restart(true), p.loadFleet())
}

// moveModel keeps the effort by name when the new model accepts it, and
// otherwise snaps to that model's default.
func (p *picker) moveModel(c *cursor, models []Model, delta int) tea.Cmd {
	next := c.model + delta
	if next < 0 || next >= len(models) {
		return nil
	}
	want := ""
	if efforts := models[c.model].Efforts; c.effort < len(efforts) {
		want = efforts[c.effort]
	}
	p.bandFrom, p.band, p.charge = c.model, 0, 0
	c.model = next
	p.notice = models[next].Unavailable
	c.effort = 0
	snapped := snapEffort(models[next], want)
	for i, effort := range models[next].Efforts {
		if effort == snapped {
			c.effort = i
		}
	}
	return p.restart(false)
}

func (p *picker) choose(mode Mode) (tea.Model, tea.Cmd) {
	e := p.current()
	if e.Disabled != "" || len(e.Models) == 0 {
		reason := e.Disabled
		if reason == "" {
			reason = noModelsReason
		}
		p.notice = e.Label() + ": " + reason
		return p, nil
	}
	if mode == ModePick && !e.CanPick() {
		p.notice = e.Label() + " has no session picker; c continues the latest session"
		return p, nil
	}
	c := p.cursors[p.focus]
	m := e.Models[c.model]
	if m.Unavailable != "" {
		p.notice = m.Unavailable
		return p, nil
	}
	s := Selection{Engine: e.Name, Model: m.ID, Mode: mode}
	if c.effort < len(m.Efforts) {
		s.Effort = m.Efforts[c.effort]
	}
	p.result = &s
	return p, tea.Quit
}

func (p *picker) cancel() (tea.Model, tea.Cmd) {
	p.cancelled = true
	return p, tea.Quit
}
