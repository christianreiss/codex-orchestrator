package homeowner

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"reflect"
	"runtime"
	"strconv"
	"strings"
	"testing"
)

func stubIDs(t *testing.T, uid, gid int) {
	t.Helper()
	oldUID, oldGID := effectiveUID, effectiveGID
	effectiveUID = func() int { return uid }
	effectiveGID = func() int { return gid }
	t.Cleanup(func() { effectiveUID, effectiveGID = oldUID, oldGID })
}

func stubOwners(t *testing.T, owners map[string]int) {
	t.Helper()
	old := ownerOf
	ownerOf = func(path string) (int, bool) {
		uid, ok := owners[path]
		return uid, ok
	}
	t.Cleanup(func() { ownerOf = old })
}

func skipWithoutPOSIX(t *testing.T) {
	t.Helper()
	if runtime.GOOS == "windows" {
		t.Skip("POSIX ownership only")
	}
	if os.Geteuid() == 0 {
		t.Skip("needs an unprivileged test user to own the temporary home")
	}
}

func TestCheckHomeRefusesRootWithAnotherUsersHome(t *testing.T) {
	skipWithoutPOSIX(t)
	home := t.TempDir()
	t.Setenv("HOME", home)
	stubIDs(t, 0, 0)
	err := CheckHome()
	var foreign *ForeignHomeError
	if !errors.As(err, &foreign) {
		t.Fatalf("CheckHome() = %v, want ForeignHomeError", err)
	}
	if foreign.UID != os.Getuid() || foreign.Home != home {
		t.Fatalf("got %+v, want uid %d home %s", foreign, os.Getuid(), home)
	}
	want := "HOME (" + home + ") belongs to uid " + strconv.Itoa(os.Getuid()) + "; run as that user or use sudo -H"
	if err.Error() != want {
		t.Fatalf("message %q, want %q", err.Error(), want)
	}
}

func TestCheckHomeAllowsOwnHomeRootHomeAndUnsetHome(t *testing.T) {
	skipWithoutPOSIX(t)
	home := t.TempDir()
	t.Setenv("HOME", home)
	stubIDs(t, os.Getuid(), os.Getgid())
	if err := CheckHome(); err != nil {
		t.Fatalf("non-root caller refused: %v", err)
	}
	stubIDs(t, 0, 0)
	t.Setenv("HOME", "/") // owned by root on every POSIX system
	if err := CheckHome(); err != nil {
		t.Fatalf("root with a root-owned HOME refused: %v", err)
	}
	t.Setenv("HOME", "")
	if err := CheckHome(); err != nil {
		t.Fatalf("unset HOME refused: %v", err)
	}
	t.Setenv("HOME", filepath.Join(home, "missing"))
	if err := CheckHome(); err != nil {
		t.Fatalf("missing HOME refused: %v", err)
	}
}

func TestRootOwnedInOwnDir(t *testing.T) {
	stubIDs(t, 1000, 1000)
	stubOwners(t, map[string]int{
		"/home/u/.config/codex-orchestrator":          1000,
		"/home/u/.config/codex-orchestrator/clx.json": 0,
		"/home/u/.config/codex-orchestrator/cdx.json": 1000,
		"/srv/shared":          0,
		"/srv/shared/clx.json": 0,
	})
	cases := map[string]bool{
		"/home/u/.config/codex-orchestrator/clx.json": true,
		"/home/u/.config/codex-orchestrator/cdx.json": false, // not root-owned
		"/srv/shared/clx.json":                        false, // directory is not ours
		"/home/u/.config/codex-orchestrator/missing":  false,
		"": false,
	}
	for path, want := range cases {
		if got := RootOwnedInOwnDir(path); got != want {
			t.Errorf("RootOwnedInOwnDir(%q) = %v, want %v", path, got, want)
		}
	}
	stubIDs(t, 0, 0)
	if RootOwnedInOwnDir("/home/u/.config/codex-orchestrator/clx.json") {
		t.Fatal("root itself must never be offered a repair")
	}
}

