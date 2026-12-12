package sessionnotice

import (
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"
)

type testNotice struct {
	Generation, Engine string
	UpdatedAt          time.Time
}

func TestPruneKeepsCurrentAndBusyLedgers(t *testing.T) {
	t.Setenv("HOME", t.TempDir())
	t.Setenv("CODEX_HOME", "")
	m := &Mailbox[testNotice]{Dir: kinds[0], Label: "test notice", Header: func(n testNotice) Header {
		return Header{Generation: n.Generation, Engine: n.Engine, UpdatedAt: n.UpdatedAt}
	}}
	generation := strings.Repeat("a", 64)
	if err := m.Publish("codex", generation, func(testNotice) testNotice {
		return testNotice{Generation: generation, Engine: "codex", UpdatedAt: time.Now()}
	}); err != nil {
		t.Fatal(err)
	}
	dir, err := m.Path("codex")
	if err != nil {
		t.Fatal(err)
	}
	for _, session := range []string{"old", "old-resumed", "new"} {
		if err := m.Prime("codex", session); err != nil {
			t.Fatal(err)
		}
	}
	busy, err := m.PreparePrime("codex", "old-busy")
	if err != nil || busy == nil {
		t.Fatal(busy, err)
	}
	defer busy.Abort()
	// A companion alone, and a file this package does not own.
	for _, name := range []string{"old-companion.seen.json", "notes.txt"} {
		if err := os.WriteFile(filepath.Join(dir, name), []byte("{}"), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	entries, _ := os.ReadDir(dir)
	past := time.Now().Add(-ledgerLifetime - time.Hour)
	for _, entry := range entries {
		if name := entry.Name(); !strings.HasPrefix(name, "new") && name != "old-resumed.seen" {
			if err := os.Chtimes(filepath.Join(dir, name), past, past); err != nil {
				t.Fatal(err)
			}
		}
	}
	if err := Prune(); err != nil {
		t.Fatal(err)
	}
	var left []string
	entries, _ = os.ReadDir(dir)
	for _, entry := range entries {
		left = append(left, entry.Name())
	}
	want := []string{".lock", "current.json", "new.delivery", "new.seen", "notes.txt", "old-busy.delivery", "old-resumed.delivery", "old-resumed.seen"}
	if !slices.Equal(left, want) {
		t.Fatalf("left %v, want %v", left, want)
	}
}
