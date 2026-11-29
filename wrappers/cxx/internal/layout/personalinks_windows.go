//go:build windows

package layout

// Windows installs have no multicall persona symlinks to reconcile.
const personaLinksSupported = false

var dirWritable = func(string) bool { return false }
