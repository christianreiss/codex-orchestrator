package main

import (
	"bytes"
	"context"
	"errors"
	"regexp"
	"strings"
	"testing"

	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/config"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/ipc"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/persona/codex/orchestrator"
	ui "github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/terminalui"
)

// cardCaps is a capable terminal: the update draws the framed card on it.
func cardCaps() ui.Caps { return ui.Caps{IsTTY: true, UTF8: true, Columns: 100} }

// lastCard is the settled card: everything from the last top border on.
func lastCard(t *testing.T, out string) string {
	t.Helper()
	i := strings.LastIndex(out, "╭")
	if i < 0 {
		t.Fatalf("no card in %q", out)
	}
	// Every repainted line starts with a carriage return and a line erase.
	return strings.ReplaceAll(ui.StripANSI(out[i:]), "\r", "")
}

func updateWith(f *updateFixture, caps ui.Caps, continued bool) (int, string) {
	var out bytes.Buffer
	code := updateHost(context.Background(), nil, &out, caps, f.deps, continued)
	return code, out.String()
}

// The scenarios of the plain tests, run on a capable terminal: the card's
// verdict word is the exit status in words, and the exit status is the plain
// run's (docs/terminal-design.md, TD-15).
func TestHostUpdateCardVerdictIsTheExitStatus(t *testing.T) {
	scenarios := []struct {
		name  string
		setup func(f *updateFixture)
		word  string
		code  int
		also  []string
	}{
		{"current", func(f *updateFixture) {}, "Up to date", 0, []string{"All components are current."}},
		{"updates", func(f *updateFixture) {
			check := f.deps.check
			f.deps.check = func(ctx context.Context, cfg *config.Config, version string) (*orchestrator.CronCheckResponse, error) {
				r, err := check(ctx, cfg, version)
				r.Action, r.TargetVersion = "update", version[:2]+"1.0"
				return r, err
			}
		}, "Updated", 0, []string{"Updated Codex, Claude, Grok and Kimi Code."}},
		{"sync held by a session", func(f *updateFixture) {
			f.deps.sync = func(_ context.Context, cfg *config.Config) error {
				if cfg.Engine == "codex" {
					return ipc.ErrHeld
				}
				return nil
			}
		}, "Needs attention", 1, []string{"Guidance", "Close the active Codex session, then run cxx update again.", "sync paused: active session"}},
		{"install fails", func(f *updateFixture) {
			check := f.deps.check
			f.deps.check = func(ctx context.Context, cfg *config.Config, version string) (*orchestrator.CronCheckResponse, error) {
				r, err := check(ctx, cfg, version)
				r.Action, r.TargetVersion = "update", version[:2]+"1.0"
				return r, err
			}
			install := f.deps.install
			f.deps.install = func(ctx context.Context, cfg *config.Config, target string, exact bool) error {
				if cfg.Engine == "grok" {
					return errors.New("checksum mismatch")
				}
				return install(ctx, cfg, target, exact)
			}
		}, "Failed", 1, []string{"Grok failed.", "update failed"}},
		{"policy disables binary updates", func(f *updateFixture) {
			f.deps.check = func(context.Context, *config.Config, string) (*orchestrator.CronCheckResponse, error) {
				return &orchestrator.CronCheckResponse{Action: "disable"}, nil
			}
		}, "Skipped", 0, []string{"Nothing was updated.", "skipped: binary updates disabled"}},
	}
	for _, sc := range scenarios {
		t.Run(sc.name, func(t *testing.T) {
			plain := newUpdateFixture(t, "codex", "claude", "grok", "kimi")
			sc.setup(plain)
			plainCode, plainOut := updateWith(plain, ui.Caps{}, false)

			rich := newUpdateFixture(t, "codex", "claude", "grok", "kimi")
			sc.setup(rich)
			code, out := updateWith(rich, cardCaps(), false)
			card := lastCard(t, out)

			if code != sc.code || plainCode != sc.code {
				t.Fatalf("exit codes: card=%d plain=%d, want %d\n%s", code, plainCode, sc.code, card)
			}
			if !strings.Contains(card, " "+sc.word+" ") && !strings.HasSuffix(strings.SplitN(card, "\n", 3)[1], sc.word+" │") {
				t.Errorf("verdict %q missing from the card:\n%s", sc.word, card)
			}
			for _, text := range sc.also {
				if !strings.Contains(card, text) {
					t.Errorf("%q missing from the card:\n%s", text, card)
				}
			}
			// Every component has its row, in the fleet's order, cxx first.
			last := -1
			for _, label := range []string{"cxx", "Codex", "Claude", "Grok", "Kimi Code"} {
				at := indexOfRow(card, label)
				if at < 0 || at < last {
					t.Fatalf("row %q missing or out of order in\n%s", label, card)
				}
				last = at
			}
			if strings.Contains(plainOut, "\x1b") || strings.Contains(plainOut, "╭") {
				t.Errorf("a pipe got the card: %q", plainOut)
			}
			// What the workers must not write while the card is live.
			if strings.Contains(out, "unwanted") {
				t.Errorf("a worker wrote into the live card: %q", out)
			}
		})
	}
}

