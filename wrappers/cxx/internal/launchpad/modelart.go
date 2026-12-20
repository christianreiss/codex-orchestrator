package launchpad

import (
	"strings"

	"github.com/charmbracelet/x/ansi"
)

// Model names in the nebula (docs/terminal-design.md §8). The signed catalog
// carries ids and nothing else, so a name is read from the id alone, with no
// table of families: claude-opus-5-5 becomes OPUS 5.5, gpt-6.1-sol SOL 6.1,
// grok-4.7-build-fast GROK BUILD FAST 4.7. An id that does not read that way
// stays what it is.

// nameTier is how a name is set, widest first. The tier is chosen once for the
// whole scene (cloud_scene.go), so the clouds look alike.
type nameTier int

const (
	// nameSpaced is O P U S  5.5: capitals with their letters apart, the way
	// the title is set.
	nameSpaced nameTier = iota
	// namePlain is OPUS 5.5.
	namePlain
	// nameRaw is the id as the catalog has it.
	nameRaw
)

// modelTitle is a model id read as words and a version.
type modelTitle struct {
	id      string
	words   []string // letters only, upper case: OPUS, BUILD, FAST
	version string   // the id's numbers joined by dots: 5.5, 4.7
	// raw says the cloud shows the id: it does not read as a name, or another
	// model reads the same, and a name that two models share names neither.
	raw bool
}

// idTokens splits an id the way a name is read from it: the path up to the
// last "/" goes, the rest breaks at every "-".
func idTokens(id string) []string {
	if i := strings.LastIndex(id, "/"); i >= 0 {
		id = id[i+1:]
	}
	return strings.Split(id, "-")
}

func isWordToken(s string) bool {
	for _, r := range s {
		if (r < 'a' || r > 'z') && (r < 'A' || r > 'Z') {
			return false
		}
	}
	return s != ""
}

// isNumberToken accepts digits in groups joined by single dots: 5, 6.1.
func isNumberToken(s string) bool {
	digits := 0
	for i, r := range s {
		switch {
		case r >= '0' && r <= '9':
			digits++
		case r == '.' && digits > 0 && i < len(s)-1:
			digits = 0
		default:
			return false
		}
	}
	return digits > 0
}

// isDateToken is a build date such as 20251001.
func isDateToken(s string) bool {
	if len(s) != 8 {
		return false
	}
	for _, r := range s {
		if r < '0' || r > '9' {
			return false
		}
	}
	return true
}

// readTitle reads tokens as a name. ok is false when a token is neither a
// word, a number nor a date, or when no word is left to name the model by.
func readTitle(tokens []string) (modelTitle, bool) {
	var t modelTitle
	var numbers []string
	for _, tok := range tokens {
		switch {
		case isDateToken(tok):
			// A build date tells releases apart in the id; a name leaves it out.
		case isWordToken(tok):
			t.words = append(t.words, strings.ToUpper(tok))
		case isNumberToken(tok):
			numbers = append(numbers, tok)
		default:
			return modelTitle{}, false
		}
	}
	if len(t.words) == 0 {
		return modelTitle{}, false
	}
	t.version = strings.Join(numbers, ".")
	return t, true
}

