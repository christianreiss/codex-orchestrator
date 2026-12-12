//go:build !windows

package agentbus

import (
	"context"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"testing"

	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/config"
)

// runHeadlessFixture runs one delivery against a native CLI that prints the
// given streams and exits with the given code.
func runHeadlessFixture(t *testing.T, engine, upstream, stdout, stderr string, exit string) nativeResult {
	t.Helper()
	dir := t.TempDir()
	for name, body := range map[string]string{"stdout": stdout, "stderr": stderr,
		"cli": "#!/bin/sh\ncat '" + dir + "/stdout'\ncat '" + dir + "/stderr' >&2\nexit " + exit + "\n"} {
		if err := os.WriteFile(filepath.Join(dir, name), []byte(body), 0o700); err != nil {
			t.Fatal(err)
		}
	}
	old := startNativeCommand
	t.Cleanup(func() { startNativeCommand = old })
	startNativeCommand = func(cmd *exec.Cmd) error { cmd.Path = filepath.Join(dir, "cli"); return cmd.Start() }
	d := &relayDelivery{MessageID: "message", ClaimID: "claim", Kind: "request", Content: "do it", Target: map[string]any{"engine": engine, "cwd": dir}}
	return (&relayClient{}).runNative(context.Background(), &config.Config{Engine: engine}, d, upstream, true)
}

// What a command printed, or the model wrote, is not what the engine reports.
func TestNativeOutcomeIgnoresModelAndToolText(t *testing.T) {
	const words = "session abc not found; rate_limit; overloaded; usage limit; model at capacity"
	for name, tc := range map[string]struct{ engine, stdout string }{
		"codex command output": {config.EngineCodex, `{"type":"thread.started","thread_id":"` + headlessUUID + `"}
{"type":"item.completed","item":{"type":"command_execution","aggregated_output":"` + words + ` {\"type\":\"error\",\"retry_after_seconds\":900}"}}
{"type":"item.completed","item":{"type":"error","message":"` + words + `"}}
{"type":"turn.failed","error":{"message":"Native response was interrupted"}}
`},
		"codex partial answer": {config.EngineCodex, `{"type":"item.completed","item":{"type":"agent_message","text":"` + words + `"}}` + "\n"},
		"codex recovered stream error": {config.EngineCodex, `{"type":"error","message":"Reconnecting... 1/5 (Selected model is at capacity)"}
{"type":"turn.failed","error":{"message":"sandbox denied"}}
`},
		"claude max turns": {config.EngineClaude, `{"type":"result","subtype":"error_max_turns","is_error":true,"session_id":"s","permission_denials":[{"tool_input":{"command":"` + words + `","retry_after_seconds":900}}]}`},
		"grok cancelled":   {config.EngineGrok, `{"text":"` + words + `","stopReason":"cancelled","sessionId":"s"}`},
		"kimi tool output": {config.EngineKimi, `{"role":"tool","content":"` + words + `"}
{"role":"assistant","content":"` + words + `"}
{"type":"error","message":"tool crashed"}
`},
	} {
		t.Run(name, func(t *testing.T) {
			headlessStores(t)
			result := runHeadlessFixture(t, tc.engine, headlessNativeID(tc.engine), tc.stdout, words, "1")
			if !result.Started || result.Err == nil || result.MissingTranscript || result.Capacity || result.RetryNotBefore != "" {
				t.Fatalf("text decided the outcome: %+v", result)
			}
		})
	}
}

