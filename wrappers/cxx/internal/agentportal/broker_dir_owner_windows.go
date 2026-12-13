//go:build windows

package agentportal

import "os"

// Windows has no /tmp broker directories to sweep (the broker uses Unix
// sockets only where the platform supports them); nothing is ever removed.
func ownedByCurrentUser(os.FileInfo) bool { return false }
