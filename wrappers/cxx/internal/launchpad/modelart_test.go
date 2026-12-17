package launchpad

import (
	"strings"
	"testing"

	"github.com/charmbracelet/colorprofile"
	"github.com/charmbracelet/x/ansi"

	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/config"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/terminalui"
)

// idsOf is a catalog of ranked models with the given ids.
func idsOf(ids ...string) []Model {
	var models []Model
	for _, id := range ids {
		models = append(models, tiered(id, 3))
	}
	return models
}

func plainNames(models []Model) []string {
	var out []string
	for _, title := range modelTitles(models) {
		out = append(out, title.name(namePlain))
	}
	return out
}

// A model's name is read from its id alone, with no list of families: the
// words come first in capitals, the numbers follow as one version.
func TestModelTitlesAreReadFromTheID(t *testing.T) {
	for _, tc := range []struct {
		name string
		ids  []string
		want []string
	}{
		{"claude", []string{"claude-fable-5-2", "claude-opus-5-5", "claude-sonnet-5-5", "claude-haiku-5-5", "claude-haiku-4-5-20251001"},
			[]string{"FABLE 5.2", "OPUS 5.5", "SONNET 5.5", "HAIKU 5.5", "HAIKU 4.5"}},
		{"codex", []string{"gpt-6-astra", "gpt-6.1-sol", "gpt-6.1-terra", "gpt-6-luna"},
			[]string{"ASTRA 6", "SOL 6.1", "TERRA 6.1", "LUNA 6"}},
		// Dropping "grok" would leave grok-4.7 without a word.
		{"grok", []string{"grok-4.7", "grok-4.7-build-fast"}, []string{"GROK 4.7", "GROK BUILD FAST 4.7"}},
		{"versions apart", []string{"claude-opus-5-5", "claude-opus-5", "claude-opus-4-8"}, []string{"OPUS 5.5", "OPUS 5", "OPUS 4.8"}},
		{"a path is dropped", []string{"kimi-code/kimi-for-coding", "kimi-code/kimi-fast"}, []string{"FOR CODING", "FAST"}},
		// One family on its own keeps its first word: nothing to compare with.
		{"alone", []string{"claude-opus-5-5"}, []string{"CLAUDE OPUS 5.5"}},
		// Only some share the first word: it stays.
		{"not shared", []string{"claude-opus-5-5", "gpt-6-sol"}, []string{"CLAUDE OPUS 5.5", "GPT SOL 6"}},
		{"an odd id keeps its own", []string{"claude-opus-5-5", "claude-sonnet-5-5", "claude-opus-5[1m]"}, []string{"OPUS 5.5", "SONNET 5.5", "claude-opus-5[1m]"}},
	} {
		got := plainNames(idsOf(tc.ids...))
		if strings.Join(got, "|") != strings.Join(tc.want, "|") {
			t.Errorf("%s: names %q, want %q", tc.name, got, tc.want)
		}
	}
}

// An id that does not read as words and numbers, and two ids that read the
// same, show themselves: a name two models share names neither.
func TestModelTitlesFallBackToTheID(t *testing.T) {
	for _, tc := range []struct {
		name string
		ids  []string
		raw  []bool
	}{
		{"odd token", []string{"claude-opus-5-5", "claude-opus-5[1m]"}, []bool{false, true}},
		{"an odd id does not veto the others' shared word", []string{"claude-opus-5-5", "claude-sonnet-5-5", "claude-opus-5[1m]"}, []bool{false, false, true}},
		{"same name", []string{"claude-opus-5-5", "claude-opus-5.5", "claude-sonnet-5-5"}, []bool{true, true, false}},
		{"a date does not tell models apart", []string{"claude-haiku-4-5", "claude-haiku-4-5-20251001"}, []bool{true, true}},
		{"no word left", []string{"5-5", "claude-opus-5-5"}, []bool{true, false}},
	} {
		titles := modelTitles(idsOf(tc.ids...))
		for i, want := range tc.raw {
			if titles[i].raw != want {
				t.Errorf("%s: %s raw = %v, want %v", tc.name, tc.ids[i], titles[i].raw, want)
			}
			if titles[i].raw {
				for _, tier := range []nameTier{nameSpaced, namePlain, nameRaw} {
					if got := titles[i].name(tier); got != tc.ids[i] {
						t.Errorf("%s: %s as tier %d is %q, want the id", tc.name, tc.ids[i], tier, got)
					}
				}
			}
		}
	}
}