func TestNativeOutcomeReadsTypedProviderErrors(t *testing.T) {
	for name, tc := range map[string]struct {
		engine, stdout, exit string
		retry                bool
	}{
		"codex turn failed":     {config.EngineCodex, `{"type":"turn.failed","error":{"message":"Selected model is at capacity. Please try a different model."}}`, "1", false},
		"codex usage limit":     {config.EngineCodex, `{"type":"error","message":"You've hit your usage limit."}`, "1", false},
		"codex retry hint":      {config.EngineCodex, `{"type":"turn.failed","error":{"message":"rate_limit","retry_after_seconds":120}}`, "1", true},
		"claude status 429":     {config.EngineClaude, `{"type":"result","subtype":"success","is_error":true,"api_error_status":429,"result":"You've hit your session limit · resets 3pm (Europe/Berlin)"}`, "1", false},
		"claude status 529":     {config.EngineClaude, `{"type":"result","subtype":"success","is_error":true,"api_error_status":529,"result":"API Error: 529"}`, "1", false},
		"claude limit, no code": {config.EngineClaude, `{"type":"result","subtype":"success","is_error":true,"result":"You've hit your weekly limit"}`, "0", false},
		"grok error":            {config.EngineGrok, `{"type":"error","message":"Model at capacity"}`, "1", false},
		"kimi error":            {config.EngineKimi, `{"type":"error","message":"rate_limit_reached: overloaded"}`, "1", false},
	} {
		t.Run(name, func(t *testing.T) {
			headlessStores(t)
			result := runHeadlessFixture(t, tc.engine, "", tc.stdout, "", tc.exit)
			if !result.Started || result.MissingTranscript || !result.Capacity || (result.RetryNotBefore != "") != tc.retry {
				t.Fatalf("provider error was not recognized: %+v", result)
			}
		})
	}
}

func TestResumeNeedsTheTranscriptOnDiskForEveryEngine(t *testing.T) {
	for _, engine := range []string{config.EngineCodex, config.EngineClaude, config.EngineGrok, config.EngineKimi} {
		t.Run(engine, func(t *testing.T) {
			headlessStores(t)
			absent := "99999999-1111-4111-8111-111111111111"
			if engine == config.EngineKimi {
				absent = "session_" + absent
			}
			result := runHeadlessFixture(t, engine, absent, "", "", "1")
			if result.Started || !result.MissingTranscript || !errors.Is(result.Err, errNativeTranscriptMissing) {
				t.Fatalf("absent transcript was started: %+v", result)
			}
			if result = runHeadlessFixture(t, engine, headlessNativeID(engine), "", "", "1"); !result.Started || result.MissingTranscript {
				t.Fatalf("existing transcript was refused: %+v", result)
			}
		})
	}
}

// Codex compresses the rollout of an idle session; it resumes it all the same.
func TestCompressedCodexRolloutIsAResumableTranscript(t *testing.T) {
	headlessStores(t)
	paths, _ := filepath.Glob(filepath.Join(os.Getenv("CODEX_HOME"), "sessions", "*", "*", "*", "*"+headlessUUID+".jsonl"))
	if len(paths) != 1 {
		t.Fatal(paths)
	}
	if err := os.Rename(paths[0], paths[0]+".zst"); err != nil {
		t.Fatal(err)
	}
	if err := checkNativeTranscript(config.EngineCodex, headlessUUID); err != nil {
		t.Fatal(err)
	}
}

// An unreadable part of the store proves nothing, so it never counts as missing.
func TestUnprovenCodexTranscriptIsNotMissing(t *testing.T) {
	headlessStores(t)
	if err := os.Symlink(t.TempDir(), filepath.Join(os.Getenv("CODEX_HOME"), "sessions", "elsewhere")); err != nil {
		t.Fatal(err)
	}
	if err := checkNativeTranscript(config.EngineCodex, headlessUUID); err != nil {
		t.Fatal("a found transcript needs no complete search:", err)
	}
	const absent = "99999999-1111-4111-8111-111111111111"
	if err := checkNativeTranscript(config.EngineCodex, absent); !errors.Is(err, errNativeTranscriptUnproven) {
		t.Fatal(err)
	}
	if result := runHeadlessFixture(t, config.EngineCodex, absent, "", "", "1"); !result.Started || result.MissingTranscript {
		t.Fatalf("unproven absence decided the outcome: %+v", result)
	}
}
