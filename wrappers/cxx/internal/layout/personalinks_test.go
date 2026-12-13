//go:build !windows

package layout

import (
	"context"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
)

// personaHost is a canonical cxx in its own directory with PATH limited to
// the directories a test names, so the developer's real PATH never leaks in.
func personaHost(t *testing.T, pathDirs ...string) (dir, canonical string) {
	t.Helper()
	dir = resolvedDir(t.TempDir())
	canonical = filepath.Join(dir, "cxx")
	if err := os.WriteFile(canonical, []byte("combined"), 0o755); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", strings.Join(pathDirs, string(os.PathListSeparator)))
	return dir, canonical
}

func mustSymlink(t *testing.T, target, path string) {
	t.Helper()
	if err := os.Symlink(target, path); err != nil {
		t.Fatal(err)
	}
}

func linkText(t *testing.T, path string) string {
	t.Helper()
	text, err := os.Readlink(path)
	if err != nil {
		t.Fatalf("readlink %s: %v", path, err)
	}
	return text
}

func assertAbsent(t *testing.T, path string) {
	t.Helper()
	if _, err := os.Lstat(path); !os.IsNotExist(err) {
		t.Fatalf("%s still present: %v", path, err)
	}
}

func TestReconcilePersonaLinksCreatesMissingLink(t *testing.T) {
	dir, canonical := personaHost(t)
	mustSymlink(t, "cxx", filepath.Join(dir, "cdx"))

	changes, err := ReconcilePersonaLinks(context.Background(), canonical, []string{EngineCodex, EngineClaude}, nil)
	if err != nil {
		t.Fatal(err)
	}
	if got := linkText(t, filepath.Join(dir, "clx")); got != "cxx" {
		t.Fatalf("clx target=%q, want relative cxx beside the artifact", got)
	}
	if !reflect.DeepEqual(changes.Created, []string{filepath.Join(dir, "clx")}) || len(changes.Removed) != 0 {
		t.Fatalf("changes=%+v", changes)
	}
	// Idempotent: a second pass changes nothing.
	again, err := ReconcilePersonaLinks(context.Background(), canonical, []string{EngineCodex, EngineClaude}, nil)
	if err != nil || len(again.Created)+len(again.Removed)+len(again.Unwritable) != 0 {
		t.Fatalf("second pass changes=%+v err=%v", again, err)
	}
	entries, _ := os.ReadDir(dir)
	for _, entry := range entries {
		if strings.HasPrefix(entry.Name(), ".") {
			t.Fatalf("staging entry left behind: %s", entry.Name())
		}
	}
}

func TestReconcilePersonaLinksRemovesStaleLinkToCXX(t *testing.T) {
	dir, canonical := personaHost(t)
	mustSymlink(t, "cxx", filepath.Join(dir, "cdx"))
	// An absolute link to the same artifact is ours too; RemoveAlias, which
	// matches only the text "cxx", used to skip it.
	mustSymlink(t, canonical, filepath.Join(dir, "cgx"))

	changes, err := ReconcilePersonaLinks(context.Background(), canonical, []string{EngineClaude}, []string{EngineCodex, EngineGrok})
	if err != nil {
		t.Fatal(err)
	}
	assertAbsent(t, filepath.Join(dir, "cdx"))
	assertAbsent(t, filepath.Join(dir, "cgx"))
	if got := linkText(t, filepath.Join(dir, "clx")); got != "cxx" {
		t.Fatalf("clx target=%q", got)
	}
	if len(changes.Removed) != 2 || len(changes.Created) != 1 {
		t.Fatalf("changes=%+v", changes)
	}
}

func TestReconcilePersonaLinksKeepsEnginesOutsideRemovalSet(t *testing.T) {
	dir, canonical := personaHost(t)
	mustSymlink(t, "cxx", filepath.Join(dir, "cdx"))
	mustSymlink(t, "cxx", filepath.Join(dir, "ckx"))
	// Kimi is neither enabled nor explicitly removed (suspended or unprobed):
	// its link stays. An engine in both lists is kept.
	if _, err := ReconcilePersonaLinks(context.Background(), canonical, []string{EngineCodex}, []string{EngineCodex}); err != nil {
		t.Fatal(err)
	}
	if linkText(t, filepath.Join(dir, "cdx")) != "cxx" || linkText(t, filepath.Join(dir, "ckx")) != "cxx" {
		t.Fatal("link outside the authoritative removal set was changed")
	}
}

