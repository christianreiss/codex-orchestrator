package claude

import (
	"context"
	"encoding/json"
	"errors"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/installspace"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func stagedInstallFixture(t *testing.T) (string, string) {
	t.Helper()
	home := t.TempDir()
	bin := filepath.Join(home, "bin")
	if err := os.MkdirAll(bin, 0o755); err != nil {
		t.Fatal(err)
	}
	t.Setenv("HOME", home)
	t.Setenv("CLX_CLAUDE_BIN", "")
	t.Setenv("PATH", bin+":/usr/bin:/bin")
	// npm failures fall back to the registry; never reach the real one.
	t.Setenv("npm_config_registry", "http://127.0.0.1:1")
	old := filepath.Join(bin, "claude")
	writeScript(t, old, "#!/bin/sh\necho '2.1.1 (Claude Code)'\n")
	if err := cacheClaudeContext(context.Background(), old); err != nil {
		t.Fatal(err)
	}
	return home, bin
}

const stagedNpmFixture = `#!/bin/sh
if [ "$1 $2 $3" = "config get cache" ]; then echo "$HOME/.npm"; exit 0; fi
test "$1" = install && test "$2" = --prefix || exit 21
stage="$3"
case "$stage" in "$HOME"/.cxx/engines/claude/*) ;; *) exit 22;; esac
test "$4" = --no-save && test "$5" = --no-audit && test "$6" = --no-fund || exit 23
case "$7" in @anthropic-ai/claude-code@2.1.2|@anthropic-ai/claude-code-linux-*@2.1.2) ;; *) exit 24;; esac
test "$8" = --global=false || exit 24
if test -n "$TEST_NPM_STARTED"; then
  : > "$TEST_NPM_STARTED"
  while test ! -e "$TEST_NPM_RELEASE"; do sleep 0.02; done
fi
mkdir -p "$stage/node_modules/.bin"
printf '#!/bin/sh\necho "2.1.2 (Claude Code)"\n' > "$stage/node_modules/.bin/claude"
chmod +x "$stage/node_modules/.bin/claude"
`

func TestBackgroundClaudeStageDoesNotBlockOrReplaceCurrentLaunch(t *testing.T) {
	home, bin := stagedInstallFixture(t)
	before, err := FindCLI()
	if err != nil {
		t.Fatal(err)
	}
	started, release := filepath.Join(home, "started"), filepath.Join(home, "release")
	t.Setenv("TEST_NPM_STARTED", started)
	t.Setenv("TEST_NPM_RELEASE", release)
	writeScript(t, filepath.Join(bin, "npm"), stagedNpmFixture)
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	finished := make(chan error, 1)
	go func() { finished <- EnsureClaudeBackground(ctx, "2.1.2", true, nil) }()
	for {
		if _, err := os.Stat(started); err == nil {
			break
		}
		select {
		case err := <-finished:
			t.Fatalf("install exited before fixture paused: %v", err)
		case <-ctx.Done():
			t.Fatal("installer never reached its private stage")
		case <-time.After(10 * time.Millisecond):
		}
	}
	launchCtx, launchCancel := context.WithTimeout(ctx, 500*time.Millisecond)
	if got := Version(launchCtx); got != "2.1.1" {
		launchCancel()
		t.Fatalf("foreground version blocked or changed during staged install: %q", got)
	}
	launchCancel()
	if got, _ := FindCLI(); got != before {
		t.Fatalf("unverified stage replaced existing CLI: %q", got)
	}
	if err := os.WriteFile(release, nil, 0o600); err != nil {
		t.Fatal(err)
	}
	if err := <-finished; err != nil {
		t.Fatal(err)
	}
	after, err := FindCLI()
	if err != nil || after == before || !isManagedClaudeCLI(after) {
		t.Fatalf("published CLI=%q, err=%v", after, err)
	}
	if got := Version(ctx); got != "2.1.2" {
		t.Fatalf("new launches see %q", got)
	}
	if out, err := exec.CommandContext(ctx, before, "--version").Output(); err != nil || !strings.Contains(string(out), "2.1.1") {
		t.Fatalf("old session's executable was changed: %q %v", out, err)
	}
	cache, _ := claudeBinCachePath()
	if raw, _ := os.ReadFile(cache); string(raw) != after {
		t.Fatalf("cache was not fully published: %q", raw)
	}
}

