package terminalui

import (
	"bytes"
	"context"
	"strings"
	"testing"
	"time"

	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/consolelink"
)

type countingApprovalChecker struct {
	calls int
}

type resolvingApprovalChecker struct{}

func (*resolvingApprovalChecker) CheckAuthStatus(context.Context) (string, string, error) {
	return "valid", "approved\n\x1b[31mnow", nil
}

func TestPlainApprovalIsPortableForMinimalAndNoColor(t *testing.T) {
	rich := Caps{IsTTY: true, UTF8: true, Columns: 48, Palette: Palette{Red: "\x1b[31m", Reset: "\x1b[0m", Fail: "\x1b[31m"}}
	if !usePlainApproval(rich, true) || !usePlainApproval(Caps{IsTTY: true, NoColor: true}, false) || usePlainApproval(rich, false) {
		t.Fatal("plain approval selection does not honor minimal/NO_COLOR")
	}
	var out bytes.Buffer
	resolved, err := pollApprovalPlain(context.Background(), &resolvingApprovalChecker{}, time.Millisecond, rich, &out)
	if err != nil || !resolved {
		t.Fatalf("plain approval = resolved:%t err:%v", resolved, err)
	}
	if strings.Contains(out.String(), "\x1b") || strings.ContainsAny(out.String(), "→╭╮╰╯│") {
		t.Fatalf("plain approval leaked controls/Unicode: %q", out.String())
	}
	if !strings.Contains(out.String(), "approved now") {
		t.Fatalf("plain approval did not sanitize dynamic reason: %q", out.String())
	}
}

func (c *countingApprovalChecker) CheckAuthStatus(context.Context) (string, string, error) {
	c.calls++
	return "insecure", "", nil
}

func TestPollApprovalRejectsUnsafeTerminalWithoutDrawingOrPolling(t *testing.T) {
	tests := []struct {
		name string
		caps Caps
	}{
		{name: "redirected stderr", caps: Caps{IsTTY: false, Columns: 80}},
		{name: "dumb terminal", caps: Caps{IsTTY: true, Dumb: true, Columns: 80}},
		{name: "unknown width", caps: Caps{IsTTY: true, Columns: 0}},
		{name: "too narrow", caps: Caps{IsTTY: true, Columns: minApprovalColumns - 1}},
	}

	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			checker := &countingApprovalChecker{}
			var out bytes.Buffer

			resolved, err := pollApproval(context.Background(), checker, time.Millisecond, tc.caps, &out)
			if resolved {
				t.Fatal("unsafe terminal unexpectedly resolved approval")
			}
			if err == nil {
				t.Fatal("unsafe terminal did not return an actionable error")
			}
			if !strings.Contains(err.Error(), "Orchestrator console (Hosts, then this host)") || strings.Contains(err.Error(), "Host Detail") || !strings.Contains(err.Error(), "enable this host window") {
				t.Fatalf("error is not actionable: %q", err)
			}
			if checker.calls != 0 {
				t.Fatalf("auth checker called %d times; want 0", checker.calls)
			}
			if out.Len() != 0 {
				t.Fatalf("unsafe terminal emitted output: %q", out.String())
			}
		})
	}
}

func TestDrawApprovalBoxSanitizesAndTruncatesDynamicText(t *testing.T) {
	caps := asciiApprovalCaps(52)
	started := time.Date(2026, time.July, 15, 10, 0, 0, 0, time.UTC)
	var out bytes.Buffer
	drawApprovalBox(&out, caps, approvalBoxData{
		StartedAt: started,
		LastCheck: started.Add(65 * time.Second),
		Checks:    12,
		Status:    "insecure",
		Reason: "\x1b[31mdenied\x1b[0m\nFORGED\r\t" +
			strings.Repeat("very-long-reason ", 12) + "\x00\x1b[2J",
	})

	rendered := out.String()
	if strings.Contains(rendered, "\x1b") || strings.Contains(rendered, "\x00") {
		t.Fatalf("rendered box contains terminal controls: %q", rendered)
	}
	if !strings.Contains(rendered, "denied FORGED") {
		t.Fatalf("newlines were not safely collapsed: %q", rendered)
	}
	if !strings.Contains(rendered, "...") {
		t.Fatalf("long dynamic content was not truncated: %q", rendered)
	}

	lines := boxOutputLines(t, rendered)
	wantWidth := approvalBoxWidth(caps.Columns)
	for i, line := range lines {
		if got := VisibleWidth(line); got != wantWidth {
			t.Errorf("line %d width = %d, want %d: %q", i, got, wantWidth, line)
		}
		assertNoControlCharacters(t, line)
	}
}

