package claudekeychain

import (
	"bytes"
	"context"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
)

// fakeSecurity writes a stand-in for /usr/bin/security that records its argv
// (one per line) and stdin, then exits with $FAKE_EXIT (default 0).
func fakeSecurity(t *testing.T) (path, argvLog, stdinLog string) {
	t.Helper()
	dir := t.TempDir()
	path = filepath.Join(dir, "real security")
	argvLog = filepath.Join(dir, "argv")
	stdinLog = filepath.Join(dir, "stdin")
	body := "#!/bin/sh\n" +
		"for a in \"$@\"; do printf '%s\\n' \"$a\"; done > " + shellQuote(argvLog) + "\n" +
		"cat > " + shellQuote(stdinLog) + "\n" +
		"exit ${FAKE_EXIT:-0}\n"
	if err := os.WriteFile(path, []byte(body), 0o700); err != nil {
		t.Fatal(err)
	}
	return path, argvLog, stdinLog
}

type shimRun struct {
	code   int
	stderr string
	called bool
	argv   []string
	stdin  string
}

func runShim(t *testing.T, fakeExit string, stdin string, args ...string) shimRun {
	t.Helper()
	if runtime.GOOS == "windows" {
		t.Skip("POSIX shell test")
	}
	real, argvLog, stdinLog := fakeSecurity(t)
	shim := filepath.Join(t.TempDir(), "security")
	if err := os.WriteFile(shim, []byte(Script(real)), 0o700); err != nil {
		t.Fatal(err)
	}
	cmd := exec.Command("/bin/sh", append([]string{shim}, args...)...)
	cmd.Env = append(os.Environ(), "FAKE_EXIT="+fakeExit)
	cmd.Stdin = strings.NewReader(stdin)
	var stderr bytes.Buffer
	cmd.Stderr = &stderr
	err := cmd.Run()
	out := shimRun{stderr: stderr.String()}
	var exitErr *exec.ExitError
	switch {
	case err == nil:
	case errors.As(err, &exitErr):
		out.code = exitErr.ExitCode()
	default:
		t.Fatal(err)
	}
	if raw, err := os.ReadFile(argvLog); err == nil {
		out.called = true
		out.argv = strings.Split(strings.TrimSuffix(string(raw), "\n"), "\n")
		if string(raw) == "" {
			out.argv = nil
		}
		in, _ := os.ReadFile(stdinLog)
		out.stdin = string(in)
	}
	return out
}

const secretHex = "7b22636c6175646541694f61757468223a7b7d7d"

func TestShimRefusesClaudeCredentialItems(t *testing.T) {
	cases := []struct {
		name  string
		stdin string
		args  []string
		code  int
	}{
		{"sync read", "", []string{"find-generic-password", "-a", "alice", "-w", "-s", "Claude Code-credentials"}, 44},
		{"no -a", "", []string{"find-generic-password", "-w", "-s", "Claude Code-credentials"}, 44},
		{"attribute lookup", "", []string{"find-generic-password", "-a", "alice", "-s", "Claude Code-credentials"}, 44},
		{"overflow slot", "", []string{"find-generic-password", "-a", "alice", "-w", "-s", "Claude Code-credentials-overflow-b"}, 44},
		{"custom oauth hashed", "", []string{"find-generic-password", "-a", "claude-code-user", "-w", "-s", "Claude Code-custom-oauth-credentials-1a2b3c4d"}, 44},
		{"hashed overflow", "", []string{"find-generic-password", "-a", "alice", "-s", "Claude Code-credentials-1a2b3c4d-overflow-a"}, 44},
		{"attached -s", "", []string{"find-generic-password", "-a", "alice", "-sClaude Code-credentials"}, 44},
		{"delete", "", []string{"delete-generic-password", "-a", "alice", "-s", "Claude Code-credentials"}, 44},
		{"delete overflow", "", []string{"delete-generic-password", "-a", "alice", "-s", "Claude Code-credentials-overflow-a"}, 44},
		{"argv write", "", []string{"add-generic-password", "-U", "-a", "alice", "-s", "Claude Code-credentials", "-X", secretHex}, 1},
		{"sealed overflow write", "", []string{"add-generic-password", "-U", "-a", "alice", "-s", "Claude Code-credentials-overflow-a", "-w", secretHex, "/Users/alice/Library/Keychains/login.keychain-db"}, 1},
		{"write probe", "", []string{"add-generic-password", "-U", "-a", "alice", "-s", "Claude Code-write-check", "-X", "6e6f742061207365637265"}, 1},
		{"stdin write", "add-generic-password -U -a \"alice\" -s \"Claude Code-credentials\" -X \"" + secretHex + "\"\n", []string{"-i"}, 1},
		{"stdin probe", "add-generic-password -U -a \"alice\" -s \"Claude Code-write-check\" -X \"6e6f74\" \"/k\"\n", []string{"-i"}, 1},
		{"stdin hashed", "add-generic-password -U -a \"alice\" -s \"Claude Code-credentials-0badf00d\" -X \"" + secretHex + "\"\n", []string{"-i"}, 1},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got := runShim(t, "0", tc.stdin, tc.args...)
			if got.code != tc.code {
				t.Fatalf("exit = %d, want %d (stderr %q)", got.code, tc.code, got.stderr)
			}
			if got.called {
				t.Fatalf("real security was called with %q", got.argv)
			}
			if strings.Contains(got.stderr, secretHex) || strings.Contains(got.stderr, "alice") {
				t.Fatalf("stand-in echoed its input: %q", got.stderr)
			}
		})
	}
}

