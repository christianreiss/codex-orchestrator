// Package claudekeychain keeps Claude Code's subscription login out of the
// macOS Keychain for every Claude process clx starts.
//
// On macOS Claude Code stores its OAuth login in the login Keychain and uses
// ~/.claude/.credentials.json only as a fallback; its first successful Keychain
// write deletes that file. clx syncs, refreshes, switches and purges only the
// file, so a Keychain-held login escapes the fleet's canonical-auth model.
//
// Claude Code reaches the Keychain only through the `security` tool, looked up
// on PATH. Env puts a private directory first on the child's PATH whose
// `security` stand-in answers "no such item" (exit 44) to every lookup or
// deletion of a Claude Code credential item and refuses every write (exit 1).
// Claude Code treats that as a Keychain that holds nothing and cannot store,
// which is its documented plaintext-fallback state, and keeps the login in the
// file. Every other `security` call runs /usr/bin/security unchanged.
//
// RemoveCredentialItems deletes items written before the stand-in existed (by
// an older cxx, or by a Claude started outside clx); purge, logout and
// uninstall call it.
//
// Everything here is a no-op off darwin. The behaviour was read from the Claude
// Code bundle named by VerifiedClaudeVersion; see docs/interface-clx.md
// "macOS credential store".
package claudekeychain

import (
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"time"
)

// VerifiedClaudeVersion is the Claude Code release whose Keychain protocol the
// stand-in was checked against (service names, subcommands, exit codes 44/36,
// PATH-resolved `security`). Re-run the opt-in canary test in internal/claude
// (CLX_KEYCHAIN_CANARY=1) when the fleet pin moves.
const VerifiedClaudeVersion = "2.1.336"

// RealSecurity is the system tool the stand-in delegates to and the one
// RemoveCredentialItems runs. It is an absolute path on purpose: a shimmed
// PATH must never redirect either.
const RealSecurity = "/usr/bin/security"

// dirName is the private directory under ~/.cxx holding the stand-in.
const dirName = "claude-keychain"

// itemNotFound is errSecItemNotFound as security(1) reports it.
const itemNotFound = 44

// maxDeletesPerService bounds the delete loop; security deletes one matching
// item per call, and one item per account is the realistic maximum.
const maxDeletesPerService = 8

var (
	goos        = runtime.GOOS
	userHomeDir = os.UserHomeDir
	// runSecurity runs RealSecurity with args and returns its exit code. It is
	// replaced in tests.
	runSecurity = runRealSecurity
)

// Enabled reports whether this OS needs the stand-in (darwin only).
func Enabled() bool { return goos == "darwin" }

// Dir returns the private stand-in directory for home.
func Dir(home string) string { return filepath.Join(home, ".cxx", dirName) }

// Env returns env with the stand-in directory first on PATH, creating or
// refreshing the stand-in first. Off darwin it returns env unchanged. An error
// means the stand-in is not in place; the caller must not start Claude, because
// the PATH lookup would then reach the real Keychain.
func Env(env []string) ([]string, error) {
	if !Enabled() {
		return env, nil
	}
	home, err := userHomeDir()
	if err != nil {
		return nil, fmt.Errorf("keychain stand-in: %w", err)
	}
	dir := Dir(home)
	if err := ensureShim(dir, Script(RealSecurity)); err != nil {
		return nil, fmt.Errorf("keychain stand-in: %w", err)
	}
	return withPathFirst(env, dir), nil
}

