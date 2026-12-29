package claude

import (
	"context"
	"errors"
	"fmt"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/claudekeychain"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/enginestore"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/installspace"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/libcselect"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/posix"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/updateprogress"
	"log/slog"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"syscall"
	"time"
)

// ErrClaudeCLIOverride tells maintenance that the operator owns CLI selection.
// Publishing another cache entry would not change the executable FindCLI uses.
var ErrClaudeCLIOverride = errors.New("CLX_CLAUDE_BIN selects an operator-managed Claude CLI")

// ErrClaudeExternallyManaged tells maintenance that Anthropic publishes no
// Claude Code build for this platform (FreeBSD, pfSense), so cxx installs and
// updates nothing here. A claude the operator put on PATH, or CLX_CLAUDE_BIN,
// still launches as it is.
var ErrClaudeExternallyManaged = errors.New("Anthropic publishes no Claude Code build for this platform")

// claudeHostPlatform is the goos/goarch the installer resolves (test seam).
var claudeHostPlatform = func() (string, string) { return runtime.GOOS, runtime.GOARCH }

// claudeInstallUnavailable wraps ErrClaudeExternallyManaged when no upstream
// package exists for this platform.
func claudeInstallUnavailable() error {
	goos, goarch := claudeHostPlatform()
	if claudePlatformPackageForOS(goos, goarch, false) != "" {
		return nil
	}
	return fmt.Errorf("%w (%s/%s); cxx cannot install one and launches an operator-provided claude on PATH or CLX_CLAUDE_BIN as it is", ErrClaudeExternallyManaged, goos, goarch)
}

// MissingCLIHint is the fix a launch that finds no Claude CLI prints.
func MissingCLIHint() string {
	if claudeInstallUnavailable() != nil {
		goos, goarch := claudeHostPlatform()
		return fmt.Sprintf("Anthropic publishes no Claude Code build for %s/%s, so cxx cannot install one; put an operator-provided claude on PATH or set CLX_CLAUDE_BIN to it", goos, goarch)
	}
	return "run `clx cron run` to install or repair it, or set CLX_CLAUDE_BIN to an existing executable"
}

func managedClaudeRoot() (string, error) {
	home, err := os.UserHomeDir()
	if err != nil {
		return "", err
	}
	return filepath.Join(home, ".cxx", "engines", "claude"), nil
}

func isManagedClaudeCLI(cli string) bool {
	if cli == "" {
		return false
	}
	root, err := managedClaudeRoot()
	if err != nil {
		return false
	}
	// npm's .bin entry is a symlink into the same private version prefix.
	if resolved, err := filepath.EvalSymlinks(cli); err == nil {
		cli = resolved
	}
	if resolved, err := filepath.EvalSymlinks(root); err == nil {
		root = resolved
	}
	rel, err := filepath.Rel(root, cli)
	return err == nil && rel != "." && rel != ".." && !strings.HasPrefix(rel, ".."+string(os.PathSeparator))
}

func managedClaudeEnv(cli string, env []string) []string {
	if env == nil {
		env = os.Environ()
	}
	// Every clx-launched process delegates automatic binary work to fleet
	// maintenance, including an already-current CLI on the operator's PATH.
	env = filterEnv(env, []string{"DISABLE_AUTOUPDATER"})
	env = append(env, "DISABLE_AUTOUPDATER=1")
	if isManagedClaudeCLI(cli) {
		env = filterEnv(env, []string{"DISABLE_UPDATES"})
		env = append(env, "DISABLE_UPDATES=1")
	}
	return env
}

// managedClaudeChildEnv is managedClaudeEnv plus, on macOS, the private
// Keychain stand-in first on PATH (internal/claudekeychain). Every Claude
// process clx starts takes its environment from here or from EnrollmentEnv. An
// error means the stand-in is not in place and Claude must not start: it would
// otherwise move the login into the Keychain, where clx cannot see it.
func managedClaudeChildEnv(cli string, env []string) ([]string, error) {
	return keychainEnv(managedClaudeEnv(cli, env))
}

// keychainEnv applies the macOS Keychain stand-in; tests replace it.
var keychainEnv = claudekeychain.Env

// keychainPinsPath reports whether the launch PATH must also be pinned in the
// runtime settings overlay (darwin); tests replace it.
var keychainPinsPath = claudekeychain.Enabled