func TestReconcilePersonaLinksSkipsForeignFile(t *testing.T) {
	dir, canonical := personaHost(t)
	foreignCDX := filepath.Join(dir, "cdx")
	foreignCLX := filepath.Join(dir, "clx")
	for _, path := range []string{foreignCDX, foreignCLX} {
		if err := os.WriteFile(path, []byte("#!/bin/sh\necho mine\n"), 0o755); err != nil {
			t.Fatal(err)
		}
	}
	changes, err := ReconcilePersonaLinks(context.Background(), canonical, []string{EngineClaude}, []string{EngineCodex})
	if err != nil {
		t.Fatal(err)
	}
	for _, path := range []string{foreignCDX, foreignCLX} {
		info, err := os.Lstat(path)
		if err != nil || !info.Mode().IsRegular() {
			t.Fatalf("foreign %s changed: %v", path, err)
		}
	}
	if len(changes.Created)+len(changes.Removed) != 0 {
		t.Fatalf("changes=%+v", changes)
	}
}

func TestReconcilePersonaLinksSkipsSymlinkToDifferentTarget(t *testing.T) {
	dir, canonical := personaHost(t)
	other := filepath.Join(t.TempDir(), "cxx")
	if err := os.WriteFile(other, []byte("another installation"), 0o755); err != nil {
		t.Fatal(err)
	}
	mustSymlink(t, other, filepath.Join(dir, "cdx"))
	mustSymlink(t, filepath.Join(dir, "missing-target"), filepath.Join(dir, "cgx"))

	if _, err := ReconcilePersonaLinks(context.Background(), canonical, nil, []string{EngineCodex, EngineGrok}); err != nil {
		t.Fatal(err)
	}
	if got := linkText(t, filepath.Join(dir, "cdx")); got != other {
		t.Fatalf("link to another installation changed: %q", got)
	}
	if got := linkText(t, filepath.Join(dir, "cgx")); got != filepath.Join(dir, "missing-target") {
		t.Fatalf("dangling foreign link changed: %q", got)
	}
}

// The lab.example.org layout: the artifact lives off PATH and the PATH directory
// holds absolute persona links (a healed transition shim). EnsureAliases and
// RemoveAlias only look beside the artifact, so an engine change left the
// stale cdx in place and never created clx.
func TestReconcilePersonaLinksConvergesPublishedPathDirectory(t *testing.T) {
	bin := resolvedDir(t.TempDir())
	dir, canonical := personaHost(t, bin, bin) // duplicate PATH entry counts once
	mustSymlink(t, "cxx", filepath.Join(dir, "cdx"))
	mustSymlink(t, canonical, filepath.Join(bin, "cdx"))
	// An unrelated PATH directory with only foreign commands is never touched.
	foreign := resolvedDir(t.TempDir())
	t.Setenv("PATH", strings.Join([]string{bin, foreign, bin}, string(os.PathListSeparator)))

	changes, err := ReconcilePersonaLinks(context.Background(), canonical, []string{EngineClaude}, []string{EngineCodex})
	if err != nil {
		t.Fatal(err)
	}
	if got := linkText(t, filepath.Join(bin, "clx")); got != canonical {
		t.Fatalf("published clx target=%q, want absolute %q", got, canonical)
	}
	if got := linkText(t, filepath.Join(dir, "clx")); got != "cxx" {
		t.Fatalf("artifact clx target=%q", got)
	}
	assertAbsent(t, filepath.Join(bin, "cdx"))
	assertAbsent(t, filepath.Join(dir, "cdx"))
	if entries, _ := os.ReadDir(foreign); len(entries) != 0 {
		t.Fatalf("foreign PATH directory modified: %v", entries)
	}
	if len(changes.Created) != 2 || len(changes.Removed) != 2 {
		t.Fatalf("changes=%+v", changes)
	}
	// Uninstall still finds the published link it has to clean up.
	if links := pathVisibleLinks(canonical); !reflect.DeepEqual(links, []string{filepath.Join(bin, "clx")}) {
		t.Fatalf("pathVisibleLinks=%q", links)
	}
	if issues := PersonaLinkDrift(canonical, []string{EngineClaude}); len(issues) != 0 {
		t.Fatalf("drift after reconcile: %+v", issues)
	}
}

