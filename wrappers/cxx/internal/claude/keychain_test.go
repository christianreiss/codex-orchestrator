//go:build !windows

package claude

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/config"
)

const fakeStandIn = "/fake/claude-keychain"

// useFakeKeychainEnv stands in for claudekeychain.Env as it behaves on darwin:
// the stand-in directory goes first on PATH. fail makes it refuse instead.
func useFakeKeychainEnv(t *testing.T, fail bool) *int {
	t.Helper()
	calls := 0
	old := keychainEnv
	keychainEnv = func(env []string) ([]string, error) {
		calls++
		if fail {
			return nil, errors.New("keychain stand-in: read-only home")
		}
		out := filterEnv(env, []string{"PATH"})
		return append(out, "PATH="+fakeStandIn+":"+os.Getenv("PATH")), nil
	}
	t.Cleanup(func() { keychainEnv = old })
	return &calls
}

func useFakeKeychainRemoval(t *testing.T, result error) *int {
	t.Helper()
	calls := 0
	old := removeKeychainLogin
	removeKeychainLogin = func(context.Context) error {
		calls++
		return result
	}
	t.Cleanup(func() { removeKeychainLogin = old })
	return &calls
}

func pathCapturingClaude(t *testing.T, home string) string {
	t.Helper()
	captured := filepath.Join(home, "captured-path")
	t.Setenv("CLX_TEST_CAPTURE", captured)
	bin := filepath.Join(t.TempDir(), "claude")
	if err := os.WriteFile(bin, []byte("#!/bin/sh\nprintf '%s' \"$PATH\" > \"$CLX_TEST_CAPTURE\"\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	t.Setenv("CLX_CLAUDE_BIN", bin)
	return captured
}

func TestManagedClaudeLaunchRunsBehindKeychainStandIn(t *testing.T) {
	home := t.TempDir()
	t.Setenv("HOME", home)
	calls := useFakeKeychainEnv(t, false)
	captured := pathCapturingClaude(t, home)
	if _, _, err := RunCaptureWithAuthSession(context.Background(), &config.Config{}, nil, nil); err != nil {
		t.Fatal(err)
	}
	got, err := os.ReadFile(captured)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.HasPrefix(string(got), fakeStandIn+":") || *calls == 0 {
		t.Fatalf("Claude child PATH = %q (stand-in applied %d times)", got, *calls)
	}
}

func TestManagedClaudeLaunchFailsClosedWithoutKeychainStandIn(t *testing.T) {
	home := t.TempDir()
	t.Setenv("HOME", home)
	useFakeKeychainEnv(t, true)
	captured := pathCapturingClaude(t, home)
	exit, _, err := RunCaptureWithAuthSession(context.Background(), &config.Config{}, nil, nil)
	if err == nil || exit == 0 || !strings.Contains(err.Error(), "keychain stand-in") {
		t.Fatalf("launch without stand-in: exit=%d err=%v", exit, err)
	}
	if _, err := os.Stat(captured); !errors.Is(err, os.ErrNotExist) {
		t.Fatal("Claude started without the keychain stand-in")
	}
	// The child lease must have been released: a later launch still works.
	useFakeKeychainEnv(t, false)
	if _, _, err := RunCaptureWithAuthSession(context.Background(), &config.Config{}, nil, nil); err != nil {
		t.Fatal(err)
	}
}

func TestEnrollmentAndHelpChildrenUseKeychainStandIn(t *testing.T) {
	home := t.TempDir()
	t.Setenv("HOME", home)
	useFakeKeychainEnv(t, false)
	env, err := EnrollmentEnv("/tmp/login-x")
	if err != nil {
		t.Fatal(err)
	}
	joined := strings.Join(env, "\n")
	if !strings.Contains(joined, "PATH="+fakeStandIn+":") || !strings.Contains(joined, "CLAUDE_CONFIG_DIR=/tmp/login-x") {
		t.Fatalf("enrollment env: %q", joined)
	}
	captured := pathCapturingClaude(t, home)
	bin := os.Getenv("CLX_CLAUDE_BIN")
	if _, err := RunHelpPassthrough(context.Background(), bin, []string{bin}, os.Environ(), nil, os.Stdout, os.Stderr, nil); err != nil {
		t.Fatal(err)
	}
	got, _ := os.ReadFile(captured)
	if !strings.HasPrefix(string(got), fakeStandIn+":") {
		t.Fatalf("help child PATH = %q", got)
	}

	useFakeKeychainEnv(t, true)
	if _, err := EnrollmentEnv("/tmp/login-x"); err == nil {
		t.Fatal("enrollment env without stand-in")
	}
	if v := versionFromCLI(context.Background(), bin); v != "unknown" {
		t.Fatalf("version probe ran without stand-in: %q", v)
	}
}

func TestInsecurePurgeRemovesKeychainLogin(t *testing.T) {
	home := t.TempDir()
	t.Setenv("HOME", home)
	calls := useFakeKeychainRemoval(t, nil)
	if err := seedAuth(json.RawMessage(`{"last_refresh":"2026-07-17T10:00:00Z","claudeAiOauth":{"accessToken":"secret"}}`), ""); err != nil {
		t.Fatal(err)
	}
	session, err := StartAuthSession(true)
	if err != nil {
		t.Fatal(err)
	}
	purged, err := session.CloseAndPurgeIfLast()
	if err != nil || !purged || *calls != 1 {
		t.Fatalf("purge=%v err=%v keychain removals=%d", purged, err, *calls)
	}

	// A keychain item that cannot be removed is reported, after the files are gone.
	calls = useFakeKeychainRemoval(t, errors.New(`"Claude Code-credentials": security exit 36`))
	if err := seedAuth(json.RawMessage(`{"last_refresh":"2026-07-17T10:00:00Z","claudeAiOauth":{"accessToken":"secret"}}`), ""); err != nil {
		t.Fatal(err)
	}
	session, err = StartAuthSession(true)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := session.CloseAndPurgeIfLast(); err == nil || !strings.Contains(err.Error(), "security exit 36") || *calls != 1 {
		t.Fatalf("keychain residue not reported: err=%v keychain removals=%d", err, *calls)
	}
	if _, err := os.Stat(filepath.Join(home, ".claude", ".credentials.json")); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("credential file survived: %v", err)
	}

	// A secure session never purges and never touches the keychain.
	calls = useFakeKeychainRemoval(t, nil)
	session, err = StartAuthSession(false)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := session.CloseAndPurgeIfLast(); err != nil || *calls != 0 {
		t.Fatalf("secure exit: err=%v keychain removals=%d", err, *calls)
	}
}

func TestRecordedLogoutRemovesKeychainLogin(t *testing.T) {
	t.Setenv("HOME", t.TempDir())
	payload := json.RawMessage(`{"last_refresh":"2026-07-17T10:00:00Z","claudeAiOauth":{"accessToken":"old"}}`)

	// Interactive /logout observed after the session (lifecycle path).
	calls := useFakeKeychainRemoval(t, nil)
	if err := seedAuth(payload, ""); err != nil {
		t.Fatal(err)
	}
	before, err := ReadAuthSnapshot(false)
	if err != nil {
		t.Fatal(err)
	}
	if marked, err := MarkLogoutIfCurrentContext(context.Background(), before.Generation); err != nil || marked || *calls != 0 {
		t.Fatalf("unchanged login: marked=%v err=%v removals=%d", marked, err, *calls)
	}
	if err := os.Remove(before.Path); err != nil {
		t.Fatal(err)
	}
	if marked, err := MarkLogoutIfCurrentContext(context.Background(), before.Generation); err != nil || !marked || *calls != 1 {
		t.Fatalf("logout: marked=%v err=%v removals=%d", marked, err, *calls)
	}

	// clx logout while peers run (deferred).
	calls = useFakeKeychainRemoval(t, errors.New("locked"))
	marked, err := RecordDeferredExplicitLogout(AuthGeneration{})
	if !marked || err == nil || *calls != 1 {
		t.Fatalf("deferred logout: marked=%v err=%v removals=%d", marked, err, *calls)
	}
	if !HasLogoutIntent() {
		t.Fatal("keychain failure undid the recorded logout")
	}
}

func TestExplicitLogoutCommandRemovesKeychainLogin(t *testing.T) {
	home := t.TempDir()
	t.Setenv("HOME", home)
	useFakeKeychainEnv(t, false)
	calls := useFakeKeychainRemoval(t, nil)
	bin := filepath.Join(t.TempDir(), "claude")
	if err := os.WriteFile(bin, []byte("#!/bin/sh\nrm -f \"$HOME/.claude/.credentials.json\"\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	t.Setenv("CLX_CLAUDE_BIN", bin)
	if err := seedAuth(json.RawMessage(`{"last_refresh":"2026-07-17T10:00:00Z","claudeAiOauth":{"accessToken":"old"}}`), ""); err != nil {
		t.Fatal(err)
	}
	before, err := ReadAuthSnapshot(false)
	if err != nil {
		t.Fatal(err)
	}
	exit, marked, deferred, err := RunExplicitLogout(context.Background(), &config.Config{}, []string{"auth", "logout"}, before.Generation, nil)
	if err != nil || exit != 0 || !marked || deferred || *calls != 1 {
		t.Fatalf("logout exit=%d marked=%v deferred=%v err=%v removals=%d", exit, marked, deferred, err, *calls)
	}

	// A failed upstream logout leaves the keychain alone.
	if err := os.WriteFile(bin, []byte("#!/bin/sh\nexit 3\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	calls = useFakeKeychainRemoval(t, nil)
	if err := seedAuth(json.RawMessage(`{"last_refresh":"2026-07-17T11:00:00Z","claudeAiOauth":{"accessToken":"new"}}`), ""); err != nil {
		t.Fatal(err)
	}
	before, err = ReadAuthSnapshot(false)
	if err != nil {
		t.Fatal(err)
	}
	if exit, _, _, _ := RunExplicitLogout(context.Background(), &config.Config{}, []string{"auth", "logout"}, before.Generation, nil); exit != 3 || *calls != 0 {
		t.Fatalf("failed logout exit=%d removals=%d", exit, *calls)
	}
}

func TestDarwinLaunchPinsPathInSettingsOverlay(t *testing.T) {
	for _, pin := range []bool{true, false} {
		home := t.TempDir()
		t.Setenv("HOME", home)
		useFakeKeychainEnv(t, false)
		old := keychainPinsPath
		keychainPinsPath = func() bool { return pin }
		t.Cleanup(func() { keychainPinsPath = old })
		captured := filepath.Join(home, "overlay.json")
		pathFile := filepath.Join(home, "path")
		t.Setenv("CLX_TEST_CAPTURE", captured)
		t.Setenv("CLX_TEST_PATH", pathFile)
		bin := filepath.Join(t.TempDir(), "claude")
		script := `#!/bin/sh
printf '%s' "$PATH" > "$CLX_TEST_PATH"
while [ $# -gt 0 ]; do
	if [ "$1" = --settings ]; then cp "$2" "$CLX_TEST_CAPTURE"; fi
	shift
done
`
		if err := os.WriteFile(bin, []byte(script), 0o755); err != nil {
			t.Fatal(err)
		}
		t.Setenv("CLX_CLAUDE_BIN", bin)
		if _, _, err := RunCaptureWithAuthSession(context.Background(), &config.Config{}, nil, nil); err != nil {
			t.Fatal(err)
		}
		raw, err := os.ReadFile(captured)
		if err != nil {
			t.Fatal(err)
		}
		var overlay struct {
			Env map[string]string `json:"env"`
		}
		if err := json.Unmarshal(raw, &overlay); err != nil {
			t.Fatal(err)
		}
		childPath, _ := os.ReadFile(pathFile)
		got, present := overlay.Env["PATH"]
		if pin && (got != string(childPath) || !strings.HasPrefix(got, fakeStandIn+":")) {
			t.Fatalf("darwin overlay PATH = %q, child PATH = %q", got, childPath)
		}
		if !pin && present {
			t.Fatalf("overlay pins PATH off darwin: %q", got)
		}
		if overlay.Env["DISABLE_AUTOUPDATER"] != "1" {
			t.Fatalf("overlay lost its other env: %v", overlay.Env)
		}
	}
}
