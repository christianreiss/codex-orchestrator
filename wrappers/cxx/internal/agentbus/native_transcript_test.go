package agentbus

import (
	"context"
	"errors"
	"io"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"

	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/config"
)

func TestGrokResumeChecksDurableTranscriptBeforeStarting(t *testing.T) {
	const id = "11111111-1111-4111-8111-111111111111"
	root := t.TempDir()
	t.Setenv("GROK_HOME", root)
	old := startNativeCommand
	defer func() { startNativeCommand = old }()
	started := false
	startNativeCommand = func(*exec.Cmd) error { started = true; return errors.New("fixture start failure") }
	client := &relayClient{http: &http.Client{Transport: roundTripFunc(func(*http.Request) (*http.Response, error) {
		return &http.Response{StatusCode: 200, Header: make(http.Header), Body: io.NopCloser(strings.NewReader(`{}`))}, nil
	})}}
	delivery := &relayDelivery{Target: map[string]any{"engine": "grok", "cwd": root}}
	result := client.runNative(context.Background(), &config.Config{}, delivery, id, true)
	if started || result.Started || !result.MissingTranscript || !errors.Is(result.Err, errNativeTranscriptMissing) {
		t.Fatalf("absent transcript was not blocked: %+v started=%v", result, started)
	}
	path := filepath.Join(root, "sessions", "project", id, "summary.json")
	if err := os.MkdirAll(filepath.Dir(path), 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte(`{"id":"`+id+`"}`), 0600); err != nil {
		t.Fatal(err)
	}
	result = client.runNative(context.Background(), &config.Config{}, delivery, id, true)
	if !started || result.MissingTranscript {
		t.Fatalf("existing transcript misclassified: %+v started=%v", result, started)
	}
	if err := os.WriteFile(path, nil, 0600); err != nil {
		t.Fatal(err)
	}
	if err := checkNativeTranscript("grok", id); err == nil || errors.Is(err, errNativeTranscriptMissing) {
		t.Fatalf("corrupt transcript must not authorize fresh start: %v", err)
	}
}

const headlessUUID = "11111111-1111-4111-8111-111111111111"

func headlessNativeID(engine string) string {
	if engine == config.EngineKimi {
		return testKimiID
	}
	return headlessUUID
}

// headlessStores gives every engine an isolated session store that holds one
// resumable session.
func headlessStores(t *testing.T) {
	t.Helper()
	home := t.TempDir()
	t.Setenv("HOME", home)
	for key, dir := range map[string]string{"CODEX_HOME": ".codex", "CLAUDE_CONFIG_DIR": ".claude", "GROK_HOME": ".grok", "KIMI_CODE_HOME": ".kimi-code"} {
		t.Setenv(key, filepath.Join(home, dir))
	}
	for _, path := range []string{
		".codex/sessions/2026/12/12/rollout-2026-12-12T10-00-00-" + headlessUUID + ".jsonl",
		".claude/projects/-work/" + headlessUUID + ".jsonl",
		".grok/sessions/project/" + headlessUUID + "/summary.json",
		".kimi-code/sessions/project/" + testKimiID + "/agents/main/wire.jsonl",
	} {
		path = filepath.Join(home, path)
		if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(path, []byte("{}\n"), 0o600); err != nil {
			t.Fatal(err)
		}
	}
}
