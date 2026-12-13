package accountpool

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

// Which names a desired-account record may carry, and the live switch text.
func TestEngineFactsGolden(t *testing.T) {
	var b strings.Builder
	for _, name := range []string{"codex", "claude", "grok", "kimi", "", "Codex", "other"} {
		fmt.Fprintf(&b, "%q: desired=%t switch=%s\n", name, validDesiredEngine(name), LiveSwitchWhen(name))
	}
	assertEngineFactsGolden(t, "engine_facts.golden", b.String())
}
