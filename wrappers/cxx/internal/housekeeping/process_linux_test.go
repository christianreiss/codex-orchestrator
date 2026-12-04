//go:build linux

package housekeeping

import (
	"os"
	"os/exec"
	"path/filepath"
	"testing"
	"time"
)

func TestNativeBusySeesShellLaunchAndExecutableInSpacedDirectory(t *testing.T) {
	// The ps listing is the BSD/macOS path; procps accepts the same arguments.
	for _, viaPS := range []bool{false, true} {
		for _, shell := range []bool{false, true} {
			name := map[bool]string{false: "proc", true: "ps"}[viaPS] + "/" + map[bool]string{false: "binary", true: "shell"}[shell]
			t.Run(name, func(t *testing.T) {
				if viaPS {
					old := processGOOS
					processGOOS = "freebsd"
					t.Cleanup(func() { processGOOS = old })
				}
				assertLiveNativeProcessSeen(t, shell)
			})
		}
	}
}

func assertLiveNativeProcessSeen(t *testing.T, shell bool) {
	dir := filepath.Join(t.TempDir(), "native clients")
	if err := os.MkdirAll(dir, 0700); err != nil {
		t.Fatal(err)
	}
	// A unique synthetic engine keeps this test independent of real agents.
	engine := filepath.Base(filepath.Dir(dir)) + "-housekeeping-fixture"
	binary := filepath.Join(dir, engine)
	var cmd *exec.Cmd
	if shell {
		if err := os.WriteFile(binary, []byte("#!/bin/sh\nread line\n"), 0700); err != nil {
			t.Fatal(err)
		}
		cmd = exec.Command("/bin/sh", binary)
	} else {
		raw, err := os.ReadFile("/bin/sleep")
		if err != nil {
			t.Fatal(err)
		}
		if err = os.WriteFile(binary, raw, 0700); err != nil {
			t.Fatal(err)
		}
		cmd = exec.Command(binary, "60")
	}
	stdin, err := cmd.StdinPipe()
	if err != nil {
		t.Fatal(err)
	}
	defer stdin.Close()
	if err = cmd.Start(); err != nil {
		t.Fatal(err)
	}
	defer func() { _ = cmd.Process.Kill(); _ = cmd.Wait() }()
	deadline := time.Now().Add(2 * time.Second)
	for {
		busy, err := nativeBusy(engine)
		if err != nil {
			t.Fatal(err)
		}
		if busy {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("live native process not found")
		}
		time.Sleep(10 * time.Millisecond)
	}
}
