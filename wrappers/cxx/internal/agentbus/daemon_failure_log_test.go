package agentbus

import (
	"bytes"
	"context"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
)

// A native process that exits 1 used to leave no trace: the daemon dropped its
// stderr and the caller only sees the exit status (feedback 1f49125e). The
// daemon log now carries the stderr tail and the engine's error event,
// redacted, while the caller's reply stays the fixed diagnostic.
func TestDaemonLogsNativeFailureEvidence(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("shell fixture")
	}
	original := daemonExecutable
	t.Cleanup(func() { daemonExecutable = original })
	dir := t.TempDir()
	script := filepath.Join(dir, "native-fixture")
	// Fixed fixture strings; the bearer value is a fake to prove redaction.
	body := "#!/bin/sh\ncat >/dev/null\n" +
		"echo 'Error: model not available' >&2\necho 'Authorization: Bearer abcdefghijklmnopqrstuvwxyz' >&2\n" +
		"echo '{\"type\":\"result\",\"subtype\":\"success\",\"is_error\":true,\"api_error_status\":401,\"result\":\"Invalid API key · Please run /login\"}'\n" +
		"exit 1\n"
	if err := os.WriteFile(script, []byte(body), 0700); err != nil {
		t.Fatal(err)
	}
	daemonExecutable = func() (string, error) { return script, nil }
	var log bytes.Buffer
	result := runDaemonOperationLogged(context.Background(), daemonOperation{ID: "op-1", Claim: newUUID(), Cwd: dir, Engine: "claude", Model: "claude-haiku-5-5", Prompt: "x", Title: "t"}, &log)
	if result.Status != "failed" || result.Reply != "Native process exited unsuccessfully; exit_status=1" {
		t.Fatalf("caller reply changed: %+v", result)
	}
	if advisorReplyLeaks := strings.Contains(result.Reply, "model not available"); advisorReplyLeaks {
		t.Fatal("native stderr reached the reply")
	}
	line := log.String()
	for _, want := range []string{"daemon operation op-1 (claude, model \"claude-haiku-5-5\")", "exit_status=1", "Error: model not available", "Invalid API key", "401"} {
		if !strings.Contains(line, want) {
			t.Fatalf("log %q lacks %q", line, want)
		}
	}
	if strings.Contains(line, "abcdefghijklmnopqrstuvwxyz") || strings.Count(line, "\n") != 1 {
		t.Fatalf("log not redacted to one line: %q", line)
	}
}

func TestDaemonLogsNothingOnSuccess(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("shell fixture")
	}
	original := daemonExecutable
	t.Cleanup(func() { daemonExecutable = original })
	dir := t.TempDir()
	script := filepath.Join(dir, "native-fixture")
	body := "#!/bin/sh\ncat >/dev/null\necho noise >&2\necho '{\"result\":\"ok\",\"session_id\":\"native-1\",\"subtype\":\"success\"}'\n"
	if err := os.WriteFile(script, []byte(body), 0700); err != nil {
		t.Fatal(err)
	}
	daemonExecutable = func() (string, error) { return script, nil }
	var log bytes.Buffer
	result := runDaemonOperationLogged(context.Background(), daemonOperation{ID: "op-2", Claim: newUUID(), Cwd: dir, Engine: "claude", Prompt: "x"}, &log)
	if result.Status != "completed" || log.Len() != 0 {
		t.Fatalf("result=%+v log=%q", result, log.String())
	}
}
