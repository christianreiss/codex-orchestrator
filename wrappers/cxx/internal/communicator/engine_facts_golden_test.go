package communicator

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

// Which engine names the owner knows, how leases are attributed to the
// connection matrix, and the order of its rows.
func TestEngineFactsGolden(t *testing.T) {
	var b strings.Builder
	for _, name := range []string{"codex", "claude", "grok", "kimi", "shared", "unknown", "", "Codex", "other"} {
		fmt.Fprintf(&b, "%q: known=%t matrix=%s\n", name, knownEngine(name), matrixEngine(name))
	}
	s := &server{leases: 7, leaseClasses: map[leaseClass]int{
		{engine: "codex", auth: true}: 1, {engine: "claude"}: 1, {engine: "grok", auth: true}: 1,
		{engine: "kimi"}: 1, {engine: "shared"}: 1, {engine: "other"}: 1,
	}}
	for _, row := range s.connectionMatrixLocked().Rows {
		fmt.Fprintf(&b, "row %s lease=%d auth=%d\n", row.Engine, row.Lease, row.Auth)
	}
	assertEngineFactsGolden(t, "engine_facts.golden", b.String())
}