// Models that cannot take a cloud have no title.
func TestModelTitlesSkipWhatCannotTakeACloud(t *testing.T) {
	models := idsOf("claude-opus-5-5", "claude-sonnet-5-5", "claude-haiku-5-5")
	models[1].Unavailable = "retired"
	models[2].Tier = 0
	titles := modelTitles(models)
	if titles[0].id == "" || titles[1].id != "" || titles[2].id != "" {
		t.Fatalf("titles %+v: only the ranked, launchable model is named", titles)
	}
	// The shared "claude" is judged on the models that take a cloud.
	if got := titles[0].name(namePlain); got != "CLAUDE OPUS 5.5" {
		t.Fatalf("a lone model keeps its first word: %q", got)
	}
}

// Each style is as wide as its letters: the spaced one sets a capital per
// two cells, the plain one packs them, the id is what the catalog says.
func TestModelTitleWidths(t *testing.T) {
	titles := modelTitles(idsOf("claude-opus-5-5", "claude-sonnet-5-5"))
	opus := titles[0]
	for tier, want := range map[nameTier]string{nameSpaced: "O P U S  5.5", namePlain: "OPUS 5.5", nameRaw: "claude-opus-5-5"} {
		if got := opus.name(tier); got != want {
			t.Errorf("tier %d: %q, want %q", tier, got, want)
		}
		if opus.width(tier) != len(want) {
			t.Errorf("tier %d: width %d, want %d", tier, opus.width(tier), len(want))
		}
	}
	grok := modelTitles(idsOf("grok-4.7", "grok-4.7-build-fast"))[1]
	if grok.width(nameSpaced) <= grok.width(namePlain) || grok.width(namePlain) <= 0 || grok.width(nameSpaced) != 32 || grok.width(namePlain) != 19 {
		t.Fatalf("grok build fast: spaced %d plain %d, want 32 and 19", grok.width(nameSpaced), grok.width(namePlain))
	}
}

// A name reads at 4.5:1 on the canvas in every engine's colour, closed and
// open, from its first letter to its last: the gradient runs toward white and
// never toward the canvas. (The cloud behind a name dims under it where the
// light would take that away; paintSky.)
func TestCloudNamesReadOnTheCanvas(t *testing.T) {
	caps := terminalui.Caps{IsTTY: true, UTF8: true, Palette: terminalui.RichPalette(colorprofile.TrueColor)}
	p := newPicker([]Engine{claudeFleet()}, nil, caps)
	p.useProfile(colorprofile.TrueColor)
	title := modelTitles(idsOf("claude-opus-5-5", "claude-sonnet-5-5"))[0]
	for _, engine := range []string{config.EngineCodex, config.EngineClaude, config.EngineGrok, config.EngineKimi} {
		tint := engineRGB(engine)
		for _, open := range []bool{false, true} {
			for _, tier := range []nameTier{nameSpaced, namePlain, nameRaw} {
				name := p.cloudName(title, tier, tint, open)
				if got := ansi.Strip(name); got != title.name(tier) {
					t.Fatalf("%s open=%v tier %d: %q, want %q", engine, open, tier, got, title.name(tier))
				}
				for _, row := range lpReplay(name, terminalui.RGB{R: 255, G: 255, B: 255}, nebCanvas) {
					for x, cell := range row {
						if strings.TrimSpace(cell.glyph) == "" {
							continue
						}
						if c := lpContrast(cell.fg, nebCanvas); c < 4.5 {
							t.Fatalf("%s open=%v tier %d: %q at %d is %.2f:1 on the canvas", engine, open, tier, cell.glyph, x, c)
						}
					}
				}
			}
		}
	}
}

// The letters of a spaced name rise from the engine's colour toward white:
// each is lighter than the one before it.
func TestCloudNameGradientRunsTowardWhite(t *testing.T) {
	caps := terminalui.Caps{IsTTY: true, UTF8: true, Palette: terminalui.RichPalette(colorprofile.TrueColor)}
	p := newPicker([]Engine{claudeFleet()}, nil, caps)
	p.useProfile(colorprofile.TrueColor)
	title := modelTitles(idsOf("claude-opus-5-5", "claude-sonnet-5-5"))[0]
	tint := engineRGB(config.EngineClaude)
	var letters []terminalui.RGB
	for _, row := range lpReplay(p.cloudName(title, nameSpaced, tint, false), terminalui.RGB{}, nebCanvas) {
		for _, cell := range row {
			if strings.TrimSpace(cell.glyph) != "" {
				letters = append(letters, cell.fg)
			}
		}
	}
	if len(letters) < 4 {
		t.Fatalf("letters %v", letters)
	}
	light := func(c terminalui.RGB) float64 { return c.R + c.G + c.B }
	if !(light(letters[0]) < light(letters[3])) {
		t.Fatalf("the name does not brighten from its first letter to its fourth: %v", letters)
	}
}
