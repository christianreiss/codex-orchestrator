package agentbus

import (
	"bytes"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
	"unicode/utf8"

	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/config"
)

func jsonLines(t *testing.T, records ...any) string {
	t.Helper()
	var b strings.Builder
	for _, record := range records {
		if text, ok := record.(string); ok {
			b.WriteString(text + "\n")
			continue
		}
		raw, err := json.Marshal(record)
		if err != nil {
			t.Fatal(err)
		}
		b.Write(append(raw, '\n'))
	}
	return b.String()
}

type obj = map[string]any

func claudeFixture(t *testing.T) string {
	return jsonLines(t,
		obj{"type": "custom-title", "customTitle": "t", "sessionId": headlessUUID},
		obj{"type": "user", "cwd": "/work/one", "message": obj{"role": "user", "content": "Fix the build <system-reminder>harness noise</system-reminder>"}},
		obj{"type": "user", "isMeta": true, "cwd": "/work/one", "message": obj{"role": "user", "content": "<local-command-caveat>meta</local-command-caveat>"}},
		obj{"type": "assistant", "cwd": "/work/one", "message": obj{"role": "assistant", "content": []any{obj{"type": "thinking", "thinking": "private chain"}}}},
		obj{"type": "assistant", "cwd": "/work/one", "message": obj{"role": "assistant", "content": []any{obj{"type": "text", "text": "Running the tests."}}}},
		obj{"type": "assistant", "cwd": "/work/two", "message": obj{"role": "assistant", "content": []any{obj{"type": "tool_use", "id": "t1", "name": "Bash", "input": obj{"command": "go test ./..."}}}}},
		obj{"type": "user", "cwd": "/work/two", "message": obj{"role": "user", "content": []any{obj{"type": "tool_result", "tool_use_id": "t1", "is_error": true, "content": "FAIL pkg"}}}},
		obj{"type": "user", "cwd": "/work/two", "message": obj{"role": "user", "content": []any{obj{"type": "tool_result", "tool_use_id": "t2", "content": []any{obj{"type": "text", "text": "listing"}, obj{"type": "image", "source": obj{"data": "AAAA"}}, obj{"type": "tool_reference", "tool_name": "x"}}}}}},
		obj{"type": "api-request-blob", "message": obj{"role": "user", "content": []any{obj{"type": "text", "text": "duplicate blob"}}}},
		obj{"type": "attachment", "cwd": "/work/two", "attachment": obj{"content": "CLAUDE.md body"}},
		obj{"type": "user", "isSidechain": true, "message": obj{"role": "user", "content": "subagent noise"}},
		obj{"type": "system", "subtype": "compact_boundary", "content": "Conversation compacted"},
		obj{"type": "user", "isCompactSummary": true, "message": obj{"role": "user", "content": "Summary of earlier work"}},
		`{"type":"assistant","message":{"role":"assistant","content":[{"type":"text","text":"cut mid-wri`,
	)
}