func TestBackgroundClaudeFailureNeverPublishesOrDamagesPreviousPrefix(t *testing.T) {
	for _, kind := range []string{"npm_failed", "wrong_version", "unrunnable", "outside_symlink"} {
		t.Run(kind, func(t *testing.T) {
			home, bin := stagedInstallFixture(t)
			before, _ := FindCLI()
			body := stagedNpmFixture
			switch kind {
			case "npm_failed":
				body += "exit 42\n"
			case "wrong_version":
				body += "printf '#!/bin/sh\\necho 9.9.9\\n' > \"$stage/node_modules/.bin/claude\"\n"
			case "unrunnable":
				body += "chmod -x \"$stage/node_modules/.bin/claude\"\n"
			case "outside_symlink":
				escape := filepath.Join(home, "outside")
				writeScript(t, escape, "#!/bin/sh\necho 2.1.2\n")
				t.Setenv("TEST_OUTSIDE", escape)
				body += "rm \"$stage/node_modules/.bin/claude\"\nln -s \"$TEST_OUTSIDE\" \"$stage/node_modules/.bin/claude\"\n"
			}
			writeScript(t, filepath.Join(bin, "npm"), body)
			if err := EnsureClaudeBackground(context.Background(), "2.1.2", true, nil); err == nil {
				t.Fatal("broken package unexpectedly accepted")
			}
			if after, _ := FindCLI(); after != before {
				t.Fatalf("failed install changed cache to %q", after)
			}
			root, _ := managedClaudeRoot()
			entries, _ := os.ReadDir(root)
			for _, entry := range entries {
				if entry.IsDir() {
					t.Fatalf("failed private stage leaked: %s", entry.Name())
				}
			}
		})
	}
}

func TestBackgroundClaudeRespectsOverrideAndNoopWithoutNpm(t *testing.T) {
	_, bin := stagedInstallFixture(t)
	t.Setenv("PATH", bin)
	if err := EnsureClaudeBackground(context.Background(), "2.1.1", true, nil); err == nil {
		t.Fatal("unclassified same-version installation bypassed libc reconciliation")
	}
	if err := EnsureClaudeBackground(context.Background(), "2.1.0", false, nil); err != nil {
		t.Fatalf("automatic downgrade required npm: %v", err)
	}
	if err := EnsureClaudeBackground(context.Background(), "2.1.2", true, nil); err == nil || !strings.Contains(err.Error(), "without npm") {
		t.Fatalf("missing npm did not produce actionable error: %v", err)
	}
	t.Setenv("CLX_CLAUDE_BIN", filepath.Join(bin, "claude"))
	if err := EnsureClaudeBackground(context.Background(), "2.1.2", true, nil); !errors.Is(err, ErrClaudeCLIOverride) {
		t.Fatalf("override was not preserved: %v", err)
	}
}

func TestBackgroundClaudeInstallerLockHonorsCancellation(t *testing.T) {
	home, _ := stagedInstallFixture(t)
	path := filepath.Join(home, "install.lock")
	unlock, err := lockClaudeInstall(context.Background(), path)
	if err != nil {
		t.Fatal(err)
	}
	defer unlock()
	ctx, cancel := context.WithTimeout(context.Background(), 25*time.Millisecond)
	defer cancel()
	if unlock, err := lockClaudeInstall(ctx, path); !errors.Is(err, context.DeadlineExceeded) {
		if unlock != nil {
			unlock()
		}
		t.Fatalf("contending installer did not cancel: %v", err)
	}
}

func TestBackgroundClaudeRetainsPreviouslyPublishedPrefix(t *testing.T) {
	_, bin := stagedInstallFixture(t)
	writeScript(t, filepath.Join(bin, "npm"), stagedNpmFixture)
	if err := EnsureClaudeBackground(context.Background(), "2.1.2", true, nil); err != nil {
		t.Fatal(err)
	}
	previous, _ := FindCLI()
	writeScript(t, filepath.Join(bin, "npm"), strings.ReplaceAll(stagedNpmFixture, "2.1.2", "2.1.3"))
	// A later install stages a fresh private prefix, so it cannot overwrite
	// the release a running session uses.
	if err := EnsureClaudeBackground(context.Background(), "2.1.3", true, nil); err != nil {
		t.Fatal(err)
	}
	if current, _ := FindCLI(); current == previous {
		t.Fatal("second install did not publish a fresh prefix")
	}
	if got := versionFromCLI(context.Background(), previous); got != "2.1.2" {
		t.Fatalf("previous version was replaced or removed: %q", got)
	}
}

