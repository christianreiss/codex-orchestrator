package housekeeping

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func sessionsIndex(t *testing.T, root, project string, ids ...string) string {
	t.Helper()
	var entries []any
	for _, id := range ids {
		entries = append(entries, map[string]any{"sessionId": id})
	}
	path := filepath.Join(root, "projects", project, "sessions-index.json")
	if err := writeJSON(path, map[string]any{"version": 1, "entries": entries}); err != nil {
		t.Fatal(err)
	}
	old := time.Now().Add(-time.Hour)
	if err := os.Chtimes(path, old, old); err != nil {
		t.Fatal(err)
	}
	return path
}

// A sessions-index.json that names no deleted session is not rewritten: a
// running Claude may be writing it, and cxx cannot take its lock.
func TestClaudeIndexWithoutDeletedSessionsIsLeftAlone(t *testing.T) {
	root := t.TempDir()
	claudeSession(t, root, idOld, 40)
	claudeCopy(t, root, "q", idOther, 1)
	mine := sessionsIndex(t, root, "p", idOld)
	other := sessionsIndex(t, root, "q", idOther)
	before, _ := os.Lstat(other)
	r, err := Run(context.Background(), claudeOpts(root, testServer(), func() liveSessions { return open() }))
	if err != nil || r.Deleted != 1 {
		t.Fatalf("%+v %v", r, err)
	}
	after, err := os.Lstat(other)
	if err != nil || !os.SameFile(before, after) || !before.ModTime().Equal(after.ModTime()) {
		t.Fatal("an index naming no deleted session was replaced")
	}
	if raw, _ := os.ReadFile(mine); strings.Contains(string(raw), idOld) {
		t.Fatalf("the deleted session stayed in its index: %s", raw)
	}
}

// An index Claude changes while cxx rewrites it is not replaced: that write
// would be lost. The record stays and the next run removes the entry.
func TestClaudeIndexChangedDuringTheRewriteIsKept(t *testing.T) {
	root := t.TempDir()
	claudeSession(t, root, idOld, 40)
	index := sessionsIndex(t, root, "p", idOld)
	defer func(hook func(string)) { indexRewritten = hook }(indexRewritten)
	indexRewritten = func(path string) {
		if path == index {
			sessionsIndex(t, root, "p", idOld, idOther) // Claude adds a session
		}
	}
	r, err := Run(context.Background(), claudeOpts(root, testServer(), func() liveSessions { return open() }))
	if !errors.Is(err, errIndexBusy) {
		t.Fatalf("%+v %v", r, err)
	}
	exists(t, asidePath(root), true)
	indexRewritten = func(string) {}
	r, err = Run(context.Background(), claudeOpts(root, testServer(), func() liveSessions { return open() }))
	if err != nil || r.Outcome != "recovered" {
		t.Fatalf("%+v %v", r, err)
	}
	raw, _ := os.ReadFile(index)
	if strings.Contains(string(raw), idOld) || !strings.Contains(string(raw), idOther) {
		t.Fatalf("index after the next run: %s", raw)
	}
	exists(t, asidePath(root), false)
}
