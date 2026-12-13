package config

import (
	"errors"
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

// The signed config path and label of every engine, and of names that are
// not engines, under each source the path can come from.
func TestEngineFactsGolden(t *testing.T) {
	home := t.TempDir()
	names := []string{EngineCodex, EngineClaude, EngineGrok, EngineKimi, "", "Codex", " codex ", "other"}
	overrides := []string{"CDX_CONFIG_PATH", "CLX_CONFIG_PATH", "CGX_CONFIG_PATH", "CKX_CONFIG_PATH"}
	var b strings.Builder
	for _, source := range []string{"home", "xdg", "override"} {
		t.Run(source, func(t *testing.T) {
			t.Setenv("HOME", home)
			t.Setenv("XDG_CONFIG_HOME", "")
			for _, key := range overrides {
				t.Setenv(key, "")
			}
			switch source {
			case "xdg":
				t.Setenv("XDG_CONFIG_HOME", "  /xdg  ")
			case "override":
				t.Setenv("XDG_CONFIG_HOME", "/xdg")
				for _, key := range overrides {
					t.Setenv(key, "  /override/"+key+"  ")
				}
			}
			b.WriteString("== " + source + "\n")
			for _, name := range names {
				path, err := DefaultPathForEngine(name)
				if err != nil {
					b.WriteString(name + ": error: " + err.Error() + "\n")
					continue
				}
				b.WriteString(name + ": " + strings.ReplaceAll(path, home, "$HOME") + "\n")
			}
		})
	}
	b.WriteString("== labels\n")
	for _, name := range names {
		b.WriteString(name + ": " + EngineLabel(name) + "\n")
	}
	assertEngineFactsGolden(t, "engine_facts.golden", b.String())
}
