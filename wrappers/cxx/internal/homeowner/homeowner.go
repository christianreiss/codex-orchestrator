// Package homeowner keeps root runs out of other users' homes and lets a user
// whose wrapper files were left root-owned by such a run repair them.
//
// Background: older cxx releases run as root with HOME=/home/<user> (a cron line
// or `sudo` keeping HOME) wrote root-owned 0600 files into that home. The signed
// config then became unreadable for its owner, and every managed launch failed
// with a permission error nobody noticed for weeks.
package homeowner

import (
	"context"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"time"

	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/engine"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/posix"
)

// Seams: tests cannot change their effective IDs, own files as root, or run sudo.
var (
	effectiveUID = os.Geteuid
	effectiveGID = os.Getegid
	ownerOf      = lstatOwner
	lookPath     = exec.LookPath
	runSudo      = func(ctx context.Context, args ...string) ([]byte, error) {
		return exec.CommandContext(ctx, "sudo", append([]string{"-n"}, args...)...).CombinedOutput()
	}
)

// sudoTimeout bounds the non-interactive repair; sudo -n never prompts, so only
// a pathological find over a huge tree can take this long.
const sudoTimeout = 60 * time.Second

func lstatOwner(path string) (int, bool) {
	info, err := os.Lstat(path)
	if err != nil {
		return 0, false
	}
	st, ok := info.Sys().(*posix.Stat_t)
	if !ok {
		return 0, false
	}
	return int(st.Uid), true
}

// ForeignHomeError reports a root run whose HOME belongs to another account.
type ForeignHomeError struct {
	Home string
	UID  int
}

func (e *ForeignHomeError) Error() string {
	return fmt.Sprintf("HOME (%s) belongs to uid %d; run as that user or use sudo -H", e.Home, e.UID)
}

// Diagnostic follows the operatorerror convention used by terminalui.
func (e *ForeignHomeError) Diagnostic() (string, []string) {
	return "Running as root with another user's home", []string{
		fmt.Sprintf("HOME (%s) belongs to uid %d. A run as root would leave root-owned files there that the owner can no longer read.", e.Home, e.UID),
		"Run this command as that user, or as root with root's own home (sudo -H, or sudo -i).",
	}
}

// CheckHome refuses an effective-root process whose HOME belongs to another
// uid. It is meant for the commands that write wrapper configuration, sync
// content, housekeeping or maintenance state into HOME. Root with its own HOME,
// any non-root caller, an unset HOME and platforms without POSIX owners pass.
func CheckHome() error {
	if effectiveUID() != 0 {
		return nil
	}
	home := strings.TrimSpace(os.Getenv("HOME"))
	if home == "" {
		return nil
	}
	// Follow a symlinked HOME (e.g. /home -> /usr/home): ownership is that of
	// the directory the files land in.
	info, err := os.Stat(home)
	if err != nil {
		return nil
	}
	st, ok := info.Sys().(*posix.Stat_t)
	if !ok || st.Uid == 0 {
		return nil
	}
	return &ForeignHomeError{Home: home, UID: int(st.Uid)}
}

// RootOwnedInOwnDir reports the leftover of a root run in the caller's home:
// path belongs to uid 0, its directory belongs to the (non-root) caller.
func RootOwnedInOwnDir(path string) bool {
	uid := effectiveUID()
	if uid == 0 || path == "" {
		return false
	}
	fileUID, ok := ownerOf(path)
	if !ok || fileUID != 0 {
		return false
	}
	dirUID, ok := ownerOf(filepath.Dir(path))
	return ok && dirUID == uid
}

