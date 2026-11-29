//go:build !windows

package secretstore

import (
	"bufio"
	"bytes"
	"context"
	"errors"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"testing"
)

const helperBase, helperArgs = "SECRETSTORE_EXEC_HELPER_BASE", "SECRETSTORE_EXEC_HELPER_ARGS"

// TestExecHelperProcess is the process the real tests below start: it runs
// `secret exec` against their test orchestrator with the real syscall.Exec.
func TestExecHelperProcess(t *testing.T) {
	base := os.Getenv(helperBase)
	if base == "" {
		return
	}
	args := strings.Split(os.Getenv(helperArgs), "\x1f")
	os.Unsetenv(helperBase)
	os.Unsetenv(helperArgs)
	connectFleet = func(context.Context, string) (*http.Client, string, string, error) {
		return &http.Client{}, base, "test", nil
	}
	os.Exit(Command(args, "claude", nil, os.Stdout, os.Stderr))
}

func helper(t *testing.T, secrets map[string]string, args ...string) *exec.Cmd {
	t.Helper()
	server, _ := serve(t, vault(secrets))
	cmd := exec.Command(os.Args[0], "-test.run=^TestExecHelperProcess$")
	cmd.Env = append(os.Environ(), helperBase+"="+server.URL, helperArgs+"="+strings.Join(args, "\x1f"), "CXX_TEST_SECRET_KEEP_ME=inherited")
	return cmd
}

func TestExecBecomesTheCommand(t *testing.T) {
	cmd := helper(t, map[string]string{"ops.release.key": pem, "api-token": "tok_123"},
		"exec", "--env", "CXX_TEST_SECRET_SIGNING_KEY=ops.release.key", "--env", "CXX_TEST_SECRET_TOKEN=api-token", "--",
		"sh", "-c", `printf '%s|%s|%s|%s|%s' "$CXX_TEST_SECRET_SIGNING_KEY" "$CXX_TEST_SECRET_TOKEN" "$CXX_TEST_SECRET_KEEP_ME" "$#" "$2"; exit 7`, "sh", "--no-rtk", "a b")
	var out, errOut bytes.Buffer
	cmd.Stdout, cmd.Stderr = &out, &errOut
	err := cmd.Run()
	var exit *exec.ExitError
	if !errors.As(err, &exit) || exit.ExitCode() != 7 {
		t.Fatalf("err=%v stderr=%q", err, errOut.String())
	}
	// Byte for byte, with the rest of the environment and the argv intact, and
	// nothing from the wrapper on either stream.
	if want := pem + "|tok_123|inherited|2|a b"; out.String() != want || errOut.Len() != 0 {
		t.Fatalf("stdout=%q stderr=%q", out.String(), errOut.String())
	}
}

func TestExecCommandReceivesSignalsItself(t *testing.T) {
	cmd := helper(t, map[string]string{"api-token": "tok_123"},
		"exec", "--env", "CXX_TEST_SECRET_TOKEN=api-token", "--",
		"sh", "-c", `trap 'exit 42' TERM; echo "ready $$"; while :; do sleep 0.05; done`)
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		t.Fatal(err)
	}
	if err = cmd.Start(); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = cmd.Process.Kill() })
	line, err := bufio.NewReader(stdout).ReadString('\n')
	if err != nil {
		t.Fatal(err)
	}
	// The command runs under the process ID that was started: no parent is
	// left to relay a signal or to orphan the command when it is killed.
	if strings.TrimSpace(line) != "ready "+strconv.Itoa(cmd.Process.Pid) {
		t.Fatalf("line=%q pid=%d", line, cmd.Process.Pid)
	}
	if err = cmd.Process.Signal(syscall.SIGTERM); err != nil {
		t.Fatal(err)
	}
	var exit *exec.ExitError
	if err = cmd.Wait(); !errors.As(err, &exit) || exit.ExitCode() != 42 {
		t.Fatalf("err=%v", err)
	}
}

func TestExecRunsNothingAfterAFailedRead(t *testing.T) {
	marker := filepath.Join(t.TempDir(), "ran")
	cmd := helper(t, map[string]string{"present": "first-value-that-must-not-leak"},
		"exec", "--env", "CXX_TEST_SECRET_A=present", "--env", "CXX_TEST_SECRET_B=absent", "--", "sh", "-c", `: > "$0"`, marker)
	var out, errOut bytes.Buffer
	cmd.Stdout, cmd.Stderr = &out, &errOut
	err := cmd.Run()
	var exit *exec.ExitError
	if !errors.As(err, &exit) || exit.ExitCode() != exitNotStarted || out.Len() != 0 || strings.Contains(errOut.String(), "first-value") {
		t.Fatalf("err=%v stdout=%q stderr=%q", err, out.String(), errOut.String())
	}
	if _, statErr := os.Stat(marker); !errors.Is(statErr, os.ErrNotExist) {
		t.Fatalf("the command ran: %v", statErr)
	}
}