func TestClaudePathDiscoveryCannotRevertPublishedManagedCache(t *testing.T) {
	_, bin := stagedInstallFixture(t)
	stalePath, _ := FindCLI()
	cache, _ := claudeBinCachePath()
	if err := os.Remove(cache); err != nil {
		t.Fatal(err)
	}
	// A foreground lookup has already selected stalePath when background
	// publication finishes, but has not yet cached that earlier discovery.
	writeScript(t, filepath.Join(bin, "npm"), stagedNpmFixture)
	if err := EnsureClaudeBackground(context.Background(), "2.1.2", true, nil); err != nil {
		t.Fatal(err)
	}
	managed, _ := FindCLI()
	if got := cacheDiscoveredClaude(stalePath); got != managed {
		t.Fatalf("stale PATH discovery won over published managed CLI: %q", got)
	}
	if got := cachedClaudeBin(); got != managed {
		t.Fatalf("stale PATH discovery reverted cache to %q", got)
	}

	unlock, err := lockClaudeInstall(context.Background(), cache+".lock")
	if err != nil {
		t.Fatal(err)
	}
	defer unlock()
	finished := make(chan string, 1)
	go func() { finished <- cacheDiscoveredClaude(stalePath) }()
	select {
	case got := <-finished:
		if got != stalePath {
			t.Fatalf("contending fallback = %q", got)
		}
	case <-time.After(300 * time.Millisecond):
		t.Fatal("foreground PATH fallback waited for cache publication")
	}
	if got := cachedClaudeBin(); got != managed {
		t.Fatalf("contending PATH discovery reverted cache to %q", got)
	}
}

func TestBackgroundClaudeRecoversOnlyItsStagedPostinstall(t *testing.T) {
	home, bin := stagedInstallFixture(t)
	body := stagedNpmFixture + `
chmod -x "$stage/node_modules/.bin/claude"
mkdir -p "$stage/node_modules/@anthropic-ai/claude-code"
printf '// fixture\n' > "$stage/node_modules/@anthropic-ai/claude-code/install.cjs"
`
	writeScript(t, filepath.Join(bin, "npm"), body)
	marker := filepath.Join(home, "repaired")
	t.Setenv("TEST_REPAIR_MARKER", marker)
	writeScript(t, filepath.Join(bin, "node"), `#!/bin/sh
test "$1" = "$PWD/install.cjs" || exit 31
case "$PWD" in "$HOME"/.cxx/engines/claude/*/node_modules/@anthropic-ai/claude-code) ;; *) exit 32;; esac
chmod +x "$PWD/../../.bin/claude"
: > "$TEST_REPAIR_MARKER"
`)
	if err := EnsureClaudeBackground(context.Background(), "2.1.2", true, nil); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(marker); err != nil {
		t.Fatalf("staged postinstall was not recovered: %v", err)
	}
}

