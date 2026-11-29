//go:build !windows

package launcherdoctor

import (
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/terminalui"
)

func TestPersonaLinksRowNamesLinksAndFixCommands(t *testing.T) {
	dir, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	cxx := filepath.Join(dir, "cxx")
	if err := os.WriteFile(cxx, []byte("combined"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink("cxx", filepath.Join(dir, "cdx")); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", "")

	row, hints, ok := PersonaLinksRow(cxx, []string{"claude"})
	if !ok || row.Label != "Persona links" || row.Tone != terminalui.ToneWarn {
		t.Fatalf("row=%+v ok=%v", row, ok)
	}
	for _, want := range []string{"clx missing (claude is assigned)", "cdx stale (codex is no longer assigned)"} {
		if !strings.Contains(row.Value, want) {
			t.Fatalf("row value %q lacks %q", row.Value, want)
		}
	}
	if os.Geteuid() != 0 {
		if err := os.Chmod(dir, 0o555); err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = os.Chmod(dir, 0o755) })
		row, hints, _ = PersonaLinksRow(cxx, []string{"claude"})
		if !strings.Contains(row.Value, "not writable by this user") {
			t.Fatalf("row value %q does not flag the unwritable directory", row.Value)
		}
		want := "sudo rm " + filepath.Join(dir, "cdx") + " && sudo ln -s cxx " + filepath.Join(dir, "clx")
		if len(hints) != 1 || !strings.Contains(hints[0], want) {
			t.Fatalf("hints=%q want %q", hints, want)
		}
	} else if len(hints) != 1 || !strings.Contains(hints[0], "ln -s cxx "+filepath.Join(dir, "clx")) {
		t.Fatalf("hints=%q", hints)
	}

	if _, _, ok := PersonaLinksRow(cxx, []string{"codex"}); ok {
		t.Fatal("matching layout produced a row")
	}
}
