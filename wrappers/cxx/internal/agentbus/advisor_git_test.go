//go:build !windows

package agentbus

import (
	"context"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// isolatedGit keeps the developer's own git configuration (signing, hooks,
// templates) out of the fixture repositories.
func isolatedGit(t *testing.T) {
	t.Helper()
	if _, err := exec.LookPath("git"); err != nil {
		t.Skip("git unavailable")
	}
	empty := filepath.Join(t.TempDir(), "gitconfig")
	if err := os.WriteFile(empty, nil, 0o600); err != nil {
		t.Fatal(err)
	}
	for key, value := range map[string]string{
		"GIT_CONFIG_GLOBAL": empty, "GIT_CONFIG_NOSYSTEM": "1",
		"GIT_AUTHOR_NAME": "Fixture", "GIT_AUTHOR_EMAIL": "fixture@example.org",
		"GIT_COMMITTER_NAME": "Fixture", "GIT_COMMITTER_EMAIL": "fixture@example.org",
		// The bundle must ignore a repository named by the caller's environment.
		"GIT_DIR": filepath.Join(t.TempDir(), "elsewhere.git"),
	} {
		t.Setenv(key, value)
	}
}

func git(t *testing.T, dir string, args ...string) string {
	t.Helper()
	cmd := exec.Command("git", append([]string{"-C", dir}, args...)...)
	for _, entry := range os.Environ() {
		if !strings.HasPrefix(entry, "GIT_DIR=") {
			cmd.Env = append(cmd.Env, entry)
		}
	}
	out, err := cmd.CombinedOutput()
	if err != nil {
		t.Fatalf("git %v: %v\n%s", args, err, out)
	}
	return strings.TrimSpace(string(out))
}

func write(t *testing.T, path, body string) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte(body), 0o600); err != nil {
		t.Fatal(err)
	}
}

func TestGitBundle(t *testing.T) {
	isolatedGit(t)
	origin := t.TempDir()
	git(t, origin, "init", "-q", "-b", "main")
	write(t, filepath.Join(origin, "a.txt"), "one\n")
	write(t, filepath.Join(origin, "big.txt"), "small\n")
	git(t, origin, "add", "a.txt", "big.txt")
	git(t, origin, "commit", "-q", "-m", "first")
	repo := filepath.Join(t.TempDir(), "clone")
	git(t, filepath.Dir(repo), "clone", "-q", origin, repo)
	write(t, filepath.Join(repo, "a.txt"), "two\n")
	git(t, repo, "commit", "-q", "-am", "second")
	// Staged, unstaged and untracked changes, one holding a credential.
	write(t, filepath.Join(repo, "a.txt"), "three\npassword=hunter2hunter2\n")
	git(t, repo, "add", "a.txt")
	write(t, filepath.Join(repo, "a.txt"), "four\npassword=hunter2hunter2\n")
	write(t, filepath.Join(repo, "sub", "new.txt"), "untracked\n")
	write(t, filepath.Join(repo, "big.txt"), strings.Repeat("line of a large change\n", 20000))
	bundle, err := buildGitBundle(context.Background(), filepath.Join(repo, "sub"), "fleet workspace of this session", time.Date(2026, 12, 20, 9, 0, 0, 0, time.UTC))
	if err != nil {
		t.Fatal(err)
	}
	text := string(bundle)
	head := git(t, repo, "rev-parse", "HEAD")
	for _, want := range []string{
		"generated_at: 2026-12-20T09:00:00Z\n",
		"directory: " + filepath.Join(repo, "sub") + " (fleet workspace of this session)\n",
		"branch: main\n", "head: " + head + "\n",
		"upstream: origin/main (ahead 1, behind 0, as of the last fetch)\n",
		"## git status --short\nMM a.txt\n M big.txt\n?? sub/\n",
		"## untracked files (1)\nsub/new.txt\n",
		"## git diff HEAD (staged and unstaged)\n", "+four\n", "password=[REDACTED]", "bytes cut]\n",
	} {
		if !strings.Contains(text, want) {
			t.Fatalf("git bundle lacks %q:\n%s\n...\n%s", want, text[:min(len(text), 3000)], text[max(0, len(text)-400):])
		}
	}
	if strings.Contains(text, "hunter2") || len(bundle) > gitBundleDiffLimit+64<<10 {
		t.Fatalf("bundle leaked a secret or exceeded its bound (%d bytes)", len(bundle))
	}
	if _, err := os.Stat(filepath.Join(repo, ".git", "index.lock")); !errors.Is(err, os.ErrNotExist) {
		t.Fatal("bundle left an index lock")
	}

	git(t, repo, "checkout", "-q", "--detach")
	if text, _ := buildGitBundle(context.Background(), repo, "x", time.Now()); !strings.Contains(string(text), "branch: (detached HEAD)\n") {
		t.Fatalf("detached HEAD not reported:\n%s", text)
	}
}

func TestGitBundleWithoutCommitsOrRepository(t *testing.T) {
	isolatedGit(t)
	repo := t.TempDir()
	git(t, repo, "init", "-q", "-b", "main")
	write(t, filepath.Join(repo, "staged.txt"), "staged\n")
	git(t, repo, "add", "staged.txt")
	bundle, err := buildGitBundle(context.Background(), repo, "x", time.Now())
	if err != nil {
		t.Fatal(err)
	}
	for _, want := range []string{"head: (no commits yet)\n", "upstream: none\n", "## git diff --cached (staged; no commits yet)\n", "+staged\n", "## git diff (unstaged)\n(none)\n"} {
		if !strings.Contains(string(bundle), want) {
			t.Fatalf("unborn bundle lacks %q:\n%s", want, bundle)
		}
	}
	if _, err := buildGitBundle(context.Background(), t.TempDir(), "x", time.Now()); !errors.Is(err, errNotGitRepository) {
		t.Fatalf("plain directory: %v", err)
	}
}