func TestManagedClaudeRuntimeDisablesNativeInstallationMutation(t *testing.T) {
	_, bin := stagedInstallFixture(t)
	writeScript(t, filepath.Join(bin, "npm"), stagedNpmFixture)
	if err := EnsureClaudeBackground(context.Background(), "2.1.2", true, nil); err != nil {
		t.Fatal(err)
	}
	cli, _ := FindCLI()
	env := managedClaudeEnv(cli, []string{"DISABLE_UPDATES=0", "DISABLE_AUTOUPDATER=0", "OTHER=kept"})
	joined := strings.Join(env, "\n")
	if strings.Contains(joined, "=0") || !strings.Contains(joined, "OTHER=kept") || !strings.Contains(joined, "DISABLE_UPDATES=1") || !strings.Contains(joined, "DISABLE_AUTOUPDATER=1") {
		t.Fatalf("managed environment: %q", joined)
	}
	raw, err := runtimeAuthSettingsJSONForCLI(nil, cli)
	if err != nil {
		t.Fatal(err)
	}
	var overlay struct {
		Env map[string]string `json:"env"`
	}
	if err := json.Unmarshal(raw, &overlay); err != nil {
		t.Fatal(err)
	}
	if overlay.Env["DISABLE_UPDATES"] != "1" || overlay.Env["DISABLE_AUTOUPDATER"] != "1" {
		t.Fatal("settings overlay permits native self-update")
	}
	globalCLI := filepath.Join(bin, "claude")
	globalEnv := strings.Join(managedClaudeEnv(globalCLI, []string{"DISABLE_UPDATES=0", "DISABLE_AUTOUPDATER=0"}), "\n")
	if !strings.Contains(globalEnv, "DISABLE_UPDATES=0") || !strings.Contains(globalEnv, "DISABLE_AUTOUPDATER=1") || strings.Contains(globalEnv, "DISABLE_AUTOUPDATER=0") {
		t.Fatalf("global CLI automatic/manual update controls: %q", globalEnv)
	}
	globalRaw, err := runtimeAuthSettingsJSONForCLI(nil, globalCLI)
	if err != nil {
		t.Fatal(err)
	}
	var globalOverlay struct {
		Env map[string]string `json:"env"`
	}
	if err := json.Unmarshal(globalRaw, &globalOverlay); err != nil {
		t.Fatal(err)
	}
	if globalOverlay.Env["DISABLE_AUTOUPDATER"] != "1" || globalOverlay.Env["DISABLE_UPDATES"] != "" {
		t.Fatal("global CLI overlay must disable automatic updates and retain manual updates")
	}
}

// The installer keeps the prefix it supersedes; the maintenance tick reclaims
// it one tick later, once nothing runs from it any more.
func TestPruneEngineStoreKeepsOnlyTheSelectedPrefix(t *testing.T) {
	home, bin := stagedInstallFixture(t)
	writeScript(t, filepath.Join(bin, "npm"), stagedNpmFixture)
	root := filepath.Join(home, ".cxx", "engines", "claude")
	stale := filepath.Join(root, "2.1.1-old", "node_modules", ".bin")
	if err := os.MkdirAll(stale, 0o700); err != nil {
		t.Fatal(err)
	}
	writeScript(t, filepath.Join(stale, "claude"), "#!/bin/sh\necho '2.1.1 (Claude Code)'\n")
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	if err := EnsureClaudeBackground(ctx, "2.1.2", true, nil); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(filepath.Join(root, "2.1.1-old")); err != nil {
		t.Fatalf("the installer itself removed a superseded prefix: %v", err)
	}
	removed, err := PruneEngineStore(nil)
	if err != nil {
		t.Fatal(err)
	}
	if len(removed) != 1 || removed[0] != "2.1.1-old" {
		t.Fatalf("expected the superseded prefix swept, got %v", removed)
	}
	cli, err := FindCLI()
	if err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(cli); err != nil {
		t.Fatalf("sweep removed the selected prefix: %v", err)
	}
	if got := strings.TrimSpace(Version(ctx)); got != "2.1.2" {
		t.Fatalf("selected prefix no longer runs after the sweep: %q", got)
	}
}

// An operator-selected CLI lives outside the store, so there is no published
// prefix to anchor a sweep on and nothing may be reclaimed.
func TestPruneEngineStoreIsANoOpForAnUnmanagedCLI(t *testing.T) {
	home, _ := stagedInstallFixture(t)
	root := filepath.Join(home, ".cxx", "engines", "claude")
	if err := os.MkdirAll(filepath.Join(root, "2.1.1-old"), 0o700); err != nil {
		t.Fatal(err)
	}
	removed, err := PruneEngineStore(nil)
	if err != nil {
		t.Fatal(err)
	}
	if len(removed) != 0 {
		t.Fatalf("swept the store while an unmanaged CLI is selected: %v", removed)
	}
	if _, err := os.Stat(filepath.Join(root, "2.1.1-old")); err != nil {
		t.Fatalf("prefix removed without a pointer into the store: %v", err)
	}
}