func codexFixture(t *testing.T) string {
	return jsonLines(t,
		obj{"timestamp": "t", "type": "session_meta", "payload": obj{"id": headlessUUID, "cwd": "/repo/main"}},
		obj{"type": "response_item", "payload": obj{"type": "message", "role": "developer", "content": []any{obj{"type": "input_text", "text": "developer prompt"}}}},
		obj{"type": "response_item", "payload": obj{"type": "message", "role": "user", "content": []any{obj{"type": "input_text", "text": "<environment_context>\n<cwd>/repo</cwd>\n</environment_context>"}}}},
		obj{"type": "turn_context", "payload": obj{"cwd": "/repo/wt", "model": "gpt-x", "effort": "high"}},
		obj{"type": "response_item", "payload": obj{"type": "message", "role": "user", "content": []any{obj{"type": "input_text", "text": "Why does CI fail?"}}}},
		obj{"type": "event_msg", "payload": obj{"type": "user_message", "message": "Why does CI fail?"}},
		obj{"type": "response_item", "payload": obj{"type": "reasoning", "summary": []any{obj{"type": "summary_text", "text": "private"}}}},
		obj{"type": "response_item", "payload": obj{"type": "function_call", "name": "shell", "arguments": `{"command":["go","vet"]}`, "call_id": "c1"}},
		obj{"type": "response_item", "payload": obj{"type": "function_call_output", "call_id": "c1", "output": "vet: ok"}},
		obj{"type": "response_item", "payload": obj{"type": "custom_tool_call", "name": "apply_patch", "input": "*** Begin Patch", "call_id": "c2"}},
		obj{"type": "response_item", "payload": obj{"type": "custom_tool_call_output", "call_id": "c2", "output": obj{"output": "Done"}}},
		obj{"type": "response_item", "payload": obj{"type": "message", "role": "assistant", "content": []any{obj{"type": "output_text", "text": "It was a vet error."}}}},
		obj{"type": "event_msg", "payload": obj{"type": "agent_message", "message": "It was a vet error."}},
		obj{"type": "compacted", "payload": obj{"message": "earlier summary"}},
	)
}

// Kimi's wire.jsonl and Grok's transcript are not pinned by a real file on
// any test host; these fixtures exercise the best-effort reader only.
func kimiFixture(t *testing.T) string {
	return jsonLines(t,
		obj{"type": "metadata", "protocol_version": "1"},
		obj{"timestamp": 1, "message": obj{"type": "TurnBegin", "payload": obj{"user_input": "Refactor the parser"}}},
		obj{"timestamp": 2, "message": obj{"type": "StepBegin", "payload": obj{"n": 1}}},
		obj{"timestamp": 3, "message": obj{"type": "ContentPart", "payload": obj{"type": "think", "think": "private"}}},
		obj{"timestamp": 4, "message": obj{"type": "ContentPart", "payload": obj{"type": "text", "text": "Reading "}}},
		obj{"timestamp": 5, "message": obj{"type": "ContentPart", "payload": obj{"type": "text", "text": "the file."}}},
		obj{"timestamp": 6, "message": obj{"type": "ToolCall", "payload": obj{"type": "function", "id": "k1", "function": obj{"name": "ReadFile", "arguments": `{"path":`}}}},
		obj{"timestamp": 7, "message": obj{"type": "ToolCallPart", "payload": obj{"arguments_part": `"a.go"}`}}},
		obj{"timestamp": 8, "message": obj{"type": "ToolResult", "payload": obj{"tool_call_id": "k1", "return_value": obj{"is_error": false, "output": "package a"}}}},
		obj{"timestamp": 9, "message": obj{"type": "StatusUpdate", "payload": obj{"context_usage": 0.1}}},
	)
}

func grokFixture(t *testing.T) string {
	return jsonLines(t,
		obj{"role": "system", "content": "system prompt"},
		obj{"role": "user", "content": "Explain the failure", "cwd": "/grok/work"},
		obj{"role": "assistant", "content": "Calling a tool.", "tool_calls": []any{obj{"id": "g1", "type": "function", "function": obj{"name": "run", "arguments": `{"cmd":"ls"}`}}}},
		obj{"role": "tool", "tool_call_id": "g1", "content": "a.go b.go"},
		obj{"kind": "unrelated-bookkeeping"},
	)
}

func labels(entries []transcriptEntry) []string {
	out := make([]string, len(entries))
	for i, entry := range entries {
		out[i] = entry.label + ": " + entry.text
	}
	return out
}