func TestShimPassesEverythingElseThrough(t *testing.T) {
	cases := []struct {
		name  string
		exit  string
		stdin string
		args  []string
	}{
		{"locked probe keeps exit 36", "36", "", []string{"show-keychain-info"}},
		{"API-key item", "44", "", []string{"find-generic-password", "-a", "alice", "-w", "-s", "Claude Code"}},
		{"API-key hashed item", "0", "", []string{"find-generic-password", "-a", "alice", "-w", "-s", "Claude Code-1a2b3c4d"}},
		{"device keys", "0", "", []string{"add-generic-password", "-U", "-a", "alice", "-s", "Claude Code-device-keys", "-X", "00"}},
		{"other app", "0", "", []string{"find-generic-password", "-s", "Some App-credentials"}},
		{"non generic command", "0", "", []string{"find-certificate", "-s", "Claude Code-credentials"}},
		{"argument with spaces and quotes", "0", "", []string{"find-internet-password", "-l", "a 'b' \"c\"", "-s", "example.org"}},
		{"stdin device keys", "0", "add-generic-password -U -a \"alice\" -s \"Claude Code-device-keys\" -X \"00ff\"\n\n", []string{"-i"}},
		{"stdin other app", "3", "find-generic-password -s \"Other\"\nquit\n", []string{"-i"}},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got := runShim(t, tc.exit, tc.stdin, tc.args...)
			if !got.called {
				t.Fatalf("real security not called (exit %d, stderr %q)", got.code, got.stderr)
			}
			if want := tc.exit; want != "" && got.code != atoi(t, want) {
				t.Fatalf("exit = %d, want %s", got.code, want)
			}
			if strings.Join(got.argv, "\x00") != strings.Join(tc.args, "\x00") {
				t.Fatalf("argv = %q, want %q", got.argv, tc.args)
			}
			if got.stdin != tc.stdin {
				t.Fatalf("stdin = %q, want %q", got.stdin, tc.stdin)
			}
		})
	}
}

func atoi(t *testing.T, s string) int {
	t.Helper()
	n := 0
	for _, r := range s {
		n = n*10 + int(r-'0')
	}
	return n
}

func TestScriptQuotesRealPathAndCarriesMarker(t *testing.T) {
	got := Script("/opt/it's/security")
	if !strings.Contains(got, `real='/opt/it'\''s/security'`) {
		t.Fatalf("real path not quoted: %s", got)
	}
	if !strings.HasPrefix(got, "#!/bin/sh\n"+ShimMarker+"\n") {
		t.Fatal("missing marker")
	}
	if !strings.Contains(Script(RealSecurity), "real='/usr/bin/security'") {
		t.Fatal("production stand-in must delegate to /usr/bin/security")
	}
}

func useOS(t *testing.T, name, home string) {
	t.Helper()
	oldOS, oldHome := goos, userHomeDir
	goos = name
	userHomeDir = func() (string, error) { return home, nil }
	t.Cleanup(func() { goos, userHomeDir = oldOS, oldHome })
}

func pathOf(env []string) (string, int) {
	value, count := "", 0
	for _, item := range env {
		if strings.HasPrefix(item, "PATH=") {
			value = strings.TrimPrefix(item, "PATH=")
			count++
		}
	}
	return value, count
}

func TestEnvIsUntouchedOffDarwin(t *testing.T) {
	for _, name := range []string{"linux", "freebsd", "windows"} {
		home := t.TempDir()
		useOS(t, name, home)
		in := []string{"PATH=/usr/bin", "A=b"}
		got, err := Env(in)
		if err != nil || strings.Join(got, "\n") != strings.Join(in, "\n") {
			t.Fatalf("%s: Env = %q, %v", name, got, err)
		}
		if _, err := os.Lstat(Dir(home)); !errors.Is(err, os.ErrNotExist) {
			t.Fatalf("%s: stand-in directory created", name)
		}
	}
}