// EnsureClaudeBackground installs only inside a fresh private npm prefix (or,
// on a host without npm, a private stage holding the registry's native CLI). It
// never invokes a system package manager, sudo, or a global npm install. Cache
// publication is atomic after an exact runnable-version check.
//
// It never reclaims the prefix it supersedes -- an existing process may still
// lazily load its files. Reclaiming is PruneEngineStore's job, from a later
// maintenance tick: the fleet keeps exactly one version on disk, but only once
// the superseded prefix has not been the pointer target for a full tick and no
// live process runs from it. A pre-install shortage may invoke the same protected
// sweep before this installer creates or publishes a stage.
func EnsureClaudeBackground(ctx context.Context, target string, enforceExact bool, logger *slog.Logger) error {
	target = strings.TrimSpace(target)
	if runtime.GOOS != "linux" || strings.TrimSpace(os.Getenv("CLX_CLAUDE_BIN")) != "" || claudeInstallUnavailable() != nil {
		return ensureClaudeBackground(ctx, target, enforceExact, logger)
	}
	root, err := managedClaudeRoot()
	if err != nil {
		return err
	}
	if target == "" || versionTokenRE.FindString(target) != target {
		return ensureClaudeBackground(ctx, target, enforceExact, logger)
	}
	current := func() (string, string) { p, _ := FindCLI(); return p, strings.TrimSpace(Version(ctx)) }
	_, installed := current()
	if !enforceExact && IsDowngrade(installed, target) {
		return nil
	}
	return libcselect.Run(ctx, root, target, current, func(attempt context.Context) error { return ensureClaudeBackground(attempt, target, true, logger) }, logger)
}

func ensureClaudeBackground(ctx context.Context, target string, enforceExact bool, logger *slog.Logger) (retErr error) {
	if logger == nil {
		logger = slog.Default()
	}
	if strings.TrimSpace(os.Getenv("CLX_CLAUDE_BIN")) != "" {
		return ErrClaudeCLIOverride
	}
	// Before any lock, directory, npm or registry access: npm "succeeds" with
	// the launcher stub there and the native fallback has no package.
	if err := claudeInstallUnavailable(); err != nil {
		return err
	}
	target = strings.TrimSpace(target)
	if target == "" || versionTokenRE.FindString(target) != target {
		return fmt.Errorf("background Claude install requires an exact version, got %q", target)
	}
	root, err := managedClaudeRoot()
	if err != nil {
		return err
	}
	ctx, releaseSpace, err := installspace.Lock(ctx)
	if err != nil {
		return err
	}
	defer releaseSpace()
	defer func() { retErr = installspace.WriteError("Claude", root, retErr) }()
	if err := os.MkdirAll(root, 0o700); err != nil {
		return fmt.Errorf("create managed Claude directory: %w", err)
	}

	current := strings.TrimSpace(Version(ctx))
	if !libcselect.Attempting(ctx) && (current == target || (!enforceExact && IsDowngrade(current, target))) {
		return nil
	}
	// Claude's musl build is dynamically linked against the musl loader. Without
	// one it can never start, so do not download the ~400 MB package for it.
	if err := claudeMuslLoaderMissing(ctx); err != nil {
		return err
	}
	// Cleanup runs before taking the engine installer lock.
	native := installspace.Need{Path: root, Bytes: installspace.Native + maxClaudeTarball, Inodes: 128}
	needs := []installspace.Need{native}
	npm, npmErr := exec.LookPath("npm")
	if npmErr == nil {
		cache, err := installspace.NpmCache(ctx, npm, root)
		if err != nil {
			return err
		}
		needs = []installspace.Need{
			{Path: root, Bytes: installspace.Package, Inodes: 10000},
			{Path: cache, Bytes: installspace.Native, Inodes: 10000},
			{Path: os.TempDir(), Bytes: installspace.Wrapper, Inodes: 128},
		}
	}
	why := "without npm"
	if err := installspace.Ensure(ctx, "Claude", func() error { _, err := PruneEngineStoreForInstall(logger); return err }, needs...); err != nil {
		// npm needs room for its cache and a second copy. The native package is
		// the same binary in about half the space, so a small disk still updates.
		if npmErr != nil || !installspace.IsCapacity(err) || installspace.Check(ctx, "Claude", native) != nil {
			return err
		}
		logger.Info("not enough space for npm; installing the native Claude package", "target", target, "err", err)
		npmErr, why = err, "with little free space"
	}
	unlock, err := lockClaudeInstall(ctx, filepath.Join(root, "install.lock"))
	if err != nil {
		return err
	}
	defer unlock()

	stage, err := os.MkdirTemp(root, target+"-")
	if err != nil {
		return fmt.Errorf("create Claude install stage: %w", err)
	}
	published := false
	defer func() {
		if !published {
			_ = os.RemoveAll(stage)
		}
	}()
	// Without npm (e.g. XCP-ng dom0, whose OS has no Node.js new enough for
	// the package) or without the space npm needs, install the platform's native binary straight from the
	// registry; the npm package only wraps that same binary.
	if npmErr != nil {
		return publishNativeClaude(ctx, stage, target, why, &published, logger)
	}
	if err := installStagedClaudeNpm(ctx, npm, stage, target, &published, logger); err != nil {
		if published || ctx.Err() != nil || installspace.StopsFallback(err) || errors.Is(err, libcselect.ErrIntegrity) {
			return err
		}
		// This unpublished stage belongs to this failed npm invocation only.
		// Drop its partial files before trying the native package.
		if err := os.RemoveAll(stage); err != nil {
			return err
		}
		if err := os.MkdirAll(stage, 0o700); err != nil {
			return err
		}
		// A broken or too-old Node.js/npm must not strand the host either.
		logger.Warn("npm install of Claude CLI failed; trying the native package", "target", target, "err", err)
		if nativeErr := publishNativeClaude(ctx, stage, target, "after npm failure", &published, logger); nativeErr != nil {
			// The last verified transport owns fallback eligibility. An earlier
			// npm incompatibility must not mask native integrity/transient errors.
			return fmt.Errorf("%v; %w", err, nativeErr)
		}
	}
	return nil
}