// RepairRoots lists the wrapper-owned paths under home that a repair may touch:
// the directory holding configPath (only when it lies under home), the wrapper
// state and cache directories, and every engine's native home. A root that is
// missing, is a symlink, or would resolve outside home is left out.
func RepairRoots(home, configPath string) []string {
	home = filepath.Clean(strings.TrimSpace(home))
	if home == "" || home == "." || home == "/" || !filepath.IsAbs(home) {
		return nil
	}
	candidates := []string{
		filepath.Join(home, ".config", "codex-orchestrator"),
		filepath.Join(home, ".cxx"),
		filepath.Join(home, ".clx"),
		filepath.Join(home, ".ckx"),
		filepath.Join(home, ".claude"),
		filepath.Join(home, ".claude.json"),
		filepath.Join(home, ".codex"),
		filepath.Join(home, ".grok"),
		filepath.Join(home, ".kimi-code"),
		filepath.Join(home, ".cache", "codex-orchestrator"),
	}
	if configPath != "" {
		candidates = append([]string{filepath.Dir(configPath)}, candidates...)
	}
	for _, d := range engine.All() {
		if value := strings.TrimSpace(os.Getenv(d.HomeEnv)); value != "" {
			candidates = append(candidates, value)
		}
	}
	seen := map[string]bool{}
	var roots []string
	for _, candidate := range candidates {
		if !filepath.IsAbs(candidate) {
			continue
		}
		candidate = filepath.Clean(candidate)
		if seen[candidate] || !within(home, candidate) {
			continue
		}
		seen[candidate] = true
		info, err := os.Lstat(candidate)
		if err != nil || info.Mode()&os.ModeSymlink != 0 {
			continue
		}
		// A symlinked parent (~/.config -> elsewhere) would carry the repair out
		// of home; compare the resolved location as well.
		if resolved, err := filepath.EvalSymlinks(candidate); err != nil || !withinResolvedHome(home, resolved) {
			continue
		}
		roots = append(roots, candidate)
	}
	return roots
}

func within(home, path string) bool {
	rel, err := filepath.Rel(home, path)
	return err == nil && rel != "." && rel != ".." && !strings.HasPrefix(rel, ".."+string(filepath.Separator)) && !filepath.IsAbs(rel)
}

func withinResolvedHome(home, resolved string) bool {
	if realHome, err := filepath.EvalSymlinks(home); err == nil {
		home = realHome
	}
	return within(home, resolved)
}

// ManualCommand is the copy-paste repair for roots.
func ManualCommand(roots []string) string {
	quoted := make([]string, 0, len(roots))
	for _, root := range roots {
		quoted = append(quoted, shellQuote(root))
	}
	return `sudo chown -hR "$USER:" ` + strings.Join(quoted, " ")
}

func shellQuote(value string) string {
	if value != "" && strings.IndexFunc(value, func(r rune) bool {
		return !(r >= 'a' && r <= 'z' || r >= 'A' && r <= 'Z' || r >= '0' && r <= '9' || strings.ContainsRune("/._-+,:@", r))
	}) < 0 {
		return value
	}
	return "'" + strings.ReplaceAll(value, "'", `'\''`) + "'"
}

// ErrNoSudo means sudo is not installed; the caller shows ManualCommand.
var ErrNoSudo = errors.New("sudo is not available")

// Repair hands every entry owned by uid 0 below roots back to the caller,
// through non-interactive sudo. find never follows symlinks (-P is its
// default) and stays on each root's filesystem; chown -h changes a symlink
// itself, never its target. Entries owned by anyone else are left alone.
// Roots must come from RepairRoots.
func Repair(ctx context.Context, roots []string) error {
	if len(roots) == 0 {
		return errors.New("no wrapper-owned paths to repair")
	}
	if effectiveUID() == 0 {
		return errors.New("refusing to repair as root")
	}
	if _, err := lookPath("sudo"); err != nil {
		return ErrNoSudo
	}
	ctx, cancel := context.WithTimeout(ctx, sudoTimeout)
	defer cancel()
	owner := strconv.Itoa(effectiveUID()) + ":" + strconv.Itoa(effectiveGID())
	args := append([]string{"find"}, roots...)
	args = append(args, "-xdev", "-user", "0", "-exec", "chown", "-h", owner, "{}", "+")
	if out, err := runSudo(ctx, args...); err != nil {
		detail := strings.TrimSpace(string(out))
		if detail == "" {
			return fmt.Errorf("sudo -n find/chown: %w", err)
		}
		return fmt.Errorf("sudo -n find/chown: %w: %s", err, detail)
	}
	return nil
}

// OverrideForTest replaces the effective uid and the owner lookup for tests in
// other packages, which can neither run as root nor create root-owned files.
// It returns the function that restores the real ones.
func OverrideForTest(uid int, owner func(path string) (int, bool)) (restore func()) {
	oldUID, oldOwner := effectiveUID, ownerOf
	effectiveUID = func() int { return uid }
	if owner != nil {
		ownerOf = owner
	}
	return func() { effectiveUID, ownerOf = oldUID, oldOwner }
}