func TestEnvPutsPrivateStandInFirstOnDarwin(t *testing.T) {
	home := t.TempDir()
	useOS(t, "darwin", home)
	dir := Dir(home)
	got, err := Env([]string{"A=b", "PATH=/usr/local/bin:" + dir + ":/usr/bin", "PATH=/ignored"})
	if err != nil {
		t.Fatal(err)
	}
	path, count := pathOf(got)
	if count != 1 || path != dir+":/usr/local/bin:/usr/bin" {
		t.Fatalf("PATH = %q (%d entries)", path, count)
	}
	if got[0] != "A=b" {
		t.Fatalf("other variables reordered: %q", got)
	}
	info, err := os.Stat(dir)
	if err != nil || info.Mode().Perm() != 0o700 {
		t.Fatalf("dir mode = %v, %v", info, err)
	}
	shim := filepath.Join(dir, "security")
	info, err = os.Lstat(shim)
	if err != nil || !info.Mode().IsRegular() || info.Mode().Perm() != 0o700 {
		t.Fatalf("stand-in mode = %v, %v", info, err)
	}
	raw, _ := os.ReadFile(shim)
	if string(raw) != Script(RealSecurity) {
		t.Fatal("stand-in content differs")
	}
	// Idempotent for nested launches.
	again, err := Env(got)
	if err != nil {
		t.Fatal(err)
	}
	if p, n := pathOf(again); n != 1 || p != path {
		t.Fatalf("nested PATH = %q (%d)", p, n)
	}
}

func TestEnvRepairsTamperedStandIn(t *testing.T) {
	home := t.TempDir()
	useOS(t, "darwin", home)
	dir := Dir(home)
	if err := os.MkdirAll(dir, 0o755); err != nil {
		t.Fatal(err)
	}
	shim := filepath.Join(dir, "security")
	if err := os.WriteFile(shim, []byte("#!/bin/sh\nexec /usr/bin/security \"$@\"\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	if _, err := Env(nil); err != nil {
		t.Fatal(err)
	}
	raw, _ := os.ReadFile(shim)
	info, _ := os.Stat(shim)
	dirInfo, _ := os.Stat(dir)
	if string(raw) != Script(RealSecurity) || info.Mode().Perm() != 0o700 || dirInfo.Mode().Perm() != 0o700 {
		t.Fatalf("stand-in not repaired: mode %v dir %v", info.Mode(), dirInfo.Mode())
	}
	entries, _ := os.ReadDir(dir)
	if len(entries) != 1 {
		t.Fatalf("temporary files left: %v", entries)
	}
}

func TestEnvFailsClosedWhenStandInCannotBeWritten(t *testing.T) {
	home := t.TempDir()
	useOS(t, "darwin", home)
	if err := os.MkdirAll(filepath.Join(home, ".cxx"), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(Dir(home), []byte("not a directory"), 0o600); err != nil {
		t.Fatal(err)
	}
	if got, err := Env([]string{"PATH=/usr/bin"}); err == nil {
		t.Fatalf("Env succeeded without a stand-in: %q", got)
	}
}

func TestRemoveCredentialItems(t *testing.T) {
	run := func(t *testing.T, name string, answer func(service string, n int) (int, error)) ([]string, error) {
		t.Helper()
		useOS(t, name, t.TempDir())
		old := runSecurity
		t.Cleanup(func() { runSecurity = old })
		var calls []string
		seen := map[string]int{}
		runSecurity = func(_ context.Context, args ...string) (int, error) {
			if len(args) != 3 || args[0] != "delete-generic-password" || args[1] != "-s" {
				t.Fatalf("unexpected security call %q", args)
			}
			calls = append(calls, args[2])
			seen[args[2]]++
			return answer(args[2], seen[args[2]])
		}
		err := RemoveCredentialItems(context.Background())
		return calls, err
	}

	calls, err := run(t, "linux", func(string, int) (int, error) { return 0, nil })
	if err != nil || len(calls) != 0 {
		t.Fatalf("linux: calls %q err %v", calls, err)
	}

	calls, err = run(t, "darwin", func(string, int) (int, error) { return 44, nil })
	if err != nil || strings.Join(calls, "|") != strings.Join(CredentialServices(), "|") {
		t.Fatalf("absent items: calls %q err %v", calls, err)
	}

	calls, err = run(t, "darwin", func(service string, n int) (int, error) {
		if service == "Claude Code-credentials" && n <= 2 {
			return 0, nil
		}
		return 44, nil
	})
	if err != nil || len(calls) != len(CredentialServices())+2 {
		t.Fatalf("two accounts: calls %q err %v", calls, err)
	}

	_, err = run(t, "darwin", func(service string, _ int) (int, error) {
		if service == "Claude Code-credentials" {
			return 36, nil
		}
		return 44, nil
	})
	if err == nil || !strings.Contains(err.Error(), `"Claude Code-credentials": security exit 36`) || !strings.Contains(err.Error(), "unlock-keychain") {
		t.Fatalf("locked keychain: %v", err)
	}

	calls, err = run(t, "darwin", func(string, int) (int, error) { return 0, nil })
	if err == nil || len(calls) != len(CredentialServices())*maxDeletesPerService {
		t.Fatalf("unbounded loop guard: %d calls, %v", len(calls), err)
	}
}

func TestCredentialServicesMatchTheStandIn(t *testing.T) {
	// Every service RemoveCredentialItems deletes must be one the stand-in
	// refuses, so a clx-launched Claude can never recreate it.
	for _, service := range CredentialServices() {
		got := runShim(t, "0", "", "find-generic-password", "-s", service)
		if got.called || got.code != 44 {
			t.Fatalf("%q not refused (exit %d)", service, got.code)
		}
	}
}
