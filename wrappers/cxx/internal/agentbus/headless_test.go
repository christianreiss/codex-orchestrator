//go:build !windows

package agentbus

import (
	"context"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/config"
)

// headlessScript is an executable stand-in for the wrapper.
func headlessScript(t *testing.T, body string) string {
	t.Helper()
	path := filepath.Join(t.TempDir(), "cli")
	if err := os.WriteFile(path, []byte("#!/bin/sh\n"+body), 0o700); err != nil {
		t.Fatal(err)
	}
	return path
}

func shortHeadlessGrace(t *testing.T) {
	old := headlessGrace
	headlessGrace = 300 * time.Millisecond
	t.Cleanup(func() { headlessGrace = old })
}

func TestDaemonRefusesAnAbsentTranscriptForEveryEngine(t *testing.T) {
	old := daemonExecutable
	t.Cleanup(func() { daemonExecutable = old })
	for _, engine := range []string{config.EngineCodex, config.EngineClaude, config.EngineGrok, config.EngineKimi} {
		t.Run(engine, func(t *testing.T) {
			headlessStores(t)
			marker := filepath.Join(t.TempDir(), "started")
			daemonExecutable = func() (string, error) { return headlessScript(t, ": > '"+marker+"'\n"), nil }
			absent := strings.Replace(headlessNativeID(engine), "11111111-", "99999999-", 1)
			result := runDaemonOperation(context.Background(), daemonOperation{ID: "op", Claim: "claim", Engine: engine, Cwd: t.TempDir(), Prompt: "x", Upstream: absent})
			if _, err := os.Stat(marker); err == nil || result.Status != "failed" || result.Reply != errNativeTranscriptMissing.Error() {
				t.Fatalf("started=%v %+v", err == nil, result)
			}
		})
	}
}

// A command the engine left running keeps the output pipe open. The finished
// answer must not wait for it, or fail because of it.
func TestHeadlessResultDoesNotDependOnLeftoverProcesses(t *testing.T) {
	shortHeadlessGrace(t)
	script := headlessScript(t, `sleep 300 &
printf '%s' '{"result":"done","session_id":"s"}'
`)
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	result := headlessRun{Engine: config.EngineClaude, Prompt: "x", Dir: t.TempDir(), Executable: script}.run(ctx)
	if result.Err != nil || result.Reply != "done" || result.NativeID != "s" {
		t.Fatalf("%+v", result)
	}
}

func TestStoppedHeadlessRunTakesItsWholeProcessGroupDown(t *testing.T) {
	shortHeadlessGrace(t)
	old := daemonExecutable
	t.Cleanup(func() { daemonExecutable = old })
	dir := t.TempDir()
	script := headlessScript(t, `(trap '' TERM; echo $(exec sh -c 'echo $PPID') > "`+dir+`/child.tmp"; mv "`+dir+`/child.tmp" "`+dir+`/child"; while :; do sleep 0.05; done) &
trap 'exit 0' TERM
while :; do sleep 0.05; done
`)
	daemonExecutable = func() (string, error) { return script, nil }
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan daemonResult, 1)
	go func() {
		done <- runDaemonOperation(ctx, daemonOperation{ID: "op", Claim: "claim", Engine: config.EngineCodex, Cwd: dir, Prompt: "x"})
	}()
	var child string
	for deadline := time.Now().Add(5 * time.Second); child == "" && time.Now().Before(deadline); time.Sleep(10 * time.Millisecond) {
		raw, _ := os.ReadFile(filepath.Join(dir, "child"))
		child = strings.TrimSpace(string(raw))
	}
	cancel()
	select {
	case result := <-done:
		if result.Status != "stopped" {
			t.Fatalf("%+v", result)
		}
	case <-time.After(10 * time.Second):
		t.Fatal("the stopped operation did not end")
	}
	for deadline := time.Now().Add(2 * time.Second); ; time.Sleep(10 * time.Millisecond) {
		if exec.Command("kill", "-0", child).Run() != nil {
			return
		}
		if time.Now().After(deadline) {
			t.Fatal("a descendant outlived the stopped operation")
		}
	}
}

func TestParseClaudeOutputReadsTheLastResultOfAStream(t *testing.T) {
	stream := `{"type":"system"}` + "\n" + `{"type":"rate_limit_event"}` + "\n" + `{"type":"result","subtype":"success","is_error":false,"result":"ok","session_id":"sid"}` + "\n"
	if reply, id := parseClaudeOutput([]byte(stream)); reply != "ok" || id != "sid" {
		t.Fatalf("stream: %q %q", reply, id)
	}
	failed := `{"type":"system"}` + "\n" + `{"type":"result","subtype":"success","is_error":true,"result":"API Error","session_id":"sid"}` + "\n"
	if reply, id := parseClaudeOutput([]byte(failed)); reply != "" || id != "" {
		t.Fatalf("error result accepted: %q %q", reply, id)
	}
	if reply, _ := parseClaudeOutput([]byte(`{"result":"one","session_id":"s"}`)); reply != "one" {
		t.Fatalf("single object: %q", reply)
	}
}
