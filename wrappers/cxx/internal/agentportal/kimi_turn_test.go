package agentportal

import (
	"testing"
	"time"
)

func TestKimiTurnStateFollowsTheRootTurn(t *testing.T) {
	const id = "session_11111111-1111-4111-8111-111111111111"
	t0 := time.Unix(1_800_000_000, 0)
	var s kimiTurnState
	if s.known {
		t.Fatal("no evidence is unknown")
	}
	s = s.next(ActivityHook{NativeID: id, Event: "UserPromptSubmit"}, true, t0)
	if !s.known || s.idle {
		t.Fatalf("a prompt is busy: %+v", s)
	}
	for i, event := range []string{"TurnStarted", "PreToolUse", "PermissionRequest", "PermissionResult", "PostToolUse"} {
		s = s.next(ActivityHook{NativeID: id, Event: event}, false, t0.Add(time.Duration(i+1)*time.Second))
		if s.idle || !s.since.Equal(t0) {
			t.Fatalf("%s: %+v", event, s)
		}
	}
	s = s.next(ActivityHook{NativeID: id, Event: "Stop"}, false, t0.Add(time.Minute))
	if !s.idle || !s.since.Equal(t0.Add(time.Minute)) {
		t.Fatalf("Stop ends the turn: %+v", s)
	}
	// A repeated idle event keeps the boundary time.
	s = s.next(ActivityHook{NativeID: id, Event: "Interrupt"}, false, t0.Add(2*time.Minute))
	if !s.since.Equal(t0.Add(time.Minute)) {
		t.Fatal("idle time moved", s.since)
	}
	// An unknown event keeps the state; another native session starts unknown.
	if next := s.next(ActivityHook{NativeID: id, Event: "Notification"}, false, t0); next != s {
		t.Fatal("unknown event changed the state")
	}
	if next := s.next(ActivityHook{NativeID: "session_other", Event: "Notification"}, false, t0); next.known {
		t.Fatal("another session inherited the evidence")
	}
	for _, event := range []string{"StopFailure", "SessionEnd"} {
		busy := kimiTurnState{nativeID: id, known: true, since: t0}
		if next := busy.next(ActivityHook{NativeID: id, Event: event}, false, t0); !next.idle {
			t.Fatal(event, "is no turn boundary")
		}
	}
}
