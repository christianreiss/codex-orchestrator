package quotaadvice

import (
	"context"

	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/terminalui"
)

type providerChoice struct {
	engine, prefix, name string
	once, today          string
}

// Keys identify the same provider on every host and from every alias.
// 1–4 keep their meanings from the original Codex/Claude prompt.
var providers = [...]providerChoice{
	{"codex", "cdx", "Codex (cdx)", "1", "3"},
	{"claude", "clx", "Claude (clx)", "2", "4"},
	{"grok", "cgx", "Grok (cgx)", "5", "7"},
	{"kimi", "ckx", "Kimi Code (ckx)", "6", "8"},
}

func providerFor(engine string) providerChoice {
	for _, p := range providers {
		if p.engine == engine {
			return p
		}
	}
	return providerChoice{}
}

func personaPrefix(engine string) string { return providerFor(engine).prefix }
func Name(engine string) string          { return providerFor(engine).name }

// pickProvider asks which provider starts. The recommended one is preselected:
// the prompt exists to offer that choice, and switching is reversible. A
// recommendation outside the offered choices falls back to the current one.
func (u *Chooser) pickProvider(ctx context.Context, caps terminalui.Caps, question terminalui.Question, current, recommended string, choices map[string]bool, remember bool) (string, bool, error) {
	if !choices[recommended] {
		recommended = current
	}
	var once, today []terminalui.Option
	for _, p := range providers {
		if !choices[p.engine] {
			continue
		}
		label := "Switch to " + p.name
		if p.engine == current {
			label = "Keep " + p.name
		}
		once = append(once, terminalui.Option{Key: p.once, Label: label})
		if remember {
			today = append(today, terminalui.Option{Key: p.today, Label: label + ", remember today"})
		}
	}
	key, err := terminalui.Select(ctx, caps, u.Input, u.Output, question, append(once, today...), providerFor(recommended).once)
	if err != nil {
		return "", false, err
	}
	for _, p := range providers {
		if key == p.once || key == p.today {
			return p.engine, key == p.today, nil
		}
	}
	return "", false, terminalui.ErrPromptCancelled
}
