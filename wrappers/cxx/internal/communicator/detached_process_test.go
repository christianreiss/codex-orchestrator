package communicator

import (
	"os"
	"syscall"
	"time"
)

// killDetached ends a daemon this test process did not start itself and waits
// until it is gone. Without the wait it can still write into its home while the
// test cleanup removes that directory.
func killDetached(pid int) {
	p, err := os.FindProcess(pid)
	if err != nil {
		return
	}
	_ = p.Kill()
	for deadline := time.Now().Add(5 * time.Second); p.Signal(syscall.Signal(0)) == nil && time.Now().Before(deadline); {
		time.Sleep(5 * time.Millisecond)
	}
}
