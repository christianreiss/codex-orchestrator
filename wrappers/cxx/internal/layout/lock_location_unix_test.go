//go:build !windows

package layout

import (
	"context"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/posix"
)

// lockDirFixture points the fixed lock directory at a private one, as
// testhome does for every package, and returns it. HOME moves too.
func lockDirFixture(t *testing.T) string {
	t.Helper()
	dir := t.TempDir()
	t.Setenv("CXX_LAYOUT_LOCK_DIR", dir)
	// The private fallback lives under HOME.
	t.Setenv("HOME", t.TempDir())
	return dir
}

func mustNotAcquire(t *testing.T, target, why string) {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 150*time.Millisecond)
	defer cancel()
	if lock, err := AcquireForTarget(ctx, target); err == nil {
		_ = lock.Release()
		t.Fatal(why)
	}
}

// N-68: processes of one user with different TMPDIRs (cron without one, a
// communicator worker, an interactive shell) must exclude each other.
func TestLayoutLockDoesNotDependOnTMPDIR(t *testing.T) {
	lockDirFixture(t)
	target := filepath.Join(t.TempDir(), "cxx")
	t.Setenv("TMPDIR", t.TempDir())
	held, err := AcquireForTarget(context.Background(), target)
	if err != nil {
		t.Fatal(err)
	}
	t.Setenv("TMPDIR", t.TempDir())
	mustNotAcquire(t, target, "a process with another TMPDIR took the held layout lock")
	if err := held.Release(); err != nil {
		t.Fatal(err)
	}
	lock, err := AcquireForTarget(context.Background(), target)
	if err != nil {
		t.Fatal(err)
	}
	_ = lock.Release()
}

// holdRaw flocks path the way 0.9.251 does, standing in for a running
// process of that release.
func holdRaw(t *testing.T, path string) func() {
	t.Helper()
	f, err := os.OpenFile(path, os.O_CREATE|os.O_RDONLY, 0o666)
	if err != nil {
		t.Fatal(err)
	}
	if err := posix.Flock(int(f.Fd()), posix.LOCK_EX); err != nil {
		t.Fatal(err)
	}
	return func() { _ = f.Close() }
}

// During an update an older process may still hold, or wait for, the lock
// in its own TMPDIR, or in /tmp when it runs without one.
func TestLayoutLockExcludesPreviousReleaseDuringTransition(t *testing.T) {
	fixed := lockDirFixture(t)
	target := filepath.Join(t.TempDir(), "cxx")
	tmp := t.TempDir()
	t.Setenv("TMPDIR", tmp)
	name := filepath.Base(lockPathForTarget(target))

	release := holdRaw(t, filepath.Join(tmp, name))
	mustNotAcquire(t, target, "the lock of an older process with the same TMPDIR was ignored")
	release()

	release = holdRaw(t, filepath.Join(fixed, name))
	mustNotAcquire(t, target, "the lock of an older process without TMPDIR was ignored")
	release()

	lock, err := AcquireForTarget(context.Background(), target)
	if err != nil {
		t.Fatal(err)
	}
	// While the new process holds the lock, an older one waits in either place.
	for _, path := range []string{filepath.Join(tmp, name), filepath.Join(fixed, name)} {
		f, err := os.Open(path)
		if err != nil {
			t.Fatal(err)
		}
		if err := posix.Flock(int(f.Fd()), posix.LOCK_EX|posix.LOCK_NB); err == nil {
			t.Fatalf("%s was free while the layout lock was held", path)
		}
		_ = f.Close()
	}
	if err := lock.Release(); err != nil {
		t.Fatal(err)
	}
	for _, path := range []string{filepath.Join(tmp, name), filepath.Join(fixed, name)} {
		release := holdRaw(t, path)
		release()
		if _, err := os.Stat(path); err != nil {
			t.Fatalf("lock file %s was removed: %v", path, err)
		}
	}
}

// TMPDIR naming the fixed directory, also through a symlink, must not make
// the process wait for itself.
func TestLayoutLockTakesOneFileOnce(t *testing.T) {
	fixed := lockDirFixture(t)
	target := filepath.Join(t.TempDir(), "cxx")
	link := filepath.Join(t.TempDir(), "tmp-link")
	if err := os.Symlink(fixed, link); err != nil {
		t.Fatal(err)
	}
	for _, tmp := range []string{fixed, fixed + "/", link} {
		t.Setenv("TMPDIR", tmp)
		ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
		lock, err := AcquireForTarget(ctx, target)
		cancel()
		if err != nil {
			t.Fatalf("TMPDIR=%s: %v", tmp, err)
		}
		_ = lock.Release()
	}
}

// A fixed directory this process cannot create the lock in (a sandbox that
// leaves /tmp read-only to it) falls back to the private file under HOME and
// the TMPDIR file, which is what such a process used before.
func TestLayoutLockFallsBackWhenFixedDirectoryRefusesCreation(t *testing.T) {
	if os.Geteuid() == 0 {
		t.Skip("root ignores directory permissions")
	}
	fixed := lockDirFixture(t)
	if err := os.Chmod(fixed, 0o555); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.Chmod(fixed, 0o755) })
	target := filepath.Join(t.TempDir(), "cxx")
	tmp := t.TempDir()
	t.Setenv("TMPDIR", tmp)
	lock, err := AcquireForTarget(context.Background(), target)
	if err != nil {
		t.Fatalf("no lock without a writable fixed directory: %v", err)
	}
	mustNotAcquire(t, target, "the TMPDIR lock was not held")
	if err := lock.Release(); err != nil {
		t.Fatal(err)
	}
	// An existing file of this user's that it may not open is refused, not
	// bypassed.
	if err := os.Chmod(fixed, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(lockPathForTarget(target), nil, 0o200); err != nil {
		t.Fatal(err)
	}
	if lock, err := AcquireForTarget(context.Background(), target); err == nil {
		_ = lock.Release()
		t.Fatal("an unreadable fixed lock file was bypassed")
	}
}
