package terminalui

import (
	"strings"

	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/operatorerror"
)

// UpdateProgress renders the start of a wrapper or engine update. It follows
// the same TTY, TERM, and NO_COLOR rules as the rest of the wrapper UI.
func UpdateProgress(caps Caps, engine, component, current, target string) string {
	caps = updateCaps(caps, engine)
	current = normalizedVersion(current)
	target = normalizedVersion(target)
	status := updateText(caps, "installing…", "installing...")
	if current != "" && target != "" {
		status = updateText(caps, "updating…", "updating...")
	}
	return formatUpdate(caps, caps.BannerColor(), updateGlyph(caps, "·", "~"), engine, component, updateVersion(caps, current, target), status)
}

// UpdateComplete renders a successful update. restarting distinguishes a
// wrapper hand-off from a completed engine CLI update.
func UpdateComplete(caps Caps, engine, component, version string, restarting bool) string {
	caps = updateCaps(caps, engine)
	status := "updated"
	if restarting {
		status += updateText(caps, ", restarting…", ", restarting...")
	}
	return formatUpdate(caps, caps.Palette.OK+caps.Palette.Bold, updateGlyph(caps, "✓", "OK"), engine, component, normalizedVersion(version), status)
}

// UpdateFailure renders an update failure without leaking ANSI escapes into
// non-interactive output.
func UpdateFailure(caps Caps, engine, component, version string, err error) string {
	caps = updateCaps(caps, engine)
	status := "update skipped"
	if err != nil {
		if summary, details := operatorerror.Describe(err, engine); summary != "" {
			return strings.TrimSuffix(FormatNotice(caps, Notice{
				Prefix: engine, Topic: TopicUpdate, Tone: ToneFail, Message: summary, Details: details,
			}), "\n")
		}
		status += ": " + err.Error()
	}
	return formatUpdate(caps, caps.Palette.Fail+caps.Palette.Bold, updateGlyph(caps, "×", "FAIL"), engine, component, normalizedVersion(version), status)
}

func formatUpdate(caps Caps, color, glyph, engine, component, version, status string) string {
	if updateASCII(caps) {
		engine = PlainInline(engine)
		component = PlainInline(component)
		version = PlainInline(version)
		status = PlainInline(status)
	} else {
		engine = CleanInline(engine)
		component = CleanInline(component)
		status = CleanInline(status)
	}
	reset := caps.Palette.Reset
	dim := caps.Palette.Dim
	bold := caps.Palette.Bold
	if !caps.IsTTY || caps.NoColor || caps.Dumb {
		color = ""
		reset = ""
		dim = ""
		bold = ""
		version = StripANSI(version)
	}
	parts := []string{
		color + glyph + reset,
		bold + engine + reset,
		dim + component + reset,
	}
	if version != "" {
		parts = append(parts, bold+version+reset)
	}
	parts = append(parts, color+status+reset)
	separator := dim + " · " + reset
	if updateASCII(caps) {
		separator = " | "
	}
	line := strings.Join(parts, separator)
	columns := caps.Columns
	if columns <= 0 {
		columns = 80
	}
	if VisibleWidth(line) <= columns {
		return onCanvas(caps, line)
	}
	// On narrow terminals the outcome is more important than version
	// metadata. Move it directly behind the glyph before truncation so
	// "updating", "updated", and "update skipped" remain visible.
	compactParts := []string{parts[0], parts[len(parts)-1]}
	compactParts = append(compactParts, parts[1:len(parts)-1]...)
	line = strings.Join(compactParts, separator)
	truncateCaps := caps
	truncateCaps.Dumb = updateASCII(caps)
	plain := TruncateText(StripANSI(line), columns, truncateCaps)
	if color != "" {
		return onCanvas(caps, color+plain+reset)
	}
	return plain
}

func updateVersion(caps Caps, current, target string) string {
	if current != "" && target != "" {
		return current + dimmedArrow(caps) + target
	}
	if target != "" {
		return target
	}
	return current
}

func dimmedArrow(caps Caps) string {
	if updateASCII(caps) {
		return " -> "
	}
	return caps.Palette.Dim + " → " + caps.Palette.Reset
}

func updateGlyph(caps Caps, utf8, ascii string) string {
	if updateASCII(caps) {
		return ascii
	}
	return utf8
}

func updateText(caps Caps, utf8, ascii string) string {
	if updateASCII(caps) {
		return ascii
	}
	return utf8
}

func updateASCII(caps Caps) bool {
	return !caps.IsTTY || caps.Dumb || !caps.UTF8
}

func updateCaps(caps Caps, engine string) Caps {
	caps = engineCaps(caps, engine)
	if caps.Columns > 0 && caps.Columns < minRichColumns {
		return MinimalCaps(caps)
	}
	return caps
}

func normalizedVersion(version string) string {
	version = CleanInline(strings.TrimSpace(version))
	if version == "unknown" {
		return ""
	}
	return version
}
