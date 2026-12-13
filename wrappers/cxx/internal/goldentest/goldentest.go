// Package goldentest compares rendered output with a checked-in golden file.
// Only test files import it.
package goldentest

import (
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// Escapes makes terminal escape bytes visible and reviewable in a diff.
func Escapes(s string) string { return strings.ReplaceAll(s, "\x1b", "<ESC>") }

// Assert compares got with testdata/golden/name. A missing file is written
// once from the code under test and fails the run; an existing one is never
// rewritten, so a changed rendering is a deliberate edit of the golden file.
func Assert(t *testing.T, name, got string) {
	t.Helper()
	path := filepath.Join("testdata", "golden", name)
	want, err := os.ReadFile(path)
	if errors.Is(err, os.ErrNotExist) {
		if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(path, []byte(got), 0o644); err != nil {
			t.Fatal(err)
		}
		t.Fatalf("created %s; review it and run again", path)
	}
	if err != nil {
		t.Fatal(err)
	}
	if string(want) != got {
		t.Fatalf("%s changed:\n--- want\n%s\n--- got\n%s", path, want, got)
	}
}
