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
	jobs := map[string]string{"0": "armed", "1": "running", "2": "finished", "3": "failed", "4": "disarmed", "5": "finished", "6": "expired", "7": "consumed"}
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
	// A consumed job that never ran needs the operator; an expired one is over.
	for digit, kept := range map[string]bool{"0": true, "1": true, "2": false, "3": false, "4": false, "5": true, "6": false, "7": true} {
		if _, err := os.Stat(rebootExecutable(id + digit)); (err == nil) != kept {
			t.Errorf("%s job: binary kept = %v, want %v", jobs[digit], err == nil, kept)
		}
		if _, err := j.Read(id + digit); err != nil {
			t.Errorf("journal of job %s is gone: %v", digit, err)
		}
	}
}

// A request the journal refuses (here: another job is armed) leaves no
// frozen binary behind. It has no record, so nothing would remove it later,
// and an agent retrying with fresh ids would fill the disk. An accepted
// request keeps its copy.
func TestRefusedRebootRequestLeavesNoFrozenBinary(t *testing.T) {
	if runtime.GOOS != "linux" {
		t.Skip("planned reboots are Linux only")
	}
	old := rebootExecutables
	t.Cleanup(func() { rebootExecutables = old })
	rebootExecutables = t.TempDir()
	dir := t.TempDir()
	j := rebootresume.Journal{Dir: dir, Cron: filepath.Join(t.TempDir(), "cron")}
	record := func(id string) rebootresume.Record {
		return rebootresume.Record{ID: id, Engine: "codex", NativeID: id, SessionID: id, Address: "agent:" + id, BootID: id,
			Reason: "kernel", Continuation: "go on", Home: "/home/test", Cwd: "/srv", Executable: rebootExecutable(id)}
	}
	const pending, refused = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa0", "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1"
	first := record(pending)
	if err := stageReboot(j, &first); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(rebootExecutable(pending)); err != nil {
		t.Fatalf("an accepted request lost its frozen binary: %v", err)
	}
	second := record(refused)
	if err := stageReboot(j, &second); err == nil {
		t.Fatal("a second request was staged while one is pending")
	}
	if _, err := os.Stat(filepath.Dir(rebootExecutable(refused))); !os.IsNotExist(err) {
		t.Fatalf("a refused request left its frozen binary: %v", err)
	}
	if _, err := os.Stat(rebootExecutable(pending)); err != nil {
		t.Fatalf("the refusal removed the pending job's binary: %v", err)
	}
}