// modelTitles names the models that may take a cloud (crossEligible), by
// catalog row; the other rows stay empty.
//
// A first word that every such id starts with names the vendor, not the model,
// and goes (claude-, gpt-), unless some model would be left without a word
// (grok-4.7). Models that read the same, or not at all, show their ids.
func modelTitles(models []Model) []modelTitle {
	titles := make([]modelTitle, len(models))
	var rows []int
	tokens := map[int][]string{}
	for i, m := range models {
		if crossEligible(m) {
			rows = append(rows, i)
			tokens[i] = idTokens(m.ID)
		}
	}
	// An id that does not read as a name shows itself whatever the others do,
	// so it neither takes part in nor vetoes the shared first word.
	var readable []int
	for _, i := range rows {
		if _, ok := readTitle(tokens[i]); ok {
			readable = append(readable, i)
		}
	}
	strip := len(readable) > 1 && isWordToken(tokens[readable[0]][0])
	for _, i := range readable {
		if !strip {
			break
		}
		if !strings.EqualFold(tokens[i][0], tokens[readable[0]][0]) {
			strip = false
			break
		}
		if _, ok := readTitle(tokens[i][1:]); !ok {
			strip = false
		}
	}
	byName := map[string][]int{}
	for _, i := range rows {
		read := tokens[i]
		if _, ok := readTitle(read); ok && strip {
			read = read[1:]
		}
		t, ok := readTitle(read)
		t.id, t.raw = models[i].ID, !ok
		titles[i] = t
		if ok {
			byName[t.name(namePlain)] = append(byName[t.name(namePlain)], i)
		}
	}
	for _, same := range byName {
		if len(same) > 1 {
			for _, i := range same {
				titles[i].raw = true
			}
		}
	}
	return titles
}

// name is the title as plain text for tier.
func (t modelTitle) name(tier nameTier) string {
	if t.raw || tier == nameRaw {
		return modelName(t.id)
	}
	return t.set(tier, func(r rune, _, _ int) string { return string(r) }, func(s string) string { return s })
}

// set writes the name for tier: letter styles each letter by its place i among
// n, ver the version. The gaps are plain spaces.
func (t modelTitle) set(tier nameTier, letter func(r rune, i, n int) string, ver func(string) string) string {
	gap, apart := " ", false
	if tier == nameSpaced {
		gap, apart = "  ", true
	}
	n := 0
	for _, w := range t.words {
		n += len(w)
	}
	var b strings.Builder
	i := 0
	for wi, w := range t.words {
		if wi > 0 {
			b.WriteString(gap)
		}
		for ri, r := range w {
			if apart && ri > 0 {
				b.WriteByte(' ')
			}
			b.WriteString(letter(r, i, n))
			i++
		}
	}
	if t.version != "" {
		b.WriteString(gap)
		b.WriteString(ver(t.version))
	}
	return b.String()
}

// width is the name's width in cells for tier.
func (t modelTitle) width(tier nameTier) int { return ansi.StringWidth(t.name(tier)) }

// cloudName is a model's name as its cloud writes it: the letters in the
// engine's tint running toward white, the version in the quiet ink. An open
// cloud's name is bold and brighter than a closed one's. Every ink reads at
// 4.5:1 on the canvas, and the cloud behind it dims under it where it would
// not (paintSky).
func (p *picker) cloudName(t modelTitle, tier nameTier, tint rgb, open bool) string {
	white := rgb{R: 255, G: 255, B: 255}
	lo, hi := 0.3, 0.55
	if open {
		lo, hi = 0.5, 0.9
	}
	return p.inkName(t, tier, open, open, func(f float64) rgb { return tint.Mix(white, lo+(hi-lo)*f) })
}

// modelCloudName is the name of the model in row as its cloud writes it: a
// Mythos model's in the storm's ink, every other in the engine's tint.
func (p *picker) modelCloudName(row int, tier nameTier, tint rgb, open bool, flash float64) string {
	if p.mythosRow(row) {
		return p.stormName(p.titles[row], tier, open, flash)
	}
	return p.cloudName(p.titles[row], tier, tint, open)
}

// inkName writes the name for tier with ink(f) for the letter f of the way
// along (0 the first, 1 the last; an id as itself takes the middle), bold when
// asked; the version is the text ink when open, quiet otherwise.
func (p *picker) inkName(t modelTitle, tier nameTier, open, bold bool, ink func(f float64) rgb) string {
	style := func(s string) string { return s }
	if bold {
		style = p.bold
	}
	if t.raw || tier == nameRaw {
		return style(p.paint(fg(ink(0.5)), modelName(t.id)))
	}
	return t.set(tier, func(r rune, i, n int) string {
		return style(p.paint(fg(ink(float64(i)/float64(max(1, n-1)))), string(r)))
	}, func(v string) string {
		if open {
			return p.paint(p.caps.Palette.Text, v)
		}
		return p.dim(v)
	})
}