func publishNativeClaude(ctx context.Context, stage, target, why string, published *bool, logger *slog.Logger) error {
	native, err := installNativeClaude(ctx, stage, target)
	updateprogress.Emit(ctx, updateprogress.Event{Phase: "verifying"})
	if err != nil {
		return fmt.Errorf("managed Claude CLI install %s: %w", why, err)
	}
	probeCtx, cancel := context.WithTimeout(ctx, 5*time.Second)
	version := versionFromCLI(probeCtx, native)
	cancel()
	if _, err := libcselect.Probe(ctx, native, "--version"); err != nil {
		return err
	}
	if version != target {
		return fmt.Errorf("native Claude CLI reports version %q, want %s", version, target)
	}
	if err := libcselect.Publication(ctx, native, claudePlatformPackageFor(ctx)+"@"+target); err != nil {
		return err
	}
	if err := enginestore.InvalidatePressureAdmission(filepath.Dir(stage)); err != nil {
		return fmt.Errorf("invalidate pressure-cleanup admission: %w", err)
	}
	*published = true
	if err := cacheClaudeContext(ctx, native); err != nil {
		return fmt.Errorf("publish staged Claude CLI: %w", err)
	}
	logger.Info("published native Claude CLI", "version", target)
	return nil
}

func installStagedClaudeNpm(ctx context.Context, npm, stage, target string, published *bool, logger *slog.Logger) error {
	spec := "@anthropic-ai/claude-code@" + target
	if libcselect.Attempting(ctx) {
		spec = claudePlatformPackageFor(ctx) + "@" + target
	}
	cmd := exec.CommandContext(ctx, npm, "install", "--prefix", stage, "--no-save", "--no-audit", "--no-fund", spec)
	cmd.Dir = stage
	// Explicit --prefix scopes package writes; --global=false neutralizes an
	// inherited npm global setting without changing the operator's npmrc.
	cmd.Args = append(cmd.Args, "--global=false")
	cache, err := installspace.NpmCache(ctx, npm, stage)
	if err != nil {
		return err
	}
	if err := installspace.Check(ctx, "Claude npm",
		installspace.Need{Path: stage, Bytes: installspace.Package, Inodes: 10000},
		installspace.Need{Path: cache, Bytes: installspace.Native, Inodes: 10000},
		installspace.Need{Path: os.TempDir(), Bytes: installspace.Wrapper, Inodes: 128}); err != nil {
		return err
	}
	output := newRingBuffer(32 << 10)
	cmd.Stdout, cmd.Stderr = output, output
	updateprogress.Emit(ctx, updateprogress.Event{Phase: "installing"})
	if err := cmd.Run(); err != nil {
		if strings.Contains(strings.ToUpper(string(output.Bytes())), "EINTEGRITY") {
			return libcselect.ErrIntegrity
		}
		return installspace.WriteError("Claude npm", stage, fmt.Errorf("staged npm install %s failed: %w: %s", spec, err, strings.TrimSpace(string(output.Bytes()))))
	}
	updateprogress.Emit(ctx, updateprogress.Event{Phase: "verifying"})
	candidate := runnableStagedClaude(ctx, stage, target)
	if candidate == "" {
		logger.Warn("staged Claude package has no runnable CLI; retrying its postinstall", "target", target)
		if err := runStagedClaudePostinstall(ctx, stage); err != nil {
			return fmt.Errorf("staged Claude postinstall recovery: %w", err)
		}
		candidate = runnableStagedClaude(ctx, stage, target)
	}
	if candidate == "" {
		return fmt.Errorf("staged Claude package did not produce runnable version %s", target)
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	if _, err := libcselect.Probe(ctx, candidate, "--version"); err != nil {
		return err
	}
	// Cache publication may rename successfully and then fail its directory
	// durability flush. Once validation succeeds, this function never removes a
	// prefix that a newly started process might already have selected; the next
	// sweep reclaims whichever prefix the pointer did not select.
	if err := enginestore.InvalidatePressureAdmission(filepath.Dir(stage)); err != nil {
		return fmt.Errorf("invalidate pressure-cleanup admission: %w", err)
	}
	if err := libcselect.Publication(ctx, candidate, claudePlatformPackageFor(ctx)+"@"+target); err != nil {
		return err
	}
	*published = true
	if err := cacheClaudeContext(ctx, candidate); err != nil {
		return fmt.Errorf("publish staged Claude CLI: %w", err)
	}
	logger.Info("published staged Claude CLI", "version", target)
	return nil
}

func runnableStagedClaude(ctx context.Context, stage, target string) string {
	root := filepath.Join(stage, "node_modules")
	for _, candidate := range []string{
		filepath.Join(root, filepath.FromSlash(claudePlatformPackageFor(ctx)), "claude"),
		filepath.Join(root, ".bin", "claude"),
		filepath.Join(root, ".bin", "claude-code"),
		filepath.Join(root, "@anthropic-ai", "claude-code", "bin", "claude.exe"),
		filepath.Join(root, "@anthropic-ai", "claude-code", "bin", "claude"),
	} {
		resolved, err := filepath.EvalSymlinks(candidate)
		if err != nil {
			continue
		}
		rel, err := filepath.Rel(stage, resolved)
		if err != nil || rel == ".." || strings.HasPrefix(rel, ".."+string(os.PathSeparator)) {
			continue
		}
		probeCtx, cancel := context.WithTimeout(ctx, 5*time.Second)
		version := versionFromCLI(probeCtx, resolved)
		cancel()
		if version == target {
			return resolved
		}
	}
	return ""
}

func runStagedClaudePostinstall(ctx context.Context, stage string) error {
	node, err := exec.LookPath("node")
	if err != nil {
		return errors.New("node is not available on PATH")
	}
	packageDir := filepath.Join(stage, "node_modules", "@anthropic-ai", "claude-code")
	script := filepath.Join(packageDir, "install.cjs")
	if _, err := os.Stat(script); err != nil {
		return fmt.Errorf("locate package postinstall: %w", err)
	}
	cmd := exec.CommandContext(ctx, node, script)
	cmd.Dir = packageDir
	output := newRingBuffer(32 << 10)
	cmd.Stdout, cmd.Stderr = output, output
	if err := cmd.Run(); err != nil {
		return fmt.Errorf("run package postinstall: %w: %s", err, strings.TrimSpace(string(output.Bytes())))
	}
	return nil
}

// The long install.lock serializes installers only. The separate claude-bin
// cache lock is held only for atomic publication; PATH discovery uses a
// nonblocking attempt, so no launch waits behind either operation.
func lockClaudeInstall(ctx context.Context, path string) (func(), error) {
	f, err := os.OpenFile(path, os.O_CREATE|os.O_RDWR, 0o600)
	if err != nil {
		return nil, err
	}
	for {
		if err := ctx.Err(); err != nil {
			_ = f.Close()
			return nil, err
		}
		err := posix.Flock(int(f.Fd()), posix.LOCK_EX|posix.LOCK_NB)
		if err == nil {
			return func() { _ = f.Close() }, nil
		}
		if !errors.Is(err, syscall.EWOULDBLOCK) && !errors.Is(err, syscall.EAGAIN) {
			_ = f.Close()
			return nil, err
		}
		timer := time.NewTimer(50 * time.Millisecond)
		select {
		case <-ctx.Done():
			timer.Stop()
			_ = f.Close()
			return nil, ctx.Err()
		case <-timer.C:
		}
	}
}
