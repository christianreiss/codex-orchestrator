// Package testhome isolates test fixtures that reach managed user state as
// well as their explicit native home. Only test files import it.
package testhome

import (
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// SocketDir returns a private directory short enough for Unix socket addresses,
// even when TMPDIR or GOTMPDIR is longer than sockaddr_un.sun_path.
func SocketDir(t testing.TB) string {
	t.Helper()
	dir, err := os.MkdirTemp("/tmp", "cxx-test.")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		if err := os.RemoveAll(dir); err != nil {
			t.Error(err)
		}
	})
	return dir
}

func Isolate(t testing.TB) {
	t.Helper()
	dir := SocketDir(t)
	run := filepath.Join(dir, "run")
	if err := os.Mkdir(run, 0o700); err != nil {
		t.Fatal(err)
	}
	t.Setenv("HOME", dir)
	t.Setenv("XDG_RUNTIME_DIR", run)
	for _, key := range []string{
		"XDG_CACHE_HOME", "XDG_CONFIG_HOME", "XDG_STATE_HOME", "XDG_DATA_HOME",
		"CODEX_HOME", "CLAUDE_CONFIG_DIR", "GROK_HOME", "KIMI_CODE_HOME",
		"CXX_GROK_BASE_HOME", "CXX_KIMI_BASE_HOME",
	} {
		t.Setenv(key, "")
	}
}

const runPrefix = "cxx-test-run."

// Run runs a package's tests with a temporary directory of their own and
// removes it afterwards; a TestMain returns through it. Code under test keeps
// some files there on purpose: a layout lock file stays after release, because
// a waiting older release does not notice that it was replaced. Layout locks
// live in /tmp whatever TMPDIR says, so CXX_LAYOUT_LOCK_DIR points them at the
// run's directory too. Without a directory per run those files pile up in the
// system temporary directory.
//
// A test binary that re-executes itself as a helper inherits the directory of
// its parent run and creates none of its own, so a helper that exits from
// inside a test leaves nothing behind.
func Run(m *testing.M) int {
	if strings.HasPrefix(filepath.Base(os.Getenv("TMPDIR")), runPrefix) {
		return m.Run()
	}
	dir, err := os.MkdirTemp("", runPrefix)
	if err != nil {
		fmt.Fprintln(os.Stderr, "testhome:", err)
		return 1
	}
	for _, key := range []string{"TMPDIR", "TMP", "TEMP", "CXX_LAYOUT_LOCK_DIR"} {
		if err := os.Setenv(key, dir); err != nil {
			fmt.Fprintln(os.Stderr, "testhome:", err)
			return 1
		}
	}
	code := m.Run()
	_ = os.RemoveAll(dir)
	return code
}