func TestRepairRootsStaysInsideHomeAndSkipsSymlinks(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("POSIX paths only")
	}
	home := t.TempDir()
	outside := t.TempDir()
	mk := func(rel string) string {
		path := filepath.Join(home, rel)
		if err := os.MkdirAll(path, 0o700); err != nil {
			t.Fatal(err)
		}
		return path
	}
	configDir := mk(".config/codex-orchestrator")
	cxx := mk(".cxx")
	claude := mk(".claude")
	cache := mk(".cache/codex-orchestrator")
	if err := os.WriteFile(filepath.Join(home, ".claude.json"), []byte("{}"), 0o600); err != nil {
		t.Fatal(err)
	}
	// A dotfile manager's symlink is never followed out of home.
	if err := os.Symlink(outside, filepath.Join(home, ".codex")); err != nil {
		t.Fatal(err)
	}
	// An engine home redirected inside home is included, one outside is not.
	grok := mk("engines/grok")
	t.Setenv("GROK_HOME", grok)
	t.Setenv("KIMI_CODE_HOME", outside)
	t.Setenv("CODEX_HOME", "")
	t.Setenv("CLAUDE_CONFIG_DIR", "")

	got := RepairRoots(home, filepath.Join(configDir, "clx.json"))
	want := []string{configDir, cxx, claude, filepath.Join(home, ".claude.json"), cache, grok}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("RepairRoots = %v\nwant %v", got, want)
	}

	// A config outside home, or one directly in home, adds no root: home
	// itself is never handed to chown.
	for _, configPath := range []string{filepath.Join(outside, "clx.json"), filepath.Join(home, "clx.json")} {
		for _, root := range RepairRoots(home, configPath) {
			if root == home || !strings.HasPrefix(root, home+string(filepath.Separator)) {
				t.Fatalf("RepairRoots(%s) left home: %s", configPath, root)
			}
		}
	}
	if roots := RepairRoots("/", ""); roots != nil {
		t.Fatalf("filesystem root as home gave %v", roots)
	}
	if roots := RepairRoots("relative", ""); roots != nil {
		t.Fatalf("relative home gave %v", roots)
	}
}

func TestRepairRootsSkipsAPathBehindASymlinkedParent(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("POSIX paths only")
	}
	home := t.TempDir()
	outside := t.TempDir()
	if err := os.MkdirAll(filepath.Join(outside, "codex-orchestrator"), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(outside, filepath.Join(home, ".config")); err != nil {
		t.Fatal(err)
	}
	for _, env := range []string{"CODEX_HOME", "CLAUDE_CONFIG_DIR", "GROK_HOME", "KIMI_CODE_HOME"} {
		t.Setenv(env, "")
	}
	if roots := RepairRoots(home, ""); len(roots) != 0 {
		t.Fatalf("followed a symlinked ~/.config out of home: %v", roots)
	}
}

func TestRepairRunsOneNonInteractiveFindChown(t *testing.T) {
	stubIDs(t, 1000, 1001)
	oldLook, oldSudo := lookPath, runSudo
	t.Cleanup(func() { lookPath, runSudo = oldLook, oldSudo })
	lookPath = func(string) (string, error) { return "/usr/bin/sudo", nil }
	var got []string
	runSudo = func(_ context.Context, args ...string) ([]byte, error) {
		got = args
		return nil, nil
	}
	if err := Repair(context.Background(), []string{"/home/u/.config/codex-orchestrator", "/home/u/.claude.json"}); err != nil {
		t.Fatal(err)
	}
	want := []string{"find", "/home/u/.config/codex-orchestrator", "/home/u/.claude.json", "-xdev", "-user", "0", "-exec", "chown", "-h", "1000:1001", "{}", "+"}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("sudo -n args = %v\nwant %v", got, want)
	}
}

func TestRepairReportsMissingSudoFailureAndRoot(t *testing.T) {
	stubIDs(t, 1000, 1000)
	oldLook, oldSudo := lookPath, runSudo
	t.Cleanup(func() { lookPath, runSudo = oldLook, oldSudo })
	called := false
	runSudo = func(context.Context, ...string) ([]byte, error) {
		called = true
		return []byte("sudo: a password is required"), errors.New("exit status 1")
	}
	lookPath = func(string) (string, error) { return "", errors.New("not found") }
	if err := Repair(context.Background(), []string{"/home/u/.cxx"}); !errors.Is(err, ErrNoSudo) || called {
		t.Fatalf("without sudo: err=%v called=%v", err, called)
	}
	lookPath = func(string) (string, error) { return "/usr/bin/sudo", nil }
	err := Repair(context.Background(), []string{"/home/u/.cxx"})
	if err == nil || !strings.Contains(err.Error(), "a password is required") {
		t.Fatalf("sudo failure not reported: %v", err)
	}
	if err := Repair(context.Background(), nil); err == nil {
		t.Fatal("empty roots accepted")
	}
	called = false
	stubIDs(t, 0, 0)
	if err := Repair(context.Background(), []string{"/home/u/.cxx"}); err == nil || called {
		t.Fatalf("root repair: err=%v called=%v", err, called)
	}
}

func TestManualCommandQuotesOnlyWhatNeedsIt(t *testing.T) {
	got := ManualCommand([]string{"/home/u/.config/codex-orchestrator", "/home/u/my dir/.cxx", "/home/o'neil/.claude"})
	want := `sudo chown -hR "$USER:" /home/u/.config/codex-orchestrator '/home/u/my dir/.cxx' '/home/o'\''neil/.claude'`
	if got != want {
		t.Fatalf("ManualCommand = %s\nwant %s", got, want)
	}
}