func TestDrawApprovalBoxNeverExpandsNarrowWidth(t *testing.T) {
	caps := asciiApprovalCaps(18)
	started := time.Date(2026, time.July, 15, 10, 0, 0, 0, time.UTC)
	var out bytes.Buffer
	drawApprovalBox(&out, caps, approvalBoxData{
		StartedAt: started,
		LastCheck: started.Add(2*time.Hour + 3*time.Minute),
		Checks:    999,
		Status:    "insecure-with-a-long-status",
		Reason:    strings.Repeat("reason ", 10),
	})

	lines := boxOutputLines(t, out.String())
	wantWidth := approvalBoxWidth(caps.Columns)
	for i, line := range lines {
		if got := VisibleWidth(line); got != wantWidth {
			t.Errorf("line %d width = %d, want %d: %q", i, got, wantWidth, line)
		}
		if VisibleWidth(line) > caps.Columns {
			t.Errorf("line %d exceeds terminal width %d: %q", i, caps.Columns, line)
		}
	}
	if !strings.Contains(out.String(), "...") {
		t.Fatalf("narrow box did not truncate content: %q", out.String())
	}
}

func asciiApprovalCaps(columns int) Caps {
	return Caps{
		IsTTY:   true,
		UTF8:    false,
		Columns: columns,
		BannerSym: BannerGlyphs{
			BoxTL: "+",
			BoxTR: "+",
			BoxBL: "+",
			BoxBR: "+",
			BoxH:  "-",
			BoxV:  "|",
		},
	}
}

func boxOutputLines(t *testing.T, rendered string) []string {
	t.Helper()
	if got := strings.Count(rendered, "\n"); got != approvalBoxLines {
		t.Fatalf("box emitted %d lines, want %d: %q", got, approvalBoxLines, rendered)
	}
	return strings.Split(strings.TrimSuffix(rendered, "\n"), "\n")
}

func assertNoControlCharacters(t *testing.T, s string) {
	t.Helper()
	for _, r := range s {
		if r < 0x20 || (r >= 0x7f && r <= 0x9f) {
			t.Fatalf("line contains control character %U: %q", r, s)
		}
	}
}

// The approval screens send the operator to a console page that exists: the
// host's own page when the signed config named it, otherwise the way there.
func TestApprovalPointsAtTheHostConsolePage(t *testing.T) {
	t.Cleanup(func() { consolelink.Set("", 0) })
	started := time.Date(2026, time.July, 15, 10, 0, 0, 0, time.UTC)
	draw := func(columns int) string {
		var out bytes.Buffer
		drawApprovalBox(&out, asciiApprovalCaps(columns), approvalBoxData{StartedAt: started, LastCheck: started, Status: "insecure"})
		return out.String()
	}
	plain := func() string {
		var out bytes.Buffer
		_, _ = pollApprovalPlain(context.Background(), &resolvingApprovalChecker{}, time.Millisecond, Caps{IsTTY: true, Columns: 60}, &out)
		return out.String()
	}

	consolelink.Set("", 0)
	for _, got := range []string{draw(80), plain(), approvalPollingUnavailable(Caps{}).Error()} {
		if !strings.Contains(got, "Hosts, then this host") || strings.Contains(got, "Admin") {
			t.Fatalf("without a host page: %q", got)
		}
	}

	consolelink.Set("https://orchestrator.example.net", 12)
	const page = "https://orchestrator.example.net/admin/hosts/12"
	for _, got := range []string{draw(80), plain(), approvalPollingUnavailable(Caps{}).Error()} {
		if !strings.Contains(got, page) || strings.Contains(got, "Admin") {
			t.Fatalf("with a host page: %q", got)
		}
	}
	// A box too narrow for the link never cuts it; it names the way instead.
	if got := draw(44); strings.Contains(got, "https://") || !strings.Contains(got, "Hosts") {
		t.Fatalf("narrow box: %q", got)
	}
}
