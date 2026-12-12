package housekeeping

import (
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"
)

// startClaude runs a stand-in whose process looks like Claude's.
func startClaude(t *testing.T, args ...string) int {
	t.Helper()
	cat, err := exec.LookPath("cat")
	if err != nil {
		t.Skip("cat is missing")
	}
	cmd := exec.Command(cat)
	// cat without arguments waits for input; the kernel shows these instead.
	cmd.Args = append([]string{"/opt/claude"}, args...)
	if len(args) > 0 {
		sh, err := exec.LookPath("sh")
		if err != nil {
			t.Skip("sh is missing")
		}
		cmd = exec.Command(sh)
		script := filepath.Join(t.TempDir(), "claude")
		if err = os.WriteFile(script, []byte("read -r _\n"), 0700); err != nil {
			t.Fatal(err)
		}
		cmd.Args = append([]string{"sh", script}, args...)
	}
	in, err := cmd.StdinPipe()
	if err != nil {
		t.Fatal(err)
	}
	cmd.Stdout = io.Discard
	if err = cmd.Start(); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { in.Close(); _ = cmd.Wait() })
	return cmd.Process.Pid
}

func TestClaudeLiveMatchesProcessesToSessions(t *testing.T) {
	root := t.TempDir()
	var mine []int
	listNative = func(engine string) ([]nativeProcess, error) {
		all, err := nativeProcesses(engine)
		var own []nativeProcess
		for _, p := range all {
			for _, pid := range mine {
				if p.pid == pid {
					own = append(own, p)
				}
			}
		}
		return own, err
	}
	t.Cleanup(func() { listNative = nativeProcesses })
	live := func() liveSessions {
		t.Helper()
		l, err := claudeLive(root)
		if err != nil {
			t.Fatal(err)
		}
		return l
	}
	register := func(pid int, id, start string) {
		t.Helper()
		if err := writeJSON(filepath.Join(root, "sessions", strconv.Itoa(pid)+".json"), map[string]any{"pid": pid, "sessionId": id, "procStart": start}); err != nil {
			t.Fatal(err)
		}
	}
	window := startClaude(t)
	mine = []int{window}
	deadline := time.Now().Add(5 * time.Second)
	for len(live().unknown) == 0 && time.Now().Before(deadline) {
		time.Sleep(5 * time.Millisecond) // until the stand-in has replaced the test binary
	}
	if l := live(); len(l.unknown) != 1 || !strings.Contains(l.unknown[0], "claude") {
		t.Fatalf("a process without an entry must be unknown: %+v", l)
	}
	start := processStartTicks("/proc/" + strconv.Itoa(window))
	register(window, idOld, start+"1")
	if l := live(); len(l.unknown) != 1 || !l.ids[idOld] {
		t.Fatalf("entry of an earlier process with this pid: %+v", l)
	}
	register(window, idOld, start)
	if l := live(); len(l.unknown) != 0 || !l.ids[idOld] {
		t.Fatalf("registered: %+v", l)
	}
	register(window, idKeep, start) // /resume inside the running process
	if l := live(); len(l.unknown) != 0 || !l.ids[idKeep] || l.ids[idOld] {
		t.Fatalf("moved on to another session: %+v", l)
	}
	_ = os.WriteFile(filepath.Join(root, "sessions", strconv.Itoa(window)+".json"), []byte(`{"pid":`), 0600)
	if l := live(); len(l.unknown) != 1 {
		t.Fatalf("half-written entry: %+v", l)
	}
	register(window, idKeep, start)
	register(999999999, idOther, "1") // another pid namespace sharing the home
	if l := live(); !l.ids[idOther] {
		t.Fatalf("invisible process: %+v", l)
	}
	resumed := startClaude(t, "--model", "m", "--resume", strings.ToUpper(idChild))
	server := startClaude(t, "mcp", "serve")
	print := startClaude(t, "-p", "look at --resume")
	mine = []int{window, resumed, server, print}
	for len(live().unknown) == 0 && time.Now().Before(deadline) {
		time.Sleep(5 * time.Millisecond)
	}
	if l := live(); !l.ids[idChild] || len(l.unknown) != 1 || !strings.Contains(l.unknown[0], strconv.Itoa(print)) {
		t.Fatalf("by argument: %+v", l)
	}
}
