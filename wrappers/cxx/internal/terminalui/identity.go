package terminalui

import "strings"

func engineCaps(caps Caps, engine string) Caps {
	if strings.EqualFold(engine, "clx") || strings.EqualFold(engine, "claude") {
		caps.Theme = ThemeViolet
	}
	if strings.EqualFold(engine, "cgx") || strings.EqualFold(engine, "grok") {
		// Olive, not green: green already means "ok" in every row of the box.
		caps.Theme = ThemeCyan
	}
	if strings.EqualFold(engine, "ckx") || strings.EqualFold(engine, "kimi") {
		caps.Theme = ThemeAmber
	}
	if !caps.IsTTY || caps.Dumb || caps.NoColor {
		caps.Palette = Palette{}
		caps.TrueColor = false
	}
	return caps
}

func normalizeScreen(in ScreenInput) ScreenInput {
	in.Prefix = CleanInline(in.Prefix)
	in.EngineName = CleanInline(in.EngineName)
	if in.Prefix == "" {
		in.Prefix = "cdx"
	}
	if in.EngineName == "" {
		in.EngineName = "codex"
		if in.Prefix == "clx" {
			in.EngineName = "claude"
		}
		if in.Prefix == "ckx" {
			in.EngineName = "kimi"
		}
		if in.Prefix == "cgx" {
			in.EngineName = "grok"
		}
	}
	return in
}
