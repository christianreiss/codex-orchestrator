//go:build !windows

package layout

import "golang.org/x/sys/unix"

const personaLinksSupported = true

// dirWritable asks the kernel whether this process may create and remove
// entries in dir; it is a seam so tests can model a root-owned directory even
// when they run as root. A read-only mount answers EROFS and counts as
// unwritable.
var dirWritable = func(dir string) bool {
	return unix.Access(dir, unix.W_OK|unix.X_OK) == nil
}