// indexOfRow is the offset of the table row that starts with label.
func indexOfRow(card, label string) int {
	re := regexp.MustCompile(`(?m)^│ \S ` + regexp.QuoteMeta(label) + ` `)
	if m := re.FindStringIndex(card); m != nil {
		return m[0]
	}
	return -1
}

func TestHostUpdateCardNamesTheHostAndStaysCompact(t *testing.T) {
	f := newUpdateFixture(t, "codex", "grok")
	load := f.deps.load
	f.deps.load = func(ctx context.Context, path, engine string) (*config.Config, error) {
		cfg, err := load(ctx, path, engine)
		cfg.Host.FQDN = "web01.example.org"
		return cfg, err
	}
	code, out := updateWith(f, cardCaps(), false)
	if code != 0 {
		t.Fatalf("code=%d: %s", code, out)
	}
	card := lastCard(t, out)
	if !strings.Contains(card, "web01.example.org") || !strings.Contains(card, "3 components") {
		t.Fatalf("facts line lacks the host or the count:\n%s", card)
	}
	// One live card, redrawn in place: the cursor is hidden and shown once.
	if h, s := strings.Count(out, "\x1b[?25l"), strings.Count(out, "\x1b[?25h"); h != 1 || s != 1 {
		t.Fatalf("cursor hidden %d times, shown %d times", h, s)
	}
}

// A terminal too small for the card keeps the compact rows, which the PTY
// matrix in scripts/check-terminal-ui.py pins.
func TestHostUpdateWithoutRoomForTheCardKeepsTheRows(t *testing.T) {
	for _, caps := range []ui.Caps{
		{IsTTY: true, UTF8: true, Columns: 59},
		{IsTTY: true, Dumb: true, Columns: 120},
		ui.MinimalCaps(cardCaps()),
		{},
	} {
		f := newUpdateFixture(t, "codex", "grok")
		code, out := updateWith(f, caps, false)
		if code != 0 || strings.Contains(out, "╭") || strings.Contains(out, "╮") || strings.Contains(ui.StripANSI(out), "UPDATE") {
			t.Fatalf("caps %+v: code=%d, output=%q", caps, code, out)
		}
		if !strings.Contains(ui.StripANSI(out), "Codex") || !strings.Contains(ui.StripANSI(out), "Grok") {
			t.Fatalf("caps %+v: rows missing: %q", caps, out)
		}
	}
}

