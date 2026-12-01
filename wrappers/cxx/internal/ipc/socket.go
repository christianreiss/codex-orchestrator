package ipc

import "runtime"

// UnixSocketPathLimit is the largest pathname that fits in sockaddr_un.sun_path
// with its terminating NUL. Keep usable paths on their configured filesystem.
func UnixSocketPathLimit() int {
	switch runtime.GOOS {
	case "linux", "android":
		return 107
	default:
		return 103
	}
}
