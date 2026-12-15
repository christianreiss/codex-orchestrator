package plannotice

import (
	"crypto/sha256"
	"encoding/hex"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func isolate(t *testing.T) { t.Helper(); t.Setenv("HOME", t.TempDir()); t.Setenv("CODEX_HOME", "") }

func digest(value string) string {
	sum := sha256.Sum256([]byte(value))
	return hex.EncodeToString(sum[:])
}

func consume(t *testing.T, engine, session string) *Notice {
	t.Helper()
	delivery, err := Prepare(engine, session)
	if err != nil {
		t.Fatal(err)
	}
	if delivery == nil {
		return nil
	}
	if err := delivery.Commit(); err != nil {
		t.Fatal(err)
	}
	return &delivery.Notice
}

func TestObservedBriefIsDeliveredOncePerDigest(t *testing.T) {
	isolate(t)
	if err := Observe("codex", "session-a", digest("one"), "PLAN/1 p rev 1"); err != nil {
		t.Fatal(err)
	}
	first := consume(t, "codex", "session-a")
	if first == nil || first.Brief != "PLAN/1 p rev 1" || !strings.HasSuffix(first.Message(), "\nPLAN/1 p rev 1") {
		t.Fatalf("first delivery: %+v", first)
	}
	// The same plan observed again (every poll, every agent_self) stays delivered.
	if err := Observe("codex", "session-a", digest("one"), "PLAN/1 p rev 1"); err != nil {
		t.Fatal(err)
	}
	if again := consume(t, "codex", "session-a"); again != nil {
		t.Fatalf("same digest delivered twice: %+v", again)
	}
	// A changed plan is delivered.
	if err := Observe("codex", "session-a", digest("two"), "PLAN/1 p rev 2"); err != nil {
		t.Fatal(err)
	}
	if next := consume(t, "codex", "session-a"); next == nil || next.Brief != "PLAN/1 p rev 2" {
		t.Fatalf("changed plan not delivered: %+v", next)
	}
}

func TestContextLossDeliversAnUnchangedPlanAgain(t *testing.T) {
	isolate(t)
	if err := Observe("claude", "session-a", digest("one"), "PLAN/1 p rev 1"); err != nil {
		t.Fatal(err)
	}
	if consume(t, "claude", "session-a") == nil {
		t.Fatal("initial brief missing")
	}
	// Compaction: same digest, new epoch, delivered again.
	if err := ContextLost("claude", "session-a", digest("one"), "PLAN/1 p rev 1", "native-1:compact:1"); err != nil {
		t.Fatal(err)
	}
	if lost := consume(t, "claude", "session-a"); lost == nil || lost.Brief != "PLAN/1 p rev 1" {
		t.Fatalf("brief after compaction: %+v", lost)
	}
	// An observation of the same plan right after does not repeat it.
	if err := Observe("claude", "session-a", digest("one"), "PLAN/1 p rev 1"); err != nil {
		t.Fatal(err)
	}
	if again := consume(t, "claude", "session-a"); again != nil {
		t.Fatalf("observation repeated the re-injected brief: %+v", again)
	}
	// The same epoch twice (a retried hook) is one delivery.
	if err := ContextLost("claude", "session-a", digest("one"), "PLAN/1 p rev 1", "native-1:compact:1"); err != nil {
		t.Fatal(err)
	}
	if again := consume(t, "claude", "session-a"); again != nil {
		t.Fatalf("retried epoch delivered twice: %+v", again)
	}
	// The next compaction is a new epoch.
	if err := ContextLost("claude", "session-a", digest("one"), "PLAN/1 p rev 1", "native-1:compact:2"); err != nil {
		t.Fatal(err)
	}
	if consume(t, "claude", "session-a") == nil {
		t.Fatal("second compaction swallowed")
	}
}

func TestEachSessionHasItsOwnBrief(t *testing.T) {
	isolate(t)
	if err := Observe("kimi", "session-a", digest("a"), "PLAN/1 a"); err != nil {
		t.Fatal(err)
	}
	if err := Observe("kimi", "session-b", digest("b"), "PLAN/1 b"); err != nil {
		t.Fatal(err)
	}
	if a := consume(t, "kimi", "session-a"); a == nil || a.Brief != "PLAN/1 a" {
		t.Fatalf("session a: %+v", a)
	}
	if b := consume(t, "kimi", "session-b"); b == nil || b.Brief != "PLAN/1 b" {
		t.Fatalf("session b: %+v", b)
	}
	if none := consume(t, "kimi", "session-c"); none != nil {
		t.Fatalf("a session without a plan got one: %+v", none)
	}
}

func TestAbortKeepsTheBriefPending(t *testing.T) {
	isolate(t)
	if err := Observe("grok", "session-a", digest("a"), "PLAN/1 a"); err != nil {
		t.Fatal(err)
	}
	delivery, err := Prepare("grok", "session-a")
	if err != nil || delivery == nil {
		t.Fatalf("prepare: %v %v", delivery, err)
	}
	if other, err := Prepare("grok", "session-a"); err == nil || other != nil {
		t.Fatal("a competing consumer of the same session got the brief")
	}
	delivery.Abort()
	if retry := consume(t, "grok", "session-a"); retry == nil {
		t.Fatal("a failed write swallowed the brief")
	}
}

func TestRejectsMalformedInput(t *testing.T) {
	isolate(t)
	for name, run := range map[string]func() error{
		"digest":   func() error { return Observe("codex", "session-a", "abc", "PLAN/1") },
		"upper":    func() error { return Observe("codex", "session-a", strings.ToUpper(digest("a")), "PLAN/1") },
		"brief":    func() error { return Observe("codex", "session-a", digest("a"), " ") },
		"long":     func() error { return Observe("codex", "session-a", digest("a"), strings.Repeat("x", maxBrief+1)) },
		"session":  func() error { return Observe("codex", "../escape", digest("a"), "PLAN/1") },
		"engine":   func() error { return Observe("other", "session-a", digest("a"), "PLAN/1") },
		"no epoch": func() error { return ContextLost("codex", "session-a", digest("a"), "PLAN/1", "") },
	} {
		if run() == nil {
			t.Errorf("%s: accepted", name)
		}
	}
	if _, err := os.Stat(filepath.Join(os.Getenv("HOME"), ".cache", "codex-orchestrator", "escape")); err == nil {
		t.Fatal("session name escaped the mailbox root")
	}
}

func TestPruneRemovesOnlyStaleSessions(t *testing.T) {
	isolate(t)
	for _, session := range []string{"old-session", "new-session"} {
		if err := Observe("codex", session, digest(session), "PLAN/1 "+session); err != nil {
			t.Fatal(err)
		}
		consume(t, "codex", session)
	}
	root := filepath.Join(os.Getenv("HOME"), ".cache", "codex-orchestrator", Dir)
	past := time.Now().Add(-8 * 24 * time.Hour)
	_ = filepath.Walk(filepath.Join(root, "old-session"), func(path string, _ os.FileInfo, err error) error {
		if err == nil {
			return os.Chtimes(path, past, past)
		}
		return err
	})
	if err := Prune(); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(filepath.Join(root, "old-session")); !os.IsNotExist(err) {
		t.Fatalf("stale session kept: %v", err)
	}
	if _, err := os.Stat(filepath.Join(root, "new-session")); err != nil {
		t.Fatalf("live session removed: %v", err)
	}
}
