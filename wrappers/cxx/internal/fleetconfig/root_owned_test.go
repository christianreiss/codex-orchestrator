package fleetconfig

import (
	"bytes"
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"errors"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"

	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/config"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/homeowner"
)

// rootLeftover builds the incident: a signed clx.json and .sig in the user's
// own config directory that an earlier root run left root-owned (simulated by
// mode 0 plus an owner lookup that reports uid 0 for both files).
func rootLeftover(t *testing.T) (path string, pub ed25519.PublicKey, notice *bytes.Buffer, repairs *[][]string) {
	t.Helper()
	if runtime.GOOS == "windows" || os.Geteuid() == 0 {
		t.Skip("needs POSIX permissions and an unprivileged test user")
	}
	pub, priv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	home := t.TempDir()
	t.Setenv("HOME", home)
	for _, env := range []string{"CODEX_HOME", "CLAUDE_CONFIG_DIR", "GROK_HOME", "KIMI_CODE_HOME"} {
		t.Setenv(env, "")
	}
	dir := filepath.Join(home, ".config", "codex-orchestrator")
	if err := os.MkdirAll(dir, 0o775); err != nil {
		t.Fatal(err)
	}
	path = filepath.Join(dir, "clx.json")
	cfg := validConfig(config.EngineClaude, "https://example.invalid/cxx")
	cfg.ExpiresAt = rfc3339(time.Now().Add(24 * time.Hour))
	writeSignedConfigFile(t, path, cfg, priv)
	for _, p := range []string{path, path + ".sig"} {
		if err := os.Chmod(p, 0); err != nil {
			t.Fatal(err)
		}
	}
	t.Cleanup(func() {
		_ = os.Chmod(path, 0o600)
		_ = os.Chmod(path+".sig", 0o600)
	})
	me := os.Geteuid()
	restore := homeowner.OverrideForTest(me, func(p string) (int, bool) {
		switch p {
		case path, path + ".sig":
			if info, err := os.Stat(p); err == nil && info.Mode().Perm() != 0 {
				return me, true // repaired
			}
			return 0, true
		case dir:
			return me, true
		}
		return 0, false
	})
	t.Cleanup(restore)
	notice = &bytes.Buffer{}
	var calls [][]string
	repairs = &calls
	oldRepair, oldNotice := rootOwnedRepair, repairNotice
	t.Cleanup(func() { rootOwnedRepair, repairNotice = oldRepair, oldNotice })
	repairNotice = notice
	return path, pub, notice, repairs
}

func TestLoadOrRecoverRepairsRootOwnedFilesAndLoadsOnce(t *testing.T) {
	path, pub, notice, repairs := rootLeftover(t)
	rootOwnedRepair = func(_ context.Context, roots []string) error {
		*repairs = append(*repairs, roots)
		// What sudo -n find … -exec chown does: both files become readable.
		for _, p := range []string{path, path + ".sig"} {
			if err := os.Chmod(p, 0o600); err != nil {
				return err
			}
		}
		return nil
	}
	cfg, refreshed, err := LoadOrRecover(context.Background(), path, pub, config.EngineClaude)
	if err != nil {
		t.Fatalf("repair did not recover the load: %v", err)
	}
	if refreshed || cfg == nil || cfg.Engine != config.EngineClaude {
		t.Fatalf("cfg=%v refreshed=%v", cfg, refreshed)
	}
	if len(*repairs) != 1 || len((*repairs)[0]) == 0 || (*repairs)[0][0] != filepath.Dir(path) {
		t.Fatalf("repair roots = %v, want one call starting with the config directory", *repairs)
	}
	if !strings.Contains(notice.String(), "gave root-owned files back to you") {
		t.Fatalf("no repair notice: %q", notice.String())
	}
}

func TestLoadOrRecoverKeepsTheManualCommandWhenSudoFails(t *testing.T) {
	path, pub, notice, repairs := rootLeftover(t)
	rootOwnedRepair = func(_ context.Context, roots []string) error {
		*repairs = append(*repairs, roots)
		return errors.New("sudo -n find/chown: exit status 1: sudo: a password is required")
	}
	_, _, err := LoadOrRecover(context.Background(), path, pub, config.EngineClaude)
	if !errors.Is(err, config.ErrRootOwned) {
		t.Fatalf("err = %v, want the root-owned load error", err)
	}
	_, lines := err.(interface{ Diagnostic() (string, []string) }).Diagnostic()
	if !strings.Contains(strings.Join(lines, "\n"), `sudo chown -hR "$USER:" `+filepath.Dir(path)) {
		t.Fatalf("diagnostic lacks the manual command: %v", lines)
	}
	if len(*repairs) != 1 {
		t.Fatalf("repair attempted %d times, want exactly once", len(*repairs))
	}
	if !strings.Contains(notice.String(), "a password is required") {
		t.Fatalf("sudo failure not reported: %q", notice.String())
	}
}

func TestLoadOrRecoverWithoutSudoStaysQuiet(t *testing.T) {
	path, pub, notice, _ := rootLeftover(t)
	rootOwnedRepair = func(context.Context, []string) error { return homeowner.ErrNoSudo }
	if _, _, err := LoadOrRecover(context.Background(), path, pub, config.EngineClaude); !errors.Is(err, config.ErrRootOwned) {
		t.Fatalf("err = %v", err)
	}
	if notice.Len() != 0 {
		t.Fatalf("unexpected notice without sudo: %q", notice.String())
	}
}

func TestLoadOrRecoverDoesNotRepairOrdinaryPermissionErrors(t *testing.T) {
	path, pub, _, repairs := rootLeftover(t)
	restore := homeowner.OverrideForTest(os.Geteuid(), func(string) (int, bool) { return os.Geteuid(), true })
	defer restore()
	rootOwnedRepair = func(_ context.Context, roots []string) error {
		*repairs = append(*repairs, roots)
		return nil
	}
	if _, _, err := LoadOrRecover(context.Background(), path, pub, config.EngineClaude); err == nil || errors.Is(err, config.ErrRootOwned) {
		t.Fatalf("err = %v, want the generic permission error", err)
	}
	if len(*repairs) != 0 {
		t.Fatalf("own unreadable file triggered a sudo repair: %v", *repairs)
	}
}

func TestLoadOrRecoverNeverRepairsAConfigOutsideHome(t *testing.T) {
	path, pub, _, repairs := rootLeftover(t)
	t.Setenv("HOME", t.TempDir()) // the config directory is no longer under HOME
	rootOwnedRepair = func(_ context.Context, roots []string) error {
		*repairs = append(*repairs, roots)
		return nil
	}
	if _, _, err := LoadOrRecover(context.Background(), path, pub, config.EngineClaude); !errors.Is(err, config.ErrRootOwned) {
		t.Fatalf("err = %v", err)
	}
	if len(*repairs) != 0 {
		t.Fatalf("sudo repair attempted outside HOME: %v", *repairs)
	}
}
