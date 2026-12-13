package launchphase

import (
	"errors"
	"fmt"
	"testing"

	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/terminalui"
)

func TestPresentedErrors(t *testing.T) {
	base := errors.New("boom")
	if err := MarkPresented(base, true); err != base || ErrorWasPresented(err) {
		t.Fatal("a skipped boot card presented nothing")
	}
	err := fmt.Errorf("launch: %w", MarkPresented(base, false))
	if !ErrorWasPresented(err) || !errors.Is(err, base) || err.Error() != "launch: boom" {
		t.Fatalf("presented error: %v", err)
	}
	if MarkPresented(nil, false) != nil {
		t.Fatal("nil marked")
	}
}

func TestPortalAndHealth(t *testing.T) {
	if s, m := PortalExit(0, nil); s != "completed" || m != "Agent completed" {
		t.Fatal(s, m)
	}
	if s, m := PortalExit(3, nil); s != "failed" || m != "Agent exited with code 3" {
		t.Fatal(s, m)
	}
	if PortalInvocationKind(true) != "execute" || PortalInvocationKind(false) != "interactive" {
		t.Fatal("invocation kind")
	}
	dots := []terminalui.HealthDot{{Name: "api"}, {Name: "auth"}, {Name: "skills", Tone: terminalui.ToneOK}}
	MarkOfflineHealth(dots)
	if dots[0].Tone != terminalui.ToneWarn || dots[1].Tone != terminalui.ToneWarn || dots[2].Tone != terminalui.ToneOK {
		t.Fatalf("dots %+v", dots)
	}
	if ThemeFromConfig(nil) != "" {
		t.Fatal("theme")
	}
}
