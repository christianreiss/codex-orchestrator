package agentbus

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/sessionguard"
)

// Codex, Grok and Kimi housekeeping moves sessions under the exclusive
// maintenance lock and may move them back (a rollback). A delivery that
// looks meanwhile does not take the session for missing: it waits for the
// run, finds a session moved back, and is retried, never settled dead,
// while a run outlasts the wait or a journal waits for recovery.
func TestIdleEngineResumeDuringHousekeepingIsNotMissing(t *testing.T) {
	root := t.TempDir()
	t.Setenv("CODEX_HOME", root)
	defer func(wait time.Duration) { nativeSetAsideWait = wait }(nativeSetAsideWait)
	nativeSetAsideWait = 300 * time.Millisecond
	rollout := filepath.Join(root, headlessTranscript("codex"))

	run, err := sessionguard.Maintenance(root)
	if err != nil {
		t.Fatal(err)
	}
	_, err = holdNativeResume(context.Background(), "codex", headlessUUID)
	if !errors.Is(err, errNativeTranscriptInHousekeeping) || errors.Is(err, errNativeTranscriptMissing) {
		t.Fatalf("a run outlasting the wait: %v", err)
	}

	nativeSetAsideWait = 5 * time.Second
	go func() {
		time.Sleep(100 * time.Millisecond)
		// The run rolls back.
		if os.MkdirAll(filepath.Dir(rollout), 0o700) == nil {
			_ = os.WriteFile(rollout, []byte("{}\n"), 0o600)
		}
		_ = run.Release()
	}()
	release, err := holdNativeResume(context.Background(), "codex", headlessUUID)
	if err != nil {
		t.Fatalf("a session moved back: %v", err)
	}
	release()

	if err = os.Remove(rollout); err != nil {
		t.Fatal(err)
	}
	journal := filepath.Join(root, ".cxx-housekeeping", "journal.json")
	writeNativeSession(t, journal)
	if _, err = holdNativeResume(context.Background(), "codex", headlessUUID); !errors.Is(err, errNativeTranscriptInHousekeeping) {
		t.Fatalf("a journal waiting for recovery: %v", err)
	}
	if err = os.Remove(journal); err != nil {
		t.Fatal(err)
	}
	if _, err = holdNativeResume(context.Background(), "codex", headlessUUID); !errors.Is(err, errNativeTranscriptMissing) {
		t.Fatalf("a session really gone: %v", err)
	}
}
