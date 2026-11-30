package config

import (
	"errors"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"

	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/homeowner"
)

// unreadable makes path fail with EACCES for an unprivileged test user.
func unreadable(t *testing.T, path string) {
	t.Helper()
	if runtime.GOOS == "windows" || os.Geteuid() == 0 {
		t.Skip("needs POSIX permissions and an unprivileged test user")
	}
	if err := os.Chmod(path, 0); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.Chmod(path, 0o600) })
}

// The incident: an older cxx run as root left clx.json root-owned 0600 in the
// user's own config directory. The error must say so and name the exact
// repair instead of "check the permissions".
func TestLoadNamesTheRepairForARootOwnedConfig(t *testing.T) {
	home := t.TempDir()
	t.Setenv("HOME", home)
	dir := filepath.Join(home, ".config", "codex-orchestrator")
	if err := os.MkdirAll(dir, 0o775); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(home, ".claude"), 0o700); err != nil {
		t.Fatal(err)
	}
	cfgPath, pub := writeSignedFixture(t, dir, validCfg())
	unreadable(t, cfgPath)
	me := os.Geteuid()
	restore := homeowner.OverrideForTest(me, func(path string) (int, bool) {
		switch path {
		case cfgPath:
			return 0, true
		case dir:
			return me, true
		}
		return 0, false
	})
	defer restore()

	_, err := Load(cfgPath, pub, false)
	if !errors.Is(err, ErrRootOwned) || !errors.Is(err, os.ErrPermission) {
		t.Fatalf("Load() = %v, want ErrRootOwned wrapping the permission error", err)
	}
	if got, ok := RootOwnedPath(err); !ok || got != cfgPath {
		t.Fatalf("RootOwnedPath = %q, %v", got, ok)
	}
	summary, lines := err.(interface{ Diagnostic() (string, []string) }).Diagnostic()
	advice := strings.Join(lines, "\n")
	if summary != "Root owns the signed wrapper configuration" {
		t.Fatalf("summary %q", summary)
	}
	want := `sudo chown -hR "$USER:" ` + dir + " " + filepath.Join(home, ".claude")
	if !strings.Contains(advice, want) {
		t.Fatalf("advice %q does not name %q", advice, want)
	}
}

func TestLoadKeepsTheGenericPermissionMessageOtherwise(t *testing.T) {
	dir := t.TempDir()
	cfgPath, pub := writeSignedFixture(t, dir, validCfg())
	unreadable(t, cfgPath)
	restore := homeowner.OverrideForTest(os.Geteuid(), func(path string) (int, bool) {
		return os.Geteuid(), true // the user's own unreadable file: not a root leftover
	})
	defer restore()

	_, err := Load(cfgPath, pub, false)
	if errors.Is(err, ErrRootOwned) {
		t.Fatalf("own file reported as root-owned: %v", err)
	}
	if summary, _ := err.(interface{ Diagnostic() (string, []string) }).Diagnostic(); summary != "Cannot read the signed wrapper configuration" {
		t.Fatalf("summary %q", summary)
	}
}

// A config kept outside HOME (CLX_CONFIG_PATH elsewhere) is not one of the
// repairable roots, so the command must name the config and signature files.
func TestLoadNamesTheFilesOfARootOwnedConfigOutsideHome(t *testing.T) {
	t.Setenv("HOME", t.TempDir())
	dir := t.TempDir()
	cfgPath, pub := writeSignedFixture(t, dir, validCfg())
	unreadable(t, cfgPath)
	me := os.Geteuid()
	restore := homeowner.OverrideForTest(me, func(path string) (int, bool) {
		switch path {
		case cfgPath:
			return 0, true
		case dir:
			return me, true
		}
		return 0, false
	})
	defer restore()

	_, err := Load(cfgPath, pub, false)
	if !errors.Is(err, ErrRootOwned) {
		t.Fatalf("Load() = %v", err)
	}
	_, lines := err.(interface{ Diagnostic() (string, []string) }).Diagnostic()
	if want := `sudo chown -hR "$USER:" ` + cfgPath + " " + cfgPath + ".sig"; !strings.Contains(strings.Join(lines, "\n"), want) {
		t.Fatalf("advice %v does not name %q", lines, want)
	}
}
