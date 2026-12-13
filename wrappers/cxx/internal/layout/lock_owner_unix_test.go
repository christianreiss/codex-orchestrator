//go:build !windows

package layout

import (
	"context"
	"os"
	"path/filepath"
	"syscall"
	"testing"
	"time"
)

// pretendOwner makes the lock code see each path as owned by the given uid.
// Tests cannot chown, so this stands in for files another account created.
func pretendOwner(t *testing.T, owners map[string]uint32) {
	t.Helper()
	real := lockFileOwner
	lockFileOwner = func(info os.FileInfo) (uint32, bool) {
		for path, uid := range owners {
			if other, err := os.Lstat(path); err == nil && os.SameFile(info, other) {
				return uid, true
			}
		}
		return real(info)
	}
	t.Cleanup(func() { lockFileOwner = real })
}

func otherUID(t *testing.T) uint32 {
	t.Helper()
	if os.Geteuid() == 0 {
		t.Skip("root opens every file")
	}
	return uint32(os.Geteuid()) + 4242
}

func acquireWithin(t *testing.T, target string) *Lock {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	lock, err := AcquireForTarget(ctx, target)
	if err != nil {
		t.Fatal(err)
	}
	return lock
}

// The same user's processes still exclude each other: one without TMPDIR
// (which therefore names the fixed directory) and one with a private one.
func assertSameUserExcludes(t *testing.T, target, fixed string) {
	t.Helper()
	t.Setenv("TMPDIR", fixed)
	lock := acquireWithin(t, target)
	t.Setenv("TMPDIR", t.TempDir())
	mustNotAcquire(t, target, "a process of the same user took the held layout lock")
	if err := lock.Release(); err != nil {
		t.Fatal(err)
	}
	lock = acquireWithin(t, target)
	t.Setenv("TMPDIR", fixed)
	mustNotAcquire(t, target, "a process of the same user took the held layout lock")
	if err := lock.Release(); err != nil {
		t.Fatal(err)
	}
}

// A lock file at a shared name that another user created is neither a hard
// error nor something to wait for: it is not used at all.
func TestLayoutLockIgnoresSharedFilesOfOtherUsers(t *testing.T) {
	other := otherUID(t)
	for name, plant := range map[string]func(t *testing.T, path string){
		"unreadable": func(t *testing.T, path string) {
			if err := os.WriteFile(path, nil, 0); err != nil {
				t.Fatal(err)
			}
		},
		"held": func(t *testing.T, path string) {
			if err := os.WriteFile(path, nil, 0o644); err != nil {
				t.Fatal(err)
			}
			t.Cleanup(holdRaw(t, path))
		},
		"symlink": func(t *testing.T, path string) {
			if err := os.Symlink("/dev/null", path); err != nil {
				t.Fatal(err)
			}
		},
		"fifo": func(t *testing.T, path string) {
			if err := syscall.Mkfifo(path, 0o666); err != nil {
				t.Fatal(err)
			}
		},
	} {
		t.Run(name, func(t *testing.T) {
			fixed := lockDirFixture(t)
			target := filepath.Join(t.TempDir(), "cxx")
			planted := []string{lockPathForTarget(target), ownLockPathForTarget(target, os.Geteuid())}
			owners := map[string]uint32{}
			for _, path := range planted {
				plant(t, path)
				owners[path] = other
			}
			pretendOwner(t, owners)
			assertSameUserExcludes(t, target, fixed)
		})
	}
}

// Files only this user can open carry the exclusion between its own
// processes; nobody else can open them, so nobody else can hold them.
func TestLayoutLockOwnFileIsPrivate(t *testing.T) {
	otherUID(t)
	fixed := lockDirFixture(t)
	target := filepath.Join(t.TempDir(), "cxx")
	lock := acquireWithin(t, target)
	if err := lock.Release(); err != nil {
		t.Fatal(err)
	}
	info, err := os.Stat(ownLockPathForTarget(target, os.Geteuid()))
	if err != nil {
		t.Fatal(err)
	}
	if got := info.Mode().Perm(); got != 0o600 {
		t.Fatalf("own lock mode=%#o want 0600", got)
	}
	assertSameUserExcludes(t, target, fixed)
}

// Root's file excludes root and users, so a user honours it when root owns
// it and skips it otherwise.
func TestLayoutLockHonoursRootFile(t *testing.T) {
	other := otherUID(t)
	lockDirFixture(t)
	target := filepath.Join(t.TempDir(), "cxx")
	path := ownLockPathForTarget(target, 0)
	if err := os.WriteFile(path, nil, 0o644); err != nil {
		t.Fatal(err)
	}
	release := holdRaw(t, path)
	defer release()

	pretendOwner(t, map[string]uint32{path: 0})
	mustNotAcquire(t, target, "a user ignored root's held layout lock")

	pretendOwner(t, map[string]uint32{path: other})
	acquireWithin(t, target).Release()
}

// Whoever owns the target's directory can change the target anyway, so root
// and that user share the fixed file whichever of them created it.
func TestLayoutLockTrustsTargetOwner(t *testing.T) {
	other := otherUID(t)
	lockDirFixture(t)
	dir := t.TempDir()
	target := filepath.Join(dir, "bin", "cxx")
	path := lockPathForTarget(target)
	if err := os.WriteFile(path, nil, 0o666); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(path, 0o666); err != nil {
		t.Fatal(err)
	}
	release := holdRaw(t, path)
	defer release()
	pretendOwner(t, map[string]uint32{path: other, dir: other})
	mustNotAcquire(t, target, "the target owner's held layout lock was ignored")
}

// The own file stays private even when its name links to a file others can
// open, such as another target's shared lock file.
func TestLayoutLockOwnFileMustBePrivate(t *testing.T) {
	otherUID(t)
	fixed := lockDirFixture(t)
	target := filepath.Join(t.TempDir(), "cxx")
	shared := filepath.Join(fixed, "elsewhere.lock")
	if err := os.WriteFile(shared, nil, 0o666); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(shared, 0o666); err != nil {
		t.Fatal(err)
	}
	if err := os.Link(shared, ownLockPathForTarget(target, os.Geteuid())); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(holdRaw(t, shared))
	assertSameUserExcludes(t, target, fixed)
}
