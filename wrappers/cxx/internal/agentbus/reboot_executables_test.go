package agentbus

import (
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"testing"

	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/rebootresume"
)

func TestOnlyFinishedRebootJobsLoseTheirFrozenBinary(t *testing.T) {
	if runtime.GOOS != "linux" {
		t.Skip("planned reboots are Linux only")
	}
	old := rebootExecutables
	t.Cleanup(func() { rebootExecutables = old })
	rebootExecutables = t.TempDir()
	j := rebootresume.Journal{Dir: t.TempDir()}
	const id = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa"
	jobs := map[string]string{"0": "armed", "1": "running", "2": "finished", "3": "failed", "4": "disarmed", "5": "finished"}
	sleep, err := exec.LookPath("sleep")
	if err != nil {
		t.Skip(err)
	}
	binary, err := os.ReadFile(sleep)
	if err != nil {
		t.Fatal(err)
	}
	for digit, state := range jobs {
		r := rebootresume.Record{ID: id + digit, Engine: "codex", NativeID: id + digit, SessionID: id + digit, Address: "agent:" + id + digit, BootID: id + digit,
			Reason: "kernel", Continuation: "go on", Home: "/home/test", Cwd: "/srv", Executable: rebootExecutable(id + digit), State: state}
		if err := j.Save(&r); err != nil {
			t.Fatal(err)
		}
		if err := os.MkdirAll(filepath.Dir(r.Executable), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(r.Executable, binary, 0o755); err != nil {
			t.Fatal(err)
		}
	}
	// A child of job 5 still runs from its frozen binary.
	child := exec.Command(rebootExecutable(id+"5"), "60")
	if err := child.Start(); err != nil {
		t.Fatal(err)
	}
	defer func() { _ = child.Process.Kill(); _ = child.Wait() }()
	if err := dropRebootExecutables(j); err != nil {
		t.Fatal(err)
	}
	for digit, kept := range map[string]bool{"0": true, "1": true, "2": false, "3": false, "4": false, "5": true} {
		if _, err := os.Stat(rebootExecutable(id + digit)); (err == nil) != kept {
			t.Errorf("%s job: binary kept = %v, want %v", jobs[digit], err == nil, kept)
		}
		if _, err := j.Read(id + digit); err != nil {
			t.Errorf("journal of job %s is gone: %v", digit, err)
		}
	}
}