func TestTranscriptFormats(t *testing.T) {
	for _, tc := range []struct {
		engine, path, body, format, cwd string
		want                            []string
		skipped                         int
	}{
		{
			engine: config.EngineClaude, path: "x.jsonl", body: claudeFixture(t), format: "claude-jsonl", cwd: "/work/two",
			want: []string{
				"user: Fix the build", "assistant: Running the tests.", `tool call Bash: {"command":"go test ./..."}`,
				"tool result (error): FAIL pkg", "tool result: listing\n[image omitted]", "event: conversation compacted here",
				"summary: Summary of earlier work",
			},
		},
		{
			engine: config.EngineCodex, path: "x.jsonl", body: codexFixture(t), format: "codex-rollout", cwd: "/repo/wt",
			want: []string{
				"user: Why does CI fail?", `tool call shell: {"command":["go","vet"]}`, "tool result: vet: ok",
				"tool call apply_patch: *** Begin Patch", "tool result: Done", "assistant: It was a vet error.", "summary: earlier summary",
			},
		},
		{
			engine: config.EngineKimi, path: "wire.jsonl", body: kimiFixture(t), format: "generic-jsonl (best effort)",
			want:    []string{"user: Refactor the parser", "assistant: Reading the file.", `tool call ReadFile: {"path":"a.go"}`, "tool result: package a"},
			skipped: 3, // metadata, StepBegin, StatusUpdate
		},
		{
			engine: config.EngineGrok, path: "messages.jsonl", body: grokFixture(t), format: "generic-jsonl (best effort)", cwd: "/grok/work",
			want:    []string{"user: Explain the failure", "assistant: Calling a tool.", `tool call run: {"cmd":"ls"}`, "tool result: a.go b.go"},
			skipped: 2, // the system prompt and the bookkeeping record
		},
		{
			engine: config.EngineGrok, path: "log.jsonl", body: "plain text one\nplain text two\n", format: "raw lines (format not understood)",
			want: []string{"raw: plain text one", "raw: plain text two"},
		},
	} {
		t.Run(tc.engine+" "+tc.format, func(t *testing.T) {
			got := parseTranscript(tc.engine, tc.path, []byte(tc.body))
			if got.format != tc.format || got.cwd != tc.cwd || got.skipped != tc.skipped || strings.Join(labels(got.entries), "\n|") != strings.Join(tc.want, "\n|") {
				t.Fatalf("format=%q cwd=%q skipped=%d entries:\n%s", got.format, got.cwd, got.skipped, strings.Join(labels(got.entries), "\n"))
			}
		})
	}
}

func TestCodexEventMessagesOnlyWithoutResponseMessages(t *testing.T) {
	body := jsonLines(t,
		obj{"type": "event_msg", "payload": obj{"type": "user_message", "message": "old rollout question"}},
		obj{"type": "event_msg", "payload": obj{"type": "agent_message", "message": "old rollout answer"}},
	)
	got := parseCodexRollout(bytes.Split([]byte(body), []byte("\n")))
	if strings.Join(labels(got.entries), "|") != "user: old rollout question|assistant: old rollout answer" {
		t.Fatal(labels(got.entries))
	}
}