func TestBackgroundClaudeSpaceFailureBeforeNpmAndPreservesCurrent(t *testing.T) {
	home, bin := stagedInstallFixture(t)
	marker := filepath.Join(home, "npm-started")
	writeScript(t, filepath.Join(bin, "npm"), stagedNpmFixture+"\n: > "+marker+"\n")
	before, _ := FindCLI()
	ctx := installspace.WithProbe(context.Background(), func(string) (installspace.Capacity, error) { return installspace.Capacity{Bytes: 0}, nil })
	err := EnsureClaudeBackground(ctx, "2.1.2", true, nil)
	if !installspace.IsCapacity(err) || !strings.Contains(err.Error(), "cleanup:") {
		t.Fatalf("missing shortage/cleanup: %v", err)
	}
	if _, err := os.Stat(marker); !os.IsNotExist(err) {
		t.Fatal("npm install started")
	}
	if after, _ := FindCLI(); after != before {
		t.Fatal("selected CLI changed")
	}
}

func TestBackgroundClaudeENOSPCDoesNotTryNativeFallback(t *testing.T) {
	home, bin := stagedInstallFixture(t)
	before, _ := FindCLI()
	// The fallback registry deliberately refuses connections. Its error must never appear.
	writeScript(t, filepath.Join(bin, "npm"), "#!/bin/sh\nif [ \"$1 $2 $3\" = \"config get cache\" ]; then echo \"$HOME/.npm\"; exit 0; fi\necho 'npm ERR! code ENOSPC' >&2\nexit 228\n")
	err := EnsureClaudeBackground(context.Background(), "2.1.2", true, nil)
	if !installspace.IsCapacity(err) || strings.Contains(err.Error(), "native Claude") {
		t.Fatalf("wrong fallback: %v", err)
	}
	if after, _ := FindCLI(); after != before {
		t.Fatal("selected CLI changed")
	}
	entries, _ := os.ReadDir(filepath.Join(home, ".cxx", "engines", "claude"))
	for _, e := range entries {
		if e.IsDir() {
			t.Fatalf("failed stage retained: %s", e.Name())
		}
	}
}

func TestBackgroundClaudeRefusesPlatformsWithoutAnUpstreamBuild(t *testing.T) {
	home, bin := stagedInstallFixture(t)
	marker := filepath.Join(home, "npm-ran")
	writeScript(t, filepath.Join(bin, "npm"), "#!/bin/sh\ntouch '"+marker+"'\nexit 1\n")
	old := claudeHostPlatform
	claudeHostPlatform = func() (string, string) { return "freebsd", "amd64" }
	t.Cleanup(func() { claudeHostPlatform = old })

	for _, exact := range []bool{true, false} {
		err := EnsureClaudeBackground(context.Background(), "2.1.2", exact, nil)
		if !errors.Is(err, ErrClaudeExternallyManaged) || !strings.Contains(err.Error(), "freebsd/amd64") {
			t.Fatalf("exact=%t: %v", exact, err)
		}
	}
	if _, err := os.Stat(marker); !os.IsNotExist(err) {
		t.Fatal("npm ran on a platform without a Claude Code build")
	}
	if _, err := os.Stat(filepath.Join(home, ".cxx", "engines", "claude")); !os.IsNotExist(err) {
		t.Fatal("managed Claude root created on a platform without a Claude Code build")
	}
	if hint := MissingCLIHint(); !strings.Contains(hint, "freebsd/amd64") || strings.Contains(hint, "clx cron run") {
		t.Fatalf("hint=%q", hint)
	}
	// The operator's explicit CLI selection still wins over the platform refusal.
	t.Setenv("CLX_CLAUDE_BIN", filepath.Join(bin, "claude"))
	if err := EnsureClaudeBackground(context.Background(), "2.1.2", true, nil); !errors.Is(err, ErrClaudeCLIOverride) {
		t.Fatalf("override: %v", err)
	}
	claudeHostPlatform = func() (string, string) { return "linux", "amd64" }
	if hint := MissingCLIHint(); !strings.Contains(hint, "clx cron run") {
		t.Fatalf("supported-platform hint=%q", hint)
	}
}