func TestHostUpdateCardHandoffIsOneReceiptAndAnUninformedNextCardHasNoWrapperRow(t *testing.T) {
	f := newUpdateFixture(t, "grok")
	f.deps.check = func(context.Context, *config.Config, string) (*orchestrator.CronCheckResponse, error) {
		return &orchestrator.CronCheckResponse{Action: "no_update", Wrapper: &orchestrator.CronWrapperBlock{Action: "update", TargetVersion: "0.9.38"}}, nil
	}
	var out bytes.Buffer
	var atExec string
	f.deps.reexec = func(string, string, []string) error {
		f.reexecs++
		atExec = out.String() // the process image is replaced here: this is all the screen keeps
		return nil
	}
	if code := updateHost(context.Background(), nil, &out, cardCaps(), f.deps, false); code != 0 {
		t.Fatalf("code=%d", code)
	}
	if f.reexecs != 1 {
		t.Fatal("no handoff")
	}
	// The old release leaves no frame behind: erased, then one receipt line.
	erase := strings.LastIndex(atExec, "\x1b[J")
	if erase < 0 {
		t.Fatalf("the card was not erased before the exec: %q", atExec)
	}
	left := ui.StripANSI(atExec[erase:])
	if !strings.Contains(left, "wrapper 0.9.37 → 0.9.38 updated · restarting") || strings.Contains(left, "╭") || strings.Count(strings.TrimSpace(left), "\n") != 0 {
		t.Fatalf("the screen keeps %q", left)
	}
	if strings.Count(atExec, "\x1b[?25h") != 1 {
		t.Fatalf("the cursor must be back before the exec: %q", atExec)
	}
	if out.String() != atExec {
		t.Fatalf("the old release wrote after the handoff: %q", out.String()[len(atExec):])
	}

	// A release that was started by one which did not hand its version over
	// knows no update to name: it draws the engines, no cxx row. (When the
	// version is handed over the row is there:
	// TestHostUpdateCardContinuationNamesTheWrapperUpdate.)
	Version = "0.9.38"
	var next bytes.Buffer
	if code := updateHost(context.Background(), nil, &next, cardCaps(), f.deps, true); code != 0 {
		t.Fatalf("code=%d: %s", code, &next)
	}
	card := lastCard(t, next.String())
	if indexOfRow(card, "cxx") >= 0 || indexOfRow(card, "Grok") < 0 || strings.Contains(card, "restarting") {
		t.Fatalf("the continuation repeats the wrapper phase:\n%s", card)
	}
	if !strings.Contains(card, "1 component") || strings.Contains(card, "1 components") {
		t.Fatalf("the facts line should count one component:\n%s", card)
	}
}

func TestHostUpdateCardWrapperFailuresListSkippedEnginesInTheCard(t *testing.T) {
	for _, stage := range []string{"verification", "exec"} {
		t.Run(stage, func(t *testing.T) {
			f := newUpdateFixture(t, "codex", "claude", "grok", "kimi")
			check := f.deps.check
			f.deps.check = func(ctx context.Context, cfg *config.Config, v string) (*orchestrator.CronCheckResponse, error) {
				r, err := check(ctx, cfg, v)
				r.Wrapper.TargetVersion = "0.9.38"
				return r, err
			}
			if stage == "verification" {
				f.deps.installWrapper = func(context.Context, *config.Config, *orchestrator.CronWrapperBlock) (string, error) {
					return "", errors.New("checksum mismatch")
				}
			} else {
				f.deps.reexec = func(string, string, []string) error { return errors.New("exec failed") }
			}
			code, out := updateWith(f, cardCaps(), false)
			if code != 1 || len(f.syncs) != 0 || len(f.installs) != 0 {
				t.Fatalf("unsafe result: code=%d syncs=%v installs=%v", code, f.syncs, f.installs)
			}
			plain := ui.StripANSI(out)
			if stage == "verification" {
				card := lastCard(t, out)
				// The failure and every skipped engine are in one card.
				for _, text := range []string{"Failed", "cxx failed.", "update failed: checksum mismatch", "skipped: wrapper update failed"} {
					if !strings.Contains(card, text) {
						t.Errorf("%q missing:\n%s", text, card)
					}
				}
				for _, label := range []string{"Codex", "Claude", "Grok", "Kimi Code"} {
					if indexOfRow(card, label) < 0 {
						t.Errorf("skipped %s has no row:\n%s", label, card)
					}
				}
				return
			}
			// The exec failed after the card was handed off: the old process
			// reports on lines of its own, never into a frame that is gone.
			after := plain[strings.LastIndex(plain, "restarting"):]
			if !strings.Contains(after, "cxx update: wrapper installed; continuation failed: exec failed") || !strings.Contains(after, "skipped: wrapper continuation failed") || strings.Contains(after, "╭") {
				t.Fatalf("after a failed handoff:\n%s", plain)
			}
		})
	}
}

