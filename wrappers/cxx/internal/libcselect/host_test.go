package libcselect

import (
	"context"
	"os"
	"path/filepath"
	"runtime"
	"testing"
)

func script(t *testing.T, path, body string) {
	t.Helper()
	if err := os.WriteFile(path, []byte("#!/bin/sh\n"+body+"\n"), 0o755); err != nil {
		t.Fatal(err)
	}
}

func TestIdentifyGNU(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("shell scripts")
	}
	ctx := context.Background()
	t.Run("modern loader answers --version", func(t *testing.T) {
		dir := t.TempDir()
		script(t, filepath.Join(dir, "ld"), `echo "ld.so (GNU libc) stable release version 2.42."`)
		if out, ok := identifyGNU(ctx, filepath.Join(dir, "ld")); !ok || out == "" {
			t.Fatalf("identifyGNU = %q, %v", out, ok)
		}
	})
	t.Run("glibc 2.17 loader falls back to libc.so.6 beside its real file", func(t *testing.T) {
		dir := t.TempDir()
		lib := filepath.Join(dir, "usr", "lib64")
		if err := os.MkdirAll(lib, 0o755); err != nil {
			t.Fatal(err)
		}
		// Exact CentOS 7 / XCP-ng 8.3 behaviour: --version is taken as a program.
		script(t, filepath.Join(lib, "ld-2.17.so"), `echo "--version: error while loading shared libraries: --version: cannot open shared object file" >&2; exit 127`)
		script(t, filepath.Join(lib, "libc.so.6"), `echo "GNU C Library (GNU libc) stable release version 2.17, by Roland McGrath et al."`)
		link := filepath.Join(dir, "ld-linux-x86-64.so.2")
		if err := os.Symlink(filepath.Join(lib, "ld-2.17.so"), link); err != nil {
			t.Fatal(err)
		}
		if out, ok := identifyGNU(ctx, link); !ok || out == "" {
			t.Fatalf("identifyGNU = %q, %v", out, ok)
		}
	})
	t.Run("no glibc evidence", func(t *testing.T) {
		dir := t.TempDir()
		script(t, filepath.Join(dir, "ld"), `echo "musl libc (x86_64)"; exit 1`)
		if _, ok := identifyGNU(ctx, filepath.Join(dir, "ld")); ok {
			t.Fatal("non-glibc loader identified as glibc")
		}
	})
}
