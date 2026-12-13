//go:build !windows

package agentbus

import "syscall"

// freezeDaemonProcess stops pid until the returned thaw runs. Only the main
// process is stopped; its native children keep running.
func freezeDaemonProcess(pid int) (func(), error) {
	if err := syscall.Kill(pid, syscall.SIGSTOP); err != nil {
		return nil, err
	}
	return func() { _ = syscall.Kill(pid, syscall.SIGCONT) }, nil
}