// The Warn rows a policy asked for are information in the card, so the same run
// exits 0 and reads "Skipped" or "Up to date", never "Needs attention".
func TestHostUpdateCardInformationalSkipsDoNotAskForAttention(t *testing.T) {
	f := newUpdateFixture(t, "codex", "claude")
	f.deps.check = func(_ context.Context, cfg *config.Config, _ string) (*orchestrator.CronCheckResponse, error) {
		if cfg.Engine == "codex" {
			return &orchestrator.CronCheckResponse{Action: "disable"}, nil
		}
		return &orchestrator.CronCheckResponse{Action: "no_update"}, nil
	}
	code, out := updateWith(f, cardCaps(), false)
	card := lastCard(t, out)
	if code != 0 || strings.Contains(card, "Needs attention") || strings.Contains(card, "Guidance") {
		t.Fatalf("code=%d:\n%s", code, card)
	}
	if !strings.Contains(card, "skipped: binary updates disabled") {
		t.Fatalf("skip not shown:\n%s", card)
	}
}

// A restarted release names the update in its own card, so the one card that
// stays on screen tells the whole story ("Updated cxx.") instead of reading
// "All components are current." under a receipt that says it updated. A
// release that predates the hand-over of the old version has no such row.
func TestHostUpdateCardContinuationNamesTheWrapperUpdate(t *testing.T) {
	f := newUpdateFixture(t, "claude")
	Version = "0.9.38"
	f.deps.wrapperFrom = "0.9.37"
	var out bytes.Buffer
	if code := updateHost(context.Background(), nil, &out, cardCaps(), f.deps, true); code != 0 {
		t.Fatalf("code=%d: %s", code, &out)
	}
	card := lastCard(t, out.String())
	for _, text := range []string{"↑ Updated", "Updated cxx.", "2 components", "0.9.37 → 0.9.38", "updated · restarted"} {
		if !strings.Contains(card, text) {
			t.Errorf("%q missing:\n%s", text, card)
		}
	}
	if indexOfRow(card, "cxx") < 0 || indexOfRow(card, "cxx") > indexOfRow(card, "Claude") {
		t.Errorf("the wrapper row comes first:\n%s", card)
	}

	// The plain rows of the continuation stay engine-only: the old release
	// already printed its receipt there.
	plain := newUpdateFixture(t, "claude")
	Version = "0.9.38"
	plain.deps.wrapperFrom = "0.9.37"
	var rows bytes.Buffer
	if code := updateHost(context.Background(), nil, &rows, ui.Caps{}, plain.deps, true); code != 0 || strings.Contains(rows.String(), "cxx") {
		t.Fatalf("plain continuation repeated the wrapper phase: code=%d %q", code, rows.String())
	}

	// A failure before any row exists is a line, wherever the card would be.
	bare := newUpdateFixture(t)
	Version = "0.9.38"
	bare.deps.wrapperFrom = "0.9.37"
	var line bytes.Buffer
	if code := updateHost(context.Background(), nil, &line, cardCaps(), bare.deps, true); code != 1 || strings.Contains(line.String(), "╭") || !strings.Contains(line.String(), "no installed engine config found") {
		t.Fatalf("continuation without an engine: code=%d %q", code, line.String())
	}
}
