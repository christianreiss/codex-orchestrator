package communicator

import (
	"context"
	"os"
	"path/filepath"
	"testing"
	"time"
)

// countLocalWakes counts local wakes until quiet passes without one.
func countLocalWakes(s *server, changed <-chan struct{}, quiet time.Duration) (int, <-chan struct{}) {
	n := 0
	for {
		select {
		case <-changed:
			n++
			changed = s.localChanges()
		case <-time.After(quiet):
			return n, changed
		}
	}
}

// GOBUS-18: the owner watches the directories of the signed config and the
// auth file. Only those files (and the config signature) wake it; native
// homes see many other writes, which must not cost a pass each.
func TestSyncWatchIgnoresUnrelatedFilesAndSettlesBursts(t *testing.T) {
	root := t.TempDir()
	configDir := filepath.Join(root, "config")
	authDir := filepath.Join(root, "native")
	for _, dir := range []string{configDir, authDir} {
		if err := os.Mkdir(dir, 0o700); err != nil {
			t.Fatal(err)
		}
	}
	job := syncJob{Engine: "codex", Config: filepath.Join(configDir, "cdx.json"), AuthPath: filepath.Join(authDir, "auth.json"), Env: map[string]string{"HOME": root}}
	s := &server{fallback: true, jobs: map[string]syncJob{"job": job}}
	state := s.stateLocked(job)
	state.nextContent = time.Now().Add(time.Hour)
	state.born = time.Now().Add(-time.Hour)
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() { defer close(done); s.syncLoop(ctx) }()
	defer func() { cancel(); <-done }()

	write := func(path string) {
		t.Helper()
		if err := os.WriteFile(path, []byte(time.Now().String()), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	// Wait until both directories are watched: a write of each watched file
	// must wake local observers.
	for _, path := range []string{job.Config, job.AuthPath} {
		deadline := time.Now().Add(5 * time.Second)
		for {
			changed := s.localChanges()
			write(path)
			if n, _ := countLocalWakes(s, changed, 300*time.Millisecond); n > 0 {
				break
			}
			if time.Now().After(deadline) {
				t.Fatalf("a write of %s never woke the owner", path)
			}
		}
	}
	_, changed := countLocalWakes(s, s.localChanges(), 300*time.Millisecond)

	for range 10 {
		write(filepath.Join(authDir, "history.jsonl"))
		write(filepath.Join(configDir, "notes.txt"))
	}
	if n, _ := countLocalWakes(s, changed, 500*time.Millisecond); n != 0 {
		t.Fatalf("unrelated files woke the owner %d times", n)
	}

	changed = s.localChanges()
	for range 20 {
		write(job.Config)
		write(job.Config + ".sig")
	}
	if n, _ := countLocalWakes(s, changed, 500*time.Millisecond); n == 0 || n > 2 {
		t.Fatalf("a burst of 40 config writes woke the owner %d times, want 1 or 2", n)
	}
}

// Ignored events must not hold off the 2 s poll that adds a watch for a
// directory that did not exist yet: native homes are written all the time.
func TestIgnoredWatchEventsDoNotDelayCoverageRepair(t *testing.T) {
	root := t.TempDir()
	configDir := filepath.Join(root, "config")
	authDir := filepath.Join(root, "native")
	if err := os.Mkdir(configDir, 0o700); err != nil {
		t.Fatal(err)
	}
	job := syncJob{Engine: "codex", Config: filepath.Join(configDir, "cdx.json"), AuthPath: filepath.Join(authDir, "auth.json"), Env: map[string]string{"HOME": root}}
	s := &server{fallback: true, jobs: map[string]syncJob{"job": job}}
	state := s.stateLocked(job)
	state.nextContent = time.Now().Add(time.Hour)
	state.born = time.Now().Add(-time.Hour)
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() { defer close(done); s.syncLoop(ctx) }()
	defer func() { cancel(); <-done }()

	// Wait until the config directory is watched; the auth directory cannot be.
	deadline := time.Now().Add(5 * time.Second)
	for {
		changed := s.localChanges()
		if err := os.WriteFile(job.Config, []byte(time.Now().String()), 0o600); err != nil {
			t.Fatal(err)
		}
		if n, _ := countLocalWakes(s, changed, 300*time.Millisecond); n > 0 {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("the config directory was never watched")
		}
	}
	// Native writes in the watched directory, more often than the poll.
	noise, stopNoise := make(chan struct{}), make(chan struct{})
	go func() {
		defer close(noise)
		for {
			select {
			case <-stopNoise:
				return
			case <-time.After(100 * time.Millisecond):
				_ = os.WriteFile(filepath.Join(configDir, "history.jsonl"), []byte(time.Now().String()), 0o600)
			}
		}
	}()
	defer func() { close(stopNoise); <-noise }()

	time.Sleep(300 * time.Millisecond)
	if err := os.Mkdir(authDir, 0o700); err != nil {
		t.Fatal(err)
	}
	deadline = time.Now().Add(6 * time.Second)
	for {
		changed := s.localChanges()
		if err := os.WriteFile(job.AuthPath, []byte(time.Now().String()), 0o600); err != nil {
			t.Fatal(err)
		}
		if n, _ := countLocalWakes(s, changed, 300*time.Millisecond); n > 0 {
			return
		}
		if time.Now().After(deadline) {
			t.Fatal("the new auth directory was never watched while other files kept changing")
		}
	}
}
