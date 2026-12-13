package nativeentry

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"sort"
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

// The managed entry for every engine: which names are engines, the shims an
// install of all of them writes, what Diagnose sees and what Remove leaves.
func TestEngineFactsGolden(t *testing.T) {
	home := t.TempDir()
	wrapper := filepath.Join(home, "cxx")
	if err := os.WriteFile(wrapper, []byte("#!/bin/sh\n"), 0o700); err != nil {
		t.Fatal(err)
	}
	var b strings.Builder
	for _, name := range []string{"codex", "claude", "grok", "kimi", "", "Codex", "other"} {
		fmt.Fprintf(&b, "%q: valid=%t\n", name, validEngine(name))
	}
	list := func(label string) {
		entries, _ := os.ReadDir(BinDir(home))
		var names []string
		for _, entry := range entries {
			names = append(names, entry.Name())
		}
		sort.Strings(names)
		fmt.Fprintf(&b, "%s: %s\n", label, strings.Join(names, " "))
	}
	if err := Install(Options{Home: home, WrapperPath: wrapper, Engines: []string{"other"}}); err != nil {
		fmt.Fprintf(&b, "install other: %v\n", err)
	}
	if err := Install(Options{Home: home, WrapperPath: wrapper, Engines: []string{"kimi", "codex", "grok", "claude"}}); err != nil {
		t.Fatal(err)
	}
	list("installed")
	for _, name := range []string{"codex", "claude", "grok", "kimi"} {
		body, err := os.ReadFile(filepath.Join(BinDir(home), name))
		if err != nil {
			t.Fatal(err)
		}
		fmt.Fprintf(&b, "-- %s\n%s", name, strings.ReplaceAll(string(body), home, "$HOME"))
	}
	fmt.Fprintf(&b, "diagnose: %v\n", Diagnose(home).Installed)
	if err := Remove(Options{Home: home, Engines: []string{"other"}}); err != nil {
		fmt.Fprintf(&b, "remove other: %v\n", err)
	}
	if err := Remove(Options{Home: home, Engines: []string{"grok"}}); err != nil {
		t.Fatal(err)
	}
	list("after removing grok")
	if err := Remove(Options{Home: home}); err != nil {
		t.Fatal(err)
	}
	list("after removing all")
	fmt.Fprintf(&b, "diagnose: %v\n", Diagnose(home).Installed)
	assertEngineFactsGolden(t, "engine_facts.golden", b.String())
}
