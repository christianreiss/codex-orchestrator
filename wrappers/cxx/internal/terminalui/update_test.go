package terminalui

import (
	"errors"
	"strings"
	"testing"
)

func TestUpdateLinesAreUniformAndColoured(t *testing.T) {
	caps := Caps{
		IsTTY: true, UTF8: true, Columns: 120,
		Palette: Palette{
			Bold: "\033[1m", Dim: "\033[2m", Reset: "\033[0m",
			Orange: "\033[38;5;208m", Green: "\033[32m", Red: "\033[31m",
			OK:   "\033[32m",
			Warn: "\033[38;5;208m",
			Fail: "\033[31m",
		},
	}
	cases := []struct {
		name  string
		line  string
		want  string
		color string
	}{
		{"progress", UpdateProgress(caps, "cdx", "wrapper", "0.6.41", "0.6.42"), "↻ · cdx · wrapper · 0.6.41 → 0.6.42 · updating…", "\033[38;5;208m"},
		{"complete", UpdateComplete(caps, "cdx", "wrapper", "0.6.42", true), "✓ · cdx · wrapper · 0.6.42 · updated, restarting…", "\033[32m"},
		{"install", UpdateProgress(caps, "cdx", "clx", "", ""), "↻ · cdx · clx · installing…", "\033[38;5;208m"},
		{"failure", UpdateFailure(caps, "cdx", "wrapper", "0.6.42", errors.New("checksum mismatch")), "✗ · cdx · wrapper · 0.6.42 · update skipped: checksum mismatch", "\033[31m"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if !strings.Contains(tc.line, tc.color) {
				t.Fatalf("%s line is missing colour: %q", tc.name, tc.line)
			}
			if got := StripANSI(tc.line); got != tc.want {
				t.Fatalf("%s line = %q, want %q", tc.name, got, tc.want)
			}
		})
	}
}

func TestUpdateLinesUseAsciiInDumbTerminals(t *testing.T) {
	caps := Caps{Dumb: true}
	if got, want := UpdateProgress(caps, "cdx", "wrapper", "0.6.41", "0.6.42"), "~ | cdx | wrapper | 0.6.41 -> 0.6.42 | updating..."; got != want {
		t.Fatalf("UpdateProgress() = %q, want %q", got, want)
	}
}

func TestUpdateLinesUseBoundedAsciiWhenRedirected(t *testing.T) {
	caps := Caps{
		UTF8: true, Columns: 48,
		Palette: Palette{Bold: "\033[1m", Dim: "\033[2m", Reset: "\033[0m", Red: "\033[31m", Fail: "\033[31m"},
	}
	line := UpdateFailure(caps, "cdx", "wrapper", "0.6.44", errors.New(strings.Repeat("broken ", 20)))
	if strings.Contains(line, "\x1b") || strings.ContainsAny(line, "✗…") {
		t.Fatalf("redirected update line is not portable ASCII: %q", line)
	}
	if VisibleWidth(line) > caps.Columns {
		t.Fatalf("redirected update line width = %d, want <= %d: %q", VisibleWidth(line), caps.Columns, line)
	}
}

func TestNarrowUpdateLinesPreserveOutcomeBeforeMetadata(t *testing.T) {
	caps := Caps{IsTTY: true, UTF8: true, Columns: 39}
	cases := []struct {
		name string
		line string
		want string
	}{
		{"progress", UpdateProgress(caps, "cdx", "wrapper", "0.6.44-build-metadata", "0.6.45-build-metadata"), "updating..."},
		{"complete", UpdateComplete(caps, "cdx", "wrapper", "0.6.45-build-metadata", true), "updated, restarting..."},
		{"failure", UpdateFailure(caps, "cdx", "wrapper", "0.6.45-build-metadata", errors.New("checksum mismatch with detailed context")), "update skipped"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			plain := StripANSI(tc.line)
			if !strings.Contains(plain, tc.want) {
				t.Fatalf("narrow update lost outcome %q: %q", tc.want, plain)
			}
			if VisibleWidth(tc.line) > caps.Columns {
				t.Fatalf("narrow update width = %d, want <= %d: %q", VisibleWidth(tc.line), caps.Columns, plain)
			}
		})
	}
}

func TestUpdateFailureSanitizesDynamicContent(t *testing.T) {
	line := UpdateFailure(Caps{}, "cdx Ω\nforged", "wrapper\x1b[2J", "0.6.44\x1b]2;owned\a", errors.New("bad Ω\nsecond row\x1b[31m"))
	if strings.ContainsAny(line, "\n\r\x1b") {
		t.Fatalf("update line contains terminal controls: %q", line)
	}
	for _, r := range line {
		if r < 0x20 || r > 0x7e {
			t.Fatalf("ASCII update line contains non-ASCII %U: %q", r, line)
		}
	}
}
