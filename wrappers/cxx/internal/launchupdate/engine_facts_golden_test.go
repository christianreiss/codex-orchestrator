package launchupdate

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// assertEngineFactsGolden compares got with testdata/name. A missing file is
// written once from the code under test; an existing one is never rewritten.
func assertEngineFactsGolden(t *testing.T, name, got string) {
	t.Helper()
	path := filepath.Join("testdata", name)
	want, err := os.ReadFile(path)
	if errors.Is(err, os.ErrNotExist) {
		if err := os.MkdirAll("testdata", 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(path, []byte(got), 0o644); err != nil {
			t.Fatal(err)
		}
		t.Fatalf("created %s; run again", path)
	}
	if err != nil {
		t.Fatal(err)
	}
	if string(want) != got {
		t.Fatalf("%s changed:\n--- want\n%s\n--- got\n%s", path, want, got)
	}
}

// The argv a launch re-executes after an update, for every persona alias
// and for the common binary.
func TestEngineFactsGolden(t *testing.T) {
	var b strings.Builder
	for _, original := range [][]string{
		{"/bin/cdx", "a"}, {"/bin/clx", "a"}, {"/bin/cgx", "a"}, {"/bin/ckx", "a"},
		{"/bin/cxx"}, {"/bin/cxx", "claude", "a"}, {"/bin/cxx-old", "a"}, {"cdx"},
	} {
		fmt.Fprintf(&b, "%v -> %v\n", original, launchArgv("/new/cxx", "grok", original))
	}
	assertEngineFactsGolden(t, "engine_facts.golden", b.String())
}