func TestReconcilePersonaLinksLeavesUnwritableDirectoryAndDoctorReportsIt(t *testing.T) {
	dir, canonical := personaHost(t)
	mustSymlink(t, "cxx", filepath.Join(dir, "cdx"))
	old := dirWritable
	dirWritable = func(string) bool { return false }
	t.Cleanup(func() { dirWritable = old })

	changes, err := ReconcilePersonaLinks(context.Background(), canonical, []string{EngineClaude}, []string{EngineCodex})
	if err != nil {
		t.Fatalf("unwritable directory must not fail the run: %v", err)
	}
	if linkText(t, filepath.Join(dir, "cdx")) != "cxx" {
		t.Fatal("cdx changed in an unwritable directory")
	}
	assertAbsent(t, filepath.Join(dir, "clx"))
	if !reflect.DeepEqual(changes.Unwritable, []string{dir}) || len(changes.Created)+len(changes.Removed) != 0 {
		t.Fatalf("changes=%+v", changes)
	}

	issues := PersonaLinkDrift(canonical, []string{EngineClaude})
	var got []string
	for _, issue := range issues {
		got = append(got, issue.Name+"="+issue.State+" "+issue.FixCommand())
	}
	want := []string{
		"cdx=stale sudo rm " + filepath.Join(dir, "cdx"),
		"clx=missing sudo ln -s cxx " + filepath.Join(dir, "clx"),
	}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("drift=%q\nwant %q", got, want)
	}
}

func TestReconcilePersonaLinksRealReadOnlyDirectory(t *testing.T) {
	if os.Geteuid() == 0 {
		t.Skip("root ignores directory permissions")
	}
	dir, canonical := personaHost(t)
	mustSymlink(t, "cxx", filepath.Join(dir, "cdx"))
	if err := os.Chmod(dir, 0o555); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.Chmod(dir, 0o755) })
	changes, err := ReconcilePersonaLinks(context.Background(), canonical, []string{EngineClaude}, []string{EngineCodex})
	if err != nil || !reflect.DeepEqual(changes.Unwritable, []string{dir}) {
		t.Fatalf("changes=%+v err=%v", changes, err)
	}
	if linkText(t, filepath.Join(dir, "cdx")) != "cxx" {
		t.Fatal("cdx changed")
	}
}

func TestPersonaLinkDriftIgnoresNonCanonicalExecutable(t *testing.T) {
	dir := t.TempDir()
	exe := filepath.Join(dir, "some-test-binary")
	if err := os.WriteFile(exe, []byte("x"), 0o755); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", "")
	if issues := PersonaLinkDrift(exe, []string{EngineClaude}); issues != nil {
		t.Fatalf("issues=%+v", issues)
	}
	if changes, err := ReconcilePersonaLinks(context.Background(), exe, []string{EngineClaude}, nil); err != nil || len(changes.Created) != 0 {
		t.Fatalf("changes=%+v err=%v", changes, err)
	}
	assertAbsent(t, filepath.Join(dir, "clx"))
}

func TestPersonaLinkFixCommandQuotesPaths(t *testing.T) {
	issue := PersonaLinkIssue{Dir: "/opt/my tools", Name: "clx", State: "missing", Target: "/data/it's/cxx", Writable: true}
	if got, want := issue.FixCommand(), `ln -s '/data/it'\''s/cxx' '/opt/my tools/clx'`; got != want {
		t.Fatalf("FixCommand=%q want %q", got, want)
	}
}
