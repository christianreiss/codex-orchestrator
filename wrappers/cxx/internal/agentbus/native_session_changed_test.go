package agentbus

import (
	"context"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"

	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/config"
)

// nativeResumeFixture is a native fixture that prints one engine's result for the
// session id given, whatever it was asked to resume.
func nativeResumeFixture(t *testing.T, engine, id string) string {
	t.Helper()
	body := map[string]string{
		config.EngineCodex:  `{"type":"thread.started","thread_id":"` + id + `"}` + "\n" + `{"type":"item.completed","item":{"type":"agent_message","text":"hello"}}`,
		config.EngineClaude: `{"result":"hello","session_id":"` + id + `","subtype":"success"}`,
		config.EngineGrok:   `{"text":"hello","sessionId":"` + id + `","stopReason":"end_turn"}`,
		config.EngineKimi:   `{"role":"assistant","content":"hello"}` + "\n" + `{"role":"meta","type":"session.resume_hint","session_id":"` + id + `"}`,
	}[engine]
	script := filepath.Join(t.TempDir(), "native-fixture")
	// Fixed fixture strings contain no shell metacharacters or credentials.
	if err := os.WriteFile(script, []byte("#!/bin/sh\ncat >/dev/null\ncat <<'RESULT'\n"+body+"\nRESULT\n"), 0o700); err != nil {
		t.Fatal(err)
	}
	return script
}

// A resume that comes back from another native session started a new
// conversation without the history. The worker settles the work dead
// (native_transcript_missing, which needs the operator for a fresh start)
// and never reports the new id; the daemon fails the operation without it.
// The same id, in any letter case, is an ordinary resume.
func TestResumeAnsweredFromAnotherSessionIsRefused(t *testing.T) {
	oldStart, oldExecutable := startNativeCommand, daemonExecutable
	t.Cleanup(func() { startNativeCommand, daemonExecutable = oldStart, oldExecutable })
	other := map[bool]string{true: "session_99999999-9999-4999-8999-999999999999", false: "99999999-9999-4999-8999-999999999999"}
	for _, engine := range []string{config.EngineCodex, config.EngineClaude, config.EngineGrok, config.EngineKimi} {
		t.Run(engine, func(t *testing.T) {
			headlessStores(t)
			upstream := headlessNativeID(engine)
			upper := strings.Replace(strings.ToUpper(upstream), "SESSION_", "session_", 1)
			for _, answered := range []string{other[engine == config.EngineKimi], upper, upstream} {
				changed := !strings.EqualFold(answered, upstream)
				script := nativeResumeFixture(t, engine, answered)
				startNativeCommand = func(cmd *exec.Cmd) error { cmd.Path = script; return cmd.Start() }
				daemonExecutable = func() (string, error) { return script, nil }

				d := &relayDelivery{MessageID: "message", ClaimID: "claim", Kind: "request", Content: "do it",
					Target: map[string]any{"engine": engine, "cwd": t.TempDir(), "address": "agent:target"}}
				worker := (&relayClient{}).runNative(context.Background(), &config.Config{Engine: engine}, d, upstream, true)
				if changed {
					if !worker.MissingTranscript || !errors.Is(worker.Err, errNativeTranscriptMissing) || worker.UpstreamSessionID != "" || worker.Reply != "" {
						t.Fatalf("worker accepted session %s for %s: %+v", answered, upstream, worker)
					}
				} else if worker.Err != nil || worker.MissingTranscript || worker.Reply != "hello" || !strings.EqualFold(worker.UpstreamSessionID, upstream) {
					t.Fatalf("worker refused its own session %s: %+v", answered, worker)
				}

				daemon := runDaemonOperation(context.Background(), daemonOperation{ID: newUUID(), Claim: newUUID(), Cwd: t.TempDir(), Engine: engine, Prompt: "hello", Title: "test", Upstream: upstream})
				if changed && (daemon.Status != "failed" || daemon.Upstream != "") {
					t.Fatalf("daemon accepted session %s for %s: %+v", answered, upstream, daemon)
				}
				if !changed && daemon.Status != "completed" {
					t.Fatalf("daemon refused its own session %s: %+v", answered, daemon)
				}
			}
		})
	}
}
