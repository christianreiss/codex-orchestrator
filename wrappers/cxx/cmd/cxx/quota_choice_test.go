package main

import (
	"io"
	"reflect"
	"testing"
	"time"

	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/quotaadvice"
)

func TestQuotaSwitchDispatchesOnceWithFreshArguments(t *testing.T) {
	calls := []string{}
	code := dispatchChoice("codex", []string{"resume", "session-id"}, io.Discard, io.Discard, func(engine string, args []string, s *quotaadvice.Session) int {
		calls = append(calls, engine)
		if len(calls) == 1 {
			s.Request = "claude"
			return 0
		}
		if !s.Selected || !reflect.DeepEqual(args, []string{"run"}) {
			t.Fatal("forwarded resume/options or lost selection guard")
		}
		s.Started = true
		s.Request = "codex" // A target cannot trigger a switch loop.
		return 42
	})
	if code != 42 || !reflect.DeepEqual(calls, []string{"codex", "claude"}) {
		t.Fatalf("%d %+v", code, calls)
	}
}
func TestFailedSourceCleanupCannotSwitch(t *testing.T) {
	calls := 0
	code := dispatchChoice("claude", []string{"run"}, io.Discard, io.Discard, func(_ string, _ []string, s *quotaadvice.Session) int { calls++; s.Request = "codex"; return 1 })
	if code != 1 || calls != 1 {
		t.Fatal("switch survived failed cleanup")
	}
}

func TestFreshDispatchFromAndToEveryOtherEngine(t *testing.T) {
	engines := []string{"codex", "claude", "grok", "kimi"}
	for _, original := range engines {
		for _, target := range engines {
			if original == target {
				continue
			}
			t.Run(original+"_to_"+target, func(t *testing.T) {
				var calls []string
				code := dispatchChoice(original, []string{"resume", "old-id"}, io.Discard, io.Discard, func(engine string, args []string, s *quotaadvice.Session) int {
					calls = append(calls, engine)
					if !s.Selected {
						s.Request = target
						return 0
					}
					if !reflect.DeepEqual(args, []string{"run"}) {
						t.Fatalf("target arguments: %v", args)
					}
					s.Started = true
					return 17
				})
				if code != 17 || !reflect.DeepEqual(calls, []string{original, target}) {
					t.Fatalf("exit %d, calls %v", code, calls)
				}
			})
		}
	}
}

func TestFailedChoiceClearsOnlyTheRequestingAlias(t *testing.T) {
	t.Setenv("HOME", t.TempDir())
	const instance = "https://quota.example.test"
	now := time.Now()
	engines := []string{"codex", "claude", "grok", "kimi"}
	for _, engine := range engines {
		path, err := quotaadvice.StatePath(instance, engine)
		if err != nil {
			t.Fatal(err)
		}
		if err := quotaadvice.SaveChoice(path, instance, engine, "kimi", now); err != nil {
			t.Fatal(err)
		}
	}
	code := dispatchChoice("grok", []string{"run"}, io.Discard, io.Discard, func(_ string, _ []string, s *quotaadvice.Session) int {
		s.Instance, s.DecisionApplied = instance, true
		return 1
	})
	if code != 1 {
		t.Fatalf("failure masked: %d", code)
	}
	for _, engine := range engines {
		path, _ := quotaadvice.StatePath(instance, engine)
		if saved := quotaadvice.LoadChoice(path, instance, engine, now); (saved != nil) != (engine != "grok") {
			t.Fatalf("wrong daily choice after cgx failure: %s = %+v", engine, saved)
		}
	}
}