// Each engine's transcript is found in its own store from the native id.
func TestNativeTranscriptPathPerEngine(t *testing.T) {
	headlessStores(t)
	home, _ := os.UserHomeDir()
	grokDir := filepath.Join(home, ".grok", "sessions", "project", headlessUUID)
	for name, size := range map[string]int{"messages.jsonl": 10, "small.jsonl": 2, "big.json": 99, "nested/deeper/events.jsonl": 50} {
		path := filepath.Join(grokDir, filepath.FromSlash(name))
		if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(path, []byte(strings.Repeat("x", size)), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	for engine, want := range map[string]string{
		config.EngineClaude: filepath.Join(home, ".claude", filepath.FromSlash(headlessTranscript(config.EngineClaude))),
		config.EngineCodex:  filepath.Join(home, ".codex", filepath.FromSlash(headlessTranscript(config.EngineCodex))),
		config.EngineKimi:   filepath.Join(home, ".kimi-code", filepath.FromSlash(headlessTranscript(config.EngineKimi))),
		// The largest JSONL wins over a larger JSON and over summary.json.
		config.EngineGrok: filepath.Join(grokDir, "nested", "deeper", "events.jsonl"),
	} {
		got, err := nativeTranscriptPath(engine, headlessNativeID(engine))
		if err != nil || got != want {
			t.Fatalf("%s: %q %v, want %q", engine, got, err, want)
		}
	}
	// A symlinked session store is followed, as checkCodexTranscript does.
	linked := filepath.Join(t.TempDir(), "store")
	if err := os.Rename(filepath.Join(home, ".codex", "sessions"), linked); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(linked, filepath.Join(home, ".codex", "sessions")); err != nil {
		t.Fatal(err)
	}
	if got, err := nativeTranscriptPath(config.EngineCodex, headlessUUID); err != nil || !strings.HasPrefix(got, linked) {
		t.Fatalf("symlinked store: %q %v", got, err)
	}
	if _, err := nativeTranscriptPath(config.EngineCodex, "33333333-3333-4333-8333-333333333333"); err == nil || err.Error() != "no transcript found" {
		t.Fatal(err)
	}
	zst := filepath.Join(home, ".codex", "sessions", "2026", "12", "12", "rollout-x-22222222-2222-4222-8222-222222222222.jsonl.zst")
	if err := os.WriteFile(zst, []byte("z"), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := nativeTranscriptPath(config.EngineCodex, "22222222-2222-4222-8222-222222222222"); err == nil || !strings.Contains(err.Error(), "compressed") {
		t.Fatal(err)
	}
}

func TestTranscriptBundleKeepsNewestEntriesWithinTheLimit(t *testing.T) {
	excerpt := transcriptExcerpt{format: "claude-jsonl", partial: true, skipped: 2}
	for i := 0; i < 400; i++ {
		excerpt.entries = append(excerpt.entries, transcriptEntry{"tool result", strings.Repeat("é", 3000) + " tail"})
		excerpt.entries = append(excerpt.entries, transcriptEntry{"user", "question " + string(rune('a'+i%26))})
	}
	excerpt.entries = append(excerpt.entries, transcriptEntry{"assistant", "final answer with sk-" + "codex-" + strings.Repeat("0f", 20)})
	bundle := string(renderTranscriptBundle("claude", headlessUUID, "/work", excerpt, time.Date(2026, 12, 20, 10, 0, 0, 0, time.FixedZone("x", 3600))))
	if len(bundle) > transcriptBundleLimit || !utf8.ValidString(bundle) {
		t.Fatalf("bundle is %d bytes, valid UTF-8 %v", len(bundle), utf8.ValidString(bundle))
	}
	for _, want := range []string{
		"engine: claude\n", "native_session_id: " + headlessUUID + "\n", "cwd: /work\n", "generated_at: 2026-12-20T09:00:00Z\n",
		"older entries were cut to stay within 200 KB", "only the last 32 MiB", "2 records were skipped",
		"[assistant]\nfinal answer with [REDACTED]\n", "bytes cut]",
	} {
		if !strings.Contains(bundle, want) {
			t.Fatalf("bundle lacks %q:\n%s", want, bundle[:2000])
		}
	}
	if !strings.HasSuffix(bundle, "[assistant]\nfinal answer with [REDACTED]\n\n") {
		t.Fatal("newest entry is not last")
	}
	if strings.Contains(bundle, " tail") {
		t.Fatal("tool result was not cut to 2 KB")
	}
}

func TestRedactClipRedactsAcrossTheCut(t *testing.T) {
	secret := "sk-" + "codex-" + strings.Repeat("9a", 24)
	text := strings.Repeat("x", transcriptItemLimit-10) + " " + secret + " " + strings.Repeat("y", 20000)
	got := redactClip(text, transcriptItemLimit)
	if strings.Contains(got, "sk-codex") || strings.Contains(got, "9a9a") || !strings.Contains(got, "bytes cut]") {
		t.Fatalf("secret straddling the cut leaked: %q", got[len(got)-80:])
	}
	if short := redactClip("short", transcriptItemLimit); short != "short" {
		t.Fatal(short)
	}
}
