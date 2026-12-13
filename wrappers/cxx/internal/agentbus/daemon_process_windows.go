//go:build windows

package agentbus

import "os/exec"

func stopDaemonProcess(cmd *exec.Cmd, done <-chan error) { _ = cmd.Process.Kill(); <-done }
