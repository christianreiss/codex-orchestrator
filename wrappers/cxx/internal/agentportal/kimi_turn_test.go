package agentportal

import (
	"encoding/json"
	"net/http/httptest"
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

// Kimi 2.11.0 names the root agent "main"; older releases mostly name none. Any other
// agent's hook leaves the root's activity, turn proof and idle point alone.
func TestKimiBrokerCountsOnlyTheRootAgent(t *testing.T) {
	const id = "session_11111111-1111-4111-8111-111111111111"
	for _, root := range []string{"", "main"} {
		t.Run("root "+root, func(t *testing.T) {
			b := claudeTurnBrokerFixture(t)
			b.session.Engine, b.nativeID = "kimi", id
			hook := func(event, agent string) ActivityObservation {
				t.Helper()
				w := httptest.NewRecorder()
				data, _ := json.Marshal(ActivityHook{NativeID: id, Event: event, AgentID: agent})
				b.activityHook(w, data)
				var a ActivityObservation
				if w.Code != 200 || json.Unmarshal(w.Body.Bytes(), &a) != nil {
					t.Fatalf("%s: %d %s", event, w.Code, w.Body)
				}
				return a
			}
			for _, step := range []struct {
				event, state, proof string
				idle                bool
			}{
				{"TurnStarted", "working", "active", false},
				{"PermissionRequest", "waiting", "active", false},
				{"PermissionResult", "working", "active", false},
				{"Interrupt", "idle", "idle", true},
				{"TurnStarted", "working", "active", false},
				{"Stop", "idle", "idle", true},
				{"TurnStarted", "working", "active", false},
				{"StopFailure", "idle", "idle", true},
			} {
				want := hook(step.event, root)
				if want.State != step.state || want.TurnProof.State != step.proof || b.kimiTurn.idle != step.idle {
					t.Fatalf("%s: %+v proof=%+v turn=%+v", step.event, want, want.TurnProof, b.kimiTurn)
				}
				turn, at := b.kimiTurn, b.hookActivityAt
				for _, event := range []string{"UserPromptSubmit", "TurnStarted", "PermissionRequest", "PermissionResult", "Interrupt", "Stop", "StopFailure"} {
					got := hook(event, "agent-0")
					if got.State != want.State || *got.TurnProof != *want.TurnProof || b.kimiTurn != turn || !b.hookActivityAt.Equal(at) {
						t.Fatalf("subagent %s after root %s: %+v proof=%+v turn=%+v", event, step.event, got, got.TurnProof, b.kimiTurn)
					}
				}
			}
		})
	}
}