// ensureShim writes dir/security with body (mode 0700, dir 0700). An identical
// existing stand-in is left alone; anything else is replaced by rename.
func ensureShim(dir, body string) error {
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return err
	}
	info, err := os.Lstat(dir)
	if err != nil {
		return err
	}
	if !info.IsDir() {
		return fmt.Errorf("%s is not a directory", dir)
	}
	if info.Mode().Perm() != 0o700 {
		// Chmod succeeds only for the owner, so a foreign directory fails here.
		if err := os.Chmod(dir, 0o700); err != nil {
			return err
		}
	}
	path := filepath.Join(dir, "security")
	if current, err := os.Lstat(path); err == nil && current.Mode().IsRegular() && current.Mode().Perm() == 0o700 {
		if raw, err := os.ReadFile(path); err == nil && string(raw) == body {
			return nil
		}
	}
	temp, err := os.CreateTemp(dir, ".security-*")
	if err != nil {
		return err
	}
	name := temp.Name()
	defer os.Remove(name)
	if err = temp.Chmod(0o700); err == nil {
		_, err = temp.WriteString(body)
	}
	if err == nil {
		err = temp.Sync()
	}
	if closeErr := temp.Close(); err == nil {
		err = closeErr
	}
	if err != nil {
		return err
	}
	return os.Rename(name, path)
}

// withPathFirst returns env whose PATH starts with dir, exactly once. Nested
// launches (clx inside Claude's Bash tool) inherit an already shimmed PATH.
func withPathFirst(env []string, dir string) []string {
	out := make([]string, 0, len(env)+1)
	current := ""
	found := false
	for _, item := range env {
		if strings.HasPrefix(item, "PATH=") {
			if !found {
				current = strings.TrimPrefix(item, "PATH=")
				found = true
			}
			continue
		}
		out = append(out, item)
	}
	if !found {
		current = os.Getenv("PATH")
	}
	parts := []string{dir}
	for _, entry := range filepath.SplitList(current) {
		if entry != "" && filepath.Clean(entry) != filepath.Clean(dir) {
			parts = append(parts, entry)
		}
	}
	return append(out, "PATH="+strings.Join(parts, string(os.PathListSeparator)))
}

// CredentialServices lists the Keychain services Claude Code uses for its OAuth
// login without CLAUDE_CONFIG_DIR (clx always removes that variable): the
// default and custom-OAuth items, their two overflow slots, and the write probe.
func CredentialServices() []string {
	var out []string
	for _, base := range []string{"Claude Code-credentials", "Claude Code-custom-oauth-credentials"} {
		out = append(out, base, base+"-overflow-a", base+"-overflow-b")
	}
	return append(out, "Claude Code-write-check")
}

// RemoveCredentialItems deletes every Claude Code credential item from the
// user's keychain search list, whatever account it was stored under. It never
// reads an item's value. An absent item is success. Off darwin it does nothing.
// The error names each service that may still hold an item (for example when
// the keychain is locked in an SSH session) and never carries item data.
func RemoveCredentialItems(ctx context.Context) error {
	if !Enabled() {
		return nil
	}
	var left []string
	for _, service := range CredentialServices() {
		for attempt := 0; ; attempt++ {
			if attempt == maxDeletesPerService {
				left = append(left, fmt.Sprintf("%q still present after %d deletions", service, attempt))
				break
			}
			code, err := runSecurity(ctx, "delete-generic-password", "-s", service)
			if err != nil {
				left = append(left, fmt.Sprintf("%q: %v", service, err))
				break
			}
			if code == 0 {
				continue
			}
			if code != itemNotFound {
				left = append(left, fmt.Sprintf("%q: security exit %d%s", service, code, lockedHint(code)))
			}
			break
		}
	}
	if len(left) > 0 {
		return fmt.Errorf("Claude Code keychain credential item(s) not removed: %s", strings.Join(left, "; "))
	}
	return nil
}

func lockedHint(code int) string {
	switch code {
	case 36, 51:
		return " (keychain locked; unlock it with `security unlock-keychain` and retry)"
	}
	return ""
}

func runRealSecurity(ctx context.Context, args ...string) (int, error) {
	ctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, RealSecurity, args...)
	cmd.Stdin = nil
	cmd.Stdout = io.Discard
	cmd.Stderr = io.Discard
	err := cmd.Run()
	if err == nil {
		return 0, nil
	}
	var exitErr *exec.ExitError
	if errors.As(err, &exitErr) && exitErr.ExitCode() >= 0 {
		return exitErr.ExitCode(), nil
	}
	if ctx.Err() != nil {
		return -1, errors.New("security timed out")
	}
	return -1, err
}
