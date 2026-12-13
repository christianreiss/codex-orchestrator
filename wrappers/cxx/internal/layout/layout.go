// Package layout owns the one physical cxx wrapper artifact and its cdx/clx
// multicall aliases. Engine config/auth/state remain outside this package.
package layout

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"os/user"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"

	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/posix"
)

const (
	EngineCodex  = "codex"
	EngineClaude = "claude"
	EngineGrok   = "grok"
	EngineKimi   = "kimi"
	lockPrefix   = "cxx-layout-"
	// lockDirEnv replaces the fixed lock directory. Only tests set it, so
	// that their lock files stay in their own temporary directory.
	lockDirEnv = "CXX_LAYOUT_LOCK_DIR"
)

// Lock serializes cross-engine artifact, alias, and cron layout mutations.
// Per-engine run/auth locks remain separate and intentionally do not use it.
type Lock struct {
	files []*os.File
}

// AcquireForTarget keys coordination to the canonical cxx destination. Root
// cron and unprivileged interactive updates therefore share a lock without
// unnecessarily serializing unrelated custom BIN_DIR installations.
//
// The lock is several files, always taken in this order:
//
//  1. root's file in the fixed directory (lockDir). Root creates it, readable
//     by everyone; a user takes it only when it exists and root owns it, so
//     root and users exclude each other.
//  2. this user's own file in the fixed directory, which only its owner can
//     open, so the user's processes exclude each other whatever their TMPDIR
//     (cron, communicator sync workers, a login shell). When it cannot be
//     used, a file under the user's ~/.cxx takes its place.
//  3. the shared file in the fixed directory, and
//  4. the same name in this process's os.TempDir(), where releases up to
//     0.9.251 lock target. A waiting process of such a release keeps the
//     file it opened, so both are locked while those may still run.
//
// A file at one of these names that belongs to an account the lock does not
// trust is skipped rather than opened or waited for, with a warning where
// only this user or root should own one. No file is ever removed.
func AcquireForTarget(ctx context.Context, target string) (*Lock, error) {
	lock := &Lock{}
	for _, choices := range lockFilesForTarget(target) {
		for _, spec := range choices {
			f, err := acquireLockFile(ctx, spec, lock.files)
			if errors.Is(err, errLockFileUnusable) {
				continue
			}
			if err != nil {
				_ = lock.Release()
				return nil, err
			}
			if f != nil {
				lock.files = append(lock.files, f)
			}
			break
		}
	}
	if len(lock.files) == 0 {
		return nil, fmt.Errorf("open cxx layout lock: no usable lock file for %s", lockPathForTarget(target))
	}
	return lock, nil
}

// lockFile is one file of a layout lock.
type lockFile struct {
	path string
	// create makes the file when it is missing, with mode; mkdir makes its
	// directory first.
	create, mkdir bool
	mode          os.FileMode
	// shared files are opened by other accounts too and must be readable
	// by everyone.
	shared bool
	// trusted reports whether a file owned by uid may be used.
	trusted func(uid uint32) bool
	// quiet skips a file of another account without a warning: at a shared
	// name, one left by another user of the same installation is normal.
	quiet bool
}

// lockFilesForTarget lists the files of target's lock in acquisition order.
// Each entry is a list of alternatives: the first usable one is taken.
func lockFilesForTarget(target string) [][]lockFile {
	shared := func(path string) lockFile {
		return lockFile{path: path, create: true, mode: 0o666, shared: true, trusted: sharedLockTrust(target), quiet: true}
	}
	fixed, legacy := shared(lockPathForTarget(target)), shared(legacyLockPathForTarget(target))
	euid := os.Geteuid()
	if euid < 0 {
		// No user ids (Windows): the fixed directory is the per-user
		// temporary directory there.
		return [][]lockFile{{fixed}, {legacy}}
	}
	self := func(uid uint32) bool { return int64(uid) == int64(euid) }
	own := lockFile{path: ownLockPathForTarget(target, euid), create: true, mode: 0o600, trusted: self}
	var files [][]lockFile
	if euid == 0 {
		own.mode, own.shared = 0o644, true
	} else {
		files = append(files, []lockFile{{path: ownLockPathForTarget(target, 0), shared: true, trusted: func(uid uint32) bool { return uid == 0 }}})
	}
	ownChoices := []lockFile{own}
	if dir, ok := privateLockDir(); ok {
		ownChoices = append(ownChoices, lockFile{path: filepath.Join(dir, lockName(target)), create: true, mkdir: true, mode: 0o600, trusted: self})
	}
	return append(files, ownChoices, []lockFile{fixed}, []lockFile{legacy})
}

// sharedLockTrust accepts a shared file created by this user, by root, or by
// the owner of target's directory, who can change the target anyway.
func sharedLockTrust(target string) func(uint32) bool {
	owner, haveOwner := targetOwner(target)
	euid := os.Geteuid()
	return func(uid uint32) bool {
		return int64(uid) == int64(euid) || uid == 0 || (haveOwner && uid == owner)
	}
}

// targetOwner is the owner of the nearest existing directory above target.
func targetOwner(target string) (uint32, bool) {
	dir := filepath.Dir(target)
	if abs, err := filepath.Abs(dir); err == nil {
		dir = abs
	}
	for {
		if info, err := os.Stat(dir); err == nil {
			return lockFileOwner(info)
		}
		parent := filepath.Dir(dir)
		if parent == dir {
			return 0, false
		}
		dir = parent
	}
}

// privateLockDir is .cxx/locks in a home directory that belongs to this
// user, so that no other account can create anything there: HOME, or else
// the account's home (root may run with another user's HOME). It is made
// only when a lock needs it.
func privateLockDir() (string, bool) {
	homes := []string{os.Getenv("HOME")}
	if u, err := user.Current(); err == nil {
		homes = append(homes, u.HomeDir)
	}
	for _, home := range homes {
		if home == "" {
			continue
		}
		info, err := os.Stat(home)
		if err != nil {
			continue
		}
		if uid, ok := lockFileOwner(info); ok && int64(uid) == int64(os.Geteuid()) {
			return filepath.Join(home, ".cxx", "locks"), true
		}
	}
	return "", false
}

// lockFileOwner reads a file's owner; a variable so tests can stand in for
// files other accounts own.
var lockFileOwner = func(info os.FileInfo) (uint32, bool) {
	st, ok := info.Sys().(*posix.Stat_t)
	if !ok {
		return 0, false
	}
	return st.Uid, true
}

// errLockFileUnusable marks a lock file that is skipped: its directory
// refuses creation, it is optional and missing, or another account owns it.
var errLockFileUnusable = errors.New("cxx layout lock file unusable")

var warnedLockFiles sync.Map

// notOurs decides about a lock file that cannot be used as found. One that
// belongs to another account is skipped with a warning; this user's own is
// an error to fix rather than to bypass.
func notOurs(spec lockFile, info os.FileInfo, cause error) error {
	path := spec.path
	if info != nil {
		if uid, ok := lockFileOwner(info); ok && int64(uid) != int64(os.Geteuid()) {
			warnLockFile(spec, fmt.Sprintf("owned by uid %d", uid))
			return fmt.Errorf("%w: %s owned by uid %d", errLockFileUnusable, path, uid)
		}
	}
	return cause
}

func warnLockFile(spec lockFile, why string) {
	if _, seen := warnedLockFiles.LoadOrStore(spec.path, true); !seen && !spec.quiet {
		fmt.Fprintf(os.Stderr, "cxx: not using layout lock %s: %s\n", spec.path, why)
	}
}

// acquireLockFile opens and flocks one lock file. It returns nil, nil when the
// file is one already held (TMPDIR naming the fixed directory, perhaps through
// a symlink): a second flock on it would wait for this process itself.
func acquireLockFile(ctx context.Context, spec lockFile, held []*os.File) (*os.File, error) {
	path := spec.path
	if spec.mkdir {
		if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
			return nil, fmt.Errorf("%w: %v", errLockFileUnusable, err)
		}
	}
	f, created, err := openSharedLock(path, spec.create, spec.mode)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) || errors.Is(err, syscall.EROFS) {
			return nil, fmt.Errorf("%w: %v", errLockFileUnusable, err)
		}
		info, lerr := os.Lstat(path)
		if errors.Is(lerr, os.ErrNotExist) {
			// The directory refuses creation (a sandbox that leaves /tmp
			// read-only to this process).
			return nil, fmt.Errorf("%w: %v", errLockFileUnusable, err)
		}
		return nil, notOurs(spec, info, fmt.Errorf("open cxx layout lock: %w", err))
	}
	if created {
		// OpenFile's creation mode is filtered by umask; set it explicitly, so
		// that a shared file can be read-opened and flocked by a later process
		// under another UID. No data is trusted from a lock file.
		if err := f.Chmod(spec.mode); err != nil {
			_ = f.Close()
			return nil, fmt.Errorf("set cxx layout lock mode: %w", err)
		}
	}
	info, err := f.Stat()
	if err != nil {
		_ = f.Close()
		return nil, fmt.Errorf("unsafe cxx layout lock %s", path)
	}
	if !info.Mode().IsRegular() || (spec.shared && info.Mode().Perm()&0o004 == 0) {
		_ = f.Close()
		return nil, notOurs(spec, info, fmt.Errorf("unsafe cxx layout lock %s", path))
	}
	if !spec.shared && info.Mode().Perm()&0o077 != 0 {
		// A private file others can open (perhaps a link to a shared one)
		// is skipped, never changed: the inode may be another lock's.
		_ = f.Close()
		warnLockFile(spec, fmt.Sprintf("mode %#o", info.Mode().Perm()))
		return nil, fmt.Errorf("%w: %s is not private", errLockFileUnusable, path)
	}
	if uid, ok := lockFileOwner(info); ok && !spec.trusted(uid) {
		_ = f.Close()
		return nil, notOurs(spec, info, fmt.Errorf("untrusted cxx layout lock %s", path))
	}
	for _, other := range held {
		if otherInfo, err := other.Stat(); err == nil && os.SameFile(info, otherInfo) {
			_ = f.Close()
			return nil, nil
		}
	}
	for {
		err = posix.Flock(int(f.Fd()), posix.LOCK_EX|posix.LOCK_NB)
		if err == nil {
			return f, nil
		}
		if !errors.Is(err, syscall.EWOULDBLOCK) && !errors.Is(err, syscall.EAGAIN) {
			_ = f.Close()
			return nil, fmt.Errorf("acquire cxx layout lock: %w", err)
		}
		select {
		case <-ctx.Done():
			_ = f.Close()
			return nil, ctx.Err()
		case <-time.After(25 * time.Millisecond):
		}
	}
}

func openSharedLock(path string, create bool, mode os.FileMode) (*os.File, bool, error) {
	if create {
		f, err := posix.OpenFile(path, os.O_CREATE|os.O_EXCL|os.O_RDONLY|posix.O_NOFOLLOW|syscall.O_NONBLOCK, mode)
		if err == nil {
			return f, true, nil
		}
		if !errors.Is(err, os.ErrExist) {
			return nil, false, err
		}
	}
	f, err := posix.OpenFile(path, os.O_RDONLY|posix.O_NOFOLLOW|syscall.O_NONBLOCK, 0)
	return f, false, err
}

// lockDir is the one directory every process of every user takes layout
// locks in. /tmp exists on every supported Unix and is shared across UIDs;
// Windows keeps its per-user temporary directory.
func lockDir() string {
	if dir := os.Getenv(lockDirEnv); dir != "" {
		return dir
	}
	if runtime.GOOS == "windows" {
		return os.TempDir()
	}
	return "/tmp"
}

func lockName(target string) string {
	abs, err := filepath.Abs(target)
	if err == nil {
		target = filepath.Clean(abs)
	}
	sum := sha256.Sum256([]byte(target))
	return lockPrefix + hex.EncodeToString(sum[:12]) + ".lock"
}

// lockPathForTarget is the shared file in the fixed directory.
func lockPathForTarget(target string) string {
	return filepath.Join(lockDir(), lockName(target))
}

// ownLockPathForTarget is uid's file in the fixed directory; uid 0 names
// root's file.
func ownLockPathForTarget(target string, uid int) string {
	return filepath.Join(lockDir(), strings.TrimSuffix(lockName(target), ".lock")+"-"+strconv.Itoa(uid)+".lock")
}

// legacyLockPathForTarget is where 0.9.251 and earlier lock target: the
// process's os.TempDir(), which follows TMPDIR.
func legacyLockPathForTarget(target string) string {
	return filepath.Join(os.TempDir(), lockName(target))
}

// Release unlocks in the reverse order of acquisition.
func (l *Lock) Release() error {
	if l == nil {
		return nil
	}
	var err error
	for i := len(l.files) - 1; i >= 0; i-- {
		f := l.files[i]
		err = errors.Join(err, posix.Flock(int(f.Fd()), posix.LOCK_UN), f.Close())
	}
	l.files = nil
	return err
}

func WithTargetLock(ctx context.Context, target string, fn func() error) error {
	lock, err := AcquireForTarget(ctx, target)
	if err != nil {
		return err
	}
	defer lock.Release()
	return fn()
}

// EnsureAliases materializes cxx beside the running combined binary when
// needed, then atomically points aliases for the supplied enabled engines at
// the relative target "cxx". It never removes aliases: stale/offline state is
// allowed to add nothing, but cannot disable an engine.
func EnsureAliases(ctx context.Context, executable string, engines []string) (string, error) {
	return EnsureAliasesForSHA(ctx, executable, engines, "")
}

// EnsureAliasesForSHA additionally requires either the existing cxx or the
// running combined binary to match expectedSHA before replacing aliases. This
// prevents an older sibling cxx from winning during first-run migration.
func EnsureAliasesForSHA(ctx context.Context, executable string, engines []string, expectedSHA string) (string, error) {
	var canonical string
	target, err := canonicalTarget(executable)
	if err != nil {
		return "", err
	}
	err = WithTargetLock(ctx, target, func() error {
		var err error
		canonical, err = ensureCanonical(executable, expectedSHA)
		if err != nil {
			return err
		}
		// Publish before inspecting PATH shims, including on the first run.
		if _, err := ensurePathVisible(canonical); err != nil {
			return err
		}
		for _, engine := range normalizeEngines(engines) {
			if err := ensureAlias(filepath.Dir(canonical), aliasForEngine(engine)); err != nil {
				return err
			}
			if err := healTransitionShim(canonical, aliasForEngine(engine)); err != nil {
				return err
			}
		}
		return nil
	})
	return canonical, err
}

// Old transition shims embed the key from installation time. Once cxx is
// published beside one, keeping the shim makes key rotation break only the
// interactive PATH command while cron continues updating the real binary.
// Replace only our generated shim, and only where cxx already targets this
// artifact; never redirect another installation or a user-authored launcher.
// The caller holds the canonical artifact's layout lock.
func healTransitionShim(canonical, name string) error {
	shim, err := exec.LookPath(name)
	if err != nil || !samePath(filepath.Join(filepath.Dir(shim), "cxx"), canonical) {
		return nil
	}
	info, err := os.Lstat(shim)
	if err != nil || !info.Mode().IsRegular() || info.Size() > 64*1024 {
		return nil
	}
	body, err := os.ReadFile(shim)
	if err != nil {
		return err
	}
	script := string(body)
	if !isTransitionScript(script, name) {
		return nil
	}
	tmp, err := os.CreateTemp(filepath.Dir(shim), "."+name+".cxx-migrate-")
	if err != nil {
		return err
	}
	staged := tmp.Name()
	defer os.Remove(staged)
	if err := tmp.Close(); err != nil {
		return err
	}
	if err := os.Remove(staged); err != nil {
		return err
	}
	if err := os.Symlink(canonical, staged); err != nil {
		return err
	}
	current, err := os.Lstat(shim)
	if err != nil || !os.SameFile(info, current) {
		return fmt.Errorf("transition shim changed during migration: %s", shim)
	}
	currentBody, err := os.ReadFile(shim)
	if err != nil || string(currentBody) != script {
		return fmt.Errorf("transition shim content changed during migration: %s", shim)
	}
	return os.Rename(staged, shim)
}

func isTransitionScript(script, name string) bool {
	if !strings.Contains(script, "\nNAME='"+name+"'\n") {
		return false
	}
	return (strings.HasPrefix(script, "#!/bin/sh\n# Codex Orchestrator legacy transition shim for "+name+".\n") &&
		strings.Contains(script, "\nINSTALL_MODE=shim\n")) ||
		(strings.HasPrefix(script, "#!/bin/sh\n# Codex Orchestrator legacy transition launcher for "+name+".\n") &&
			strings.Contains(script, "\nINSTALL_CONTEXT=transition\n"))
}

// EnsurePathVisible makes the canonical cxx reachable by its bare name from
// PATH, and reports the link it had to create (empty when nothing was needed).
//
// A host installed by the legacy transition launcher keeps the real binary in
// $XDG_DATA_HOME/codex-orchestrator/bin and leaves only a shell shim named cdx
// or clx in a PATH directory. EnsureAliases writes aliases beside the canonical
// artifact, so on such a host nothing ever publishes the name `cxx` anywhere
// PATH can see it. Every fleet-managed reference to the bare command then
// fails: the `cxx-agent` MCP entry aborts with "No such file or directory" and
// the agent_* tools disappear without the agent being told why.
//
// The healing link is absolute and lands beside the PATH-visible shim -- the
// same directory peerBinaryPath() already treats as the fleet's binary home.
// Alias reconciliation can then migrate recognized transition shims. This
// publication step leaves a host that already resolves cxx exactly as it is.
func EnsurePathVisible(ctx context.Context, executable string) (string, error) {
	canonical, err := CanonicalExecutable(executable)
	if err != nil {
		return "", err
	}
	var link string
	err = WithTargetLock(ctx, canonical, func() error {
		var err error
		link, err = ensurePathVisible(canonical)
		return err
	})
	return link, err
}

// Caller holds the canonical artifact's layout lock.
func ensurePathVisible(canonical string) (string, error) {
	// Only an install that has completed its migration has a name to publish.
	if filepath.Base(canonical) != "cxx" {
		return "", nil
	}
	if info, statErr := os.Stat(canonical); statErr != nil || info.IsDir() {
		return "", nil
	}
	if pathResolvesTo(canonical) {
		return "", nil
	}
	dir := pathVisibleFleetDir(canonical)
	if dir == "" {
		return "", nil
	}
	link := filepath.Join(dir, "cxx")
	// An existing entry may belong to another installation, including a
	// symlink into another user's data directory. Publication is additive.
	if _, statErr := os.Lstat(link); statErr == nil {
		return "", nil
	} else if !errors.Is(statErr, os.ErrNotExist) {
		return "", statErr
	}
	if err := ensureAbsLink(link, canonical); err != nil {
		return "", err
	}
	return link, nil
}

// pathResolvesTo reports whether a bare `cxx` already reaches this artifact.
// The comparison follows symlinks on both sides: the link text alone cannot
// distinguish a healthy install from one pointing at a different binary.
func pathResolvesTo(canonical string) bool {
	found, err := exec.LookPath("cxx")
	if err != nil || found == "" {
		return false
	}
	return samePath(found, canonical)
}

func samePath(a, b string) bool {
	resolve := func(p string) string {
		if r, err := filepath.EvalSymlinks(p); err == nil {
			return filepath.Clean(r)
		}
		return filepath.Clean(p)
	}
	return resolve(a) == resolve(b)
}

// pathVisibleFleetDir returns the PATH directory that already holds a fleet
// persona command. LookPath only searches PATH, so whatever it finds is by
// construction somewhere a bare command name resolves.
func pathVisibleFleetDir(canonical string) string {
	home := filepath.Dir(canonical)
	for _, name := range []string{"cdx", "clx", "cgx", "ckx"} {
		found, err := exec.LookPath(name)
		if err != nil || found == "" {
			continue
		}
		if dir := filepath.Dir(found); !samePath(dir, home) {
			return dir
		}
	}
	return ""
}

// pathVisibleLinks lists the PATH-published links that point at this artifact.
// Only links whose text is exactly the canonical path are ours; a relative
// alias or an unrelated symlink belongs to someone else.
func pathVisibleLinks(canonical string) []string {
	var out []string
	seen := make(map[string]struct{})
	for _, dir := range filepath.SplitList(os.Getenv("PATH")) {
		if dir == "" {
			continue
		}
		for _, name := range []string{"cxx", "cdx", "clx", "cgx", "ckx"} {
			link := filepath.Join(dir, name)
			if _, ok := seen[link]; ok {
				continue
			}
			seen[link] = struct{}{}
			if target, err := os.Readlink(link); err == nil && target == canonical {
				out = append(out, link)
			}
		}
	}
	return out
}

// CommonExecutable returns an existing executable path whose basename selects
// the common `cxx` grammar, for commands that the wrapper renders into native
// configuration (MCP servers, hooks, auth helpers). The native CLI spawns such
// a path with argv[0] equal to it, and cxx picks its persona from that
// basename: a `cdx`/`clx`/`cgx` path rejects `agent ...` and `grok-auth`.
// os.Executable keeps the invoked persona symlink on macOS, while Linux
// resolves /proc/self/exe to cxx and hides the difference.
//
// Unlike CanonicalExecutable (an update destination), the result must exist:
// a legacy regular persona binary without a cxx sibling falls back to the
// resolved running path.
func CommonExecutable(executable string) (string, error) {
	canonical, err := CanonicalExecutable(executable)
	if err == nil && filepath.Base(canonical) == "cxx" {
		if info, statErr := os.Stat(canonical); statErr == nil && !info.IsDir() {
			return canonical, nil
		}
	}
	abs, absErr := filepath.Abs(executable)
	if absErr != nil {
		return "", absErr
	}
	if resolved, evalErr := filepath.EvalSymlinks(abs); evalErr == nil {
		return resolved, nil
	}
	return abs, nil
}

// SelfCommonExecutable is CommonExecutable for the running process.
func SelfCommonExecutable() (string, error) {
	exe, err := os.Executable()
	if err != nil {
		return "", err
	}
	return CommonExecutable(exe)
}

// CanonicalExecutable returns the cxx target when it exists beside a legacy
// regular cdx/clx path, otherwise the resolved running executable. This keeps
// self-update from replacing a multicall symlink with a regular file.
func CanonicalExecutable(executable string) (string, error) {
	if strings.TrimSpace(executable) == "" {
		return "", errors.New("empty executable path")
	}
	abs, err := filepath.Abs(executable)
	if err != nil {
		return "", err
	}
	resolved, err := filepath.EvalSymlinks(abs)
	if err == nil && filepath.Base(resolved) == "cxx" {
		return resolved, nil
	}
	dir := filepath.Dir(abs)
	if resolved != "" {
		dir = filepath.Dir(resolved)
	}
	candidate := filepath.Join(dir, "cxx")
	// A legacy regular cdx/clx is already the combined executable. Its update
	// destination is always the sibling cxx even on the first migration when
	// that sibling does not exist yet.
	if base := filepath.Base(resolved); base == "cdx" || base == "clx" || base == "cgx" || base == "ckx" {
		return candidate, nil
	}
	if info, statErr := os.Stat(candidate); statErr == nil && !info.IsDir() {
		return candidate, nil
	}
	if err != nil {
		return "", fmt.Errorf("resolve executable: %w", err)
	}
	return resolved, nil
}

// ReexecArgv preserves persona identity whenever the executable's canonical
// update destination is cxx, including first-run migration from a regular
// cdx/clx binary.
//
// An empty engine selects the host form (`cxx <argv...>`) instead. A
// cxx-dispatched second pass needs it: `cxx update` authenticates through one
// persona but must hand the follow-up work to the host-level command so it
// reaches every installed engine, not just the one that ran the install.
func ReexecArgv(executable, engine string, argv []string) []string {
	full := []string{executable}
	resolved, err := CanonicalExecutable(executable)
	if err == nil && engine != "" && filepath.Base(resolved) == "cxx" {
		full = append(full, engine)
	}
	return append(full, argv...)
}

// RemoveAlias removes only a managed relative alias to cxx. A regular legacy
// binary or an unrelated symlink is left untouched.
func RemoveAlias(ctx context.Context, dir, engine string) error {
	return WithTargetLock(ctx, filepath.Join(dir, "cxx"), func() error {
		alias := filepath.Join(dir, aliasForEngine(engine))
		target, err := os.Readlink(alias)
		if errors.Is(err, os.ErrNotExist) {
			return nil
		}
		if err != nil || target != "cxx" {
			return nil
		}
		if err := os.Remove(alias); err == nil || errors.Is(err, os.ErrNotExist) {
			return nil
		} else {
			return sudoRemove(alias, err)
		}
	})
}

// RemoveShared removes both managed aliases followed by the canonical cxx
// artifact. Callers must use this only after the server has confirmed that no
// engine remains; uncertainty must preserve every shared artifact.
func RemoveShared(ctx context.Context, executable string) error {
	target, err := canonicalTarget(executable)
	if err != nil {
		return err
	}
	return WithTargetLock(ctx, target, func() error {
		legacyRegular := ""
		if abs, absErr := filepath.Abs(executable); absErr == nil {
			if info, statErr := os.Lstat(abs); statErr == nil && info.Mode().IsRegular() &&
				(filepath.Base(abs) == "cdx" || filepath.Base(abs) == "clx" || filepath.Base(abs) == "cgx" || filepath.Base(abs) == "ckx") {
				// The current process proves this regular persona-named inode is the
				// combined dispatcher. Remember it for last-engine cleanup when first
				// run alias migration could not complete.
				legacyRegular = abs
			}
		}
		canonical, err := CanonicalExecutable(executable)
		if err != nil {
			return err
		}
		dir := filepath.Dir(canonical)
		var errs []error
		for _, engine := range []string{EngineCodex, EngineClaude, EngineGrok, EngineKimi} {
			alias := filepath.Join(dir, aliasForEngine(engine))
			target, readErr := os.Readlink(alias)
			if readErr == nil && target == "cxx" {
				if removeErr := removeFile(alias); removeErr != nil {
					errs = append(errs, removeErr)
				}
			}
		}
		if filepath.Base(canonical) == "cxx" {
			// Collect before removing: the link is what EnsurePathVisible
			// published into a PATH directory for a legacy transition install,
			// and it would otherwise outlive the artifact it names.
			stale := pathVisibleLinks(canonical)
			if removeErr := removeFile(canonical); removeErr != nil {
				errs = append(errs, removeErr)
			}
			for _, link := range stale {
				if removeErr := removeFile(link); removeErr != nil {
					errs = append(errs, removeErr)
				}
			}
		}
		if legacyRegular != "" {
			if removeErr := removeFile(legacyRegular); removeErr != nil {
				errs = append(errs, removeErr)
			}
		}
		return errors.Join(errs...)
	})
}

func canonicalTarget(executable string) (string, error) {
	if strings.TrimSpace(executable) == "" {
		return "", errors.New("empty executable path")
	}
	abs, err := filepath.Abs(executable)
	if err != nil {
		return "", err
	}
	resolved, resolveErr := filepath.EvalSymlinks(abs)
	if resolveErr == nil && filepath.Base(resolved) == "cxx" {
		return resolved, nil
	}
	return filepath.Join(filepath.Dir(abs), "cxx"), nil
}

func removeFile(path string) error {
	if err := os.Remove(path); err == nil || errors.Is(err, os.ErrNotExist) {
		return nil
	} else {
		return sudoRemove(path, err)
	}
}

func ensureCanonical(executable, expectedSHA string) (string, error) {
	if strings.TrimSpace(executable) == "" {
		return "", errors.New("empty executable path")
	}
	abs, err := filepath.Abs(executable)
	if err != nil {
		return "", err
	}
	resolved, resolveErr := filepath.EvalSymlinks(abs)
	if resolveErr == nil && filepath.Base(resolved) == "cxx" {
		if strings.TrimSpace(expectedSHA) != "" && !fileSHA256Matches(resolved, expectedSHA) {
			return "", fmt.Errorf("canonical cxx does not match expected sha256 %s", expectedSHA)
		}
		return resolved, nil
	}
	if resolveErr != nil && !errors.Is(resolveErr, os.ErrNotExist) {
		return "", fmt.Errorf("resolve executable: %w", resolveErr)
	}
	source := resolved
	if source == "" {
		source = abs
	}
	canonical := filepath.Join(filepath.Dir(abs), "cxx")
	legacyPersona := filepath.Base(resolved) == "cdx" || filepath.Base(resolved) == "clx" || filepath.Base(resolved) == "cgx" || filepath.Base(resolved) == "ckx"
	if legacyPersona {
		// Reaching this code proves the regular cdx/clx inode contains the
		// combined dispatcher. Prefer those executing bytes over an unrelated or
		// stale sibling cxx. With a signed checksum, an already-current sibling
		// may still win during a rolling update where the running bytes lag.
		if strings.TrimSpace(expectedSHA) != "" && !fileSHA256Matches(source, expectedSHA) {
			if fileSHA256Matches(canonical, expectedSHA) {
				return canonical, nil
			}
			return "", fmt.Errorf("neither existing cxx nor running wrapper matches expected sha256 %s", expectedSHA)
		}
		if err := InstallAtomic(source, canonical); err != nil {
			return "", fmt.Errorf("materialize %s from running wrapper: %w", canonical, err)
		}
		return canonical, nil
	}
	if info, statErr := os.Stat(canonical); statErr == nil {
		if info.IsDir() {
			return "", fmt.Errorf("canonical wrapper path %s is a directory", canonical)
		}
		if strings.TrimSpace(expectedSHA) == "" || fileSHA256Matches(canonical, expectedSHA) {
			return canonical, nil
		}
		if !fileSHA256Matches(source, expectedSHA) {
			return "", fmt.Errorf("neither existing cxx nor running wrapper matches expected sha256 %s", expectedSHA)
		}
		if err := InstallAtomic(source, canonical); err != nil {
			return "", fmt.Errorf("replace stale %s: %w", canonical, err)
		}
		return canonical, nil
	} else if !errors.Is(statErr, os.ErrNotExist) {
		return "", statErr
	}
	if strings.TrimSpace(expectedSHA) != "" && !fileSHA256Matches(source, expectedSHA) {
		return "", fmt.Errorf("running wrapper does not match expected sha256 %s", expectedSHA)
	}
	if err := InstallAtomic(source, canonical); err != nil {
		return "", fmt.Errorf("materialize %s: %w", canonical, err)
	}
	return canonical, nil
}

func fileSHA256Matches(path, expected string) bool {
	f, err := os.Open(path)
	if err != nil {
		return false
	}
	defer f.Close()
	h := sha256.New()
	if _, err := io.Copy(h, f); err != nil {
		return false
	}
	return strings.EqualFold(hex.EncodeToString(h.Sum(nil)), strings.TrimSpace(expected))
}

func ensureAlias(dir, name string) error {
	alias := filepath.Join(dir, name)
	if info, err := os.Lstat(alias); err == nil {
		if info.IsDir() {
			return fmt.Errorf("wrapper alias path %s is a directory", alias)
		}
		if target, readErr := os.Readlink(alias); readErr == nil && target == "cxx" {
			return nil
		}
	} else if !errors.Is(err, os.ErrNotExist) {
		return err
	}
	tmp := filepath.Join(dir, "."+name+".cxx-link-"+strconv.Itoa(os.Getpid()))
	_ = os.Remove(tmp)
	if err := os.Symlink("cxx", tmp); err != nil {
		return sudoAlias(alias, err)
	}
	if err := os.Rename(tmp, alias); err != nil {
		_ = os.Remove(tmp)
		return sudoAlias(alias, err)
	}
	return nil
}

// ensureAbsLink points name at an absolute target in another directory. It is
// deliberately not ensureAlias: that one writes the relative text "cxx" and
// short-circuits on it, which across directories would produce a cxx symlink
// naming itself. The self-reference resolves to nothing, and unlike the missing
// file it replaces, PATH lookup would then succeed and the failure would arrive
// as ELOOP from the engine instead of a plain ENOENT.
func ensureAbsLink(link, target string) error {
	if info, err := os.Lstat(link); err == nil {
		if info.IsDir() {
			return fmt.Errorf("wrapper path link %s is a directory", link)
		}
		if info.Mode().IsRegular() {
			return fmt.Errorf("wrapper path link %s is a regular file", link)
		}
		if current, readErr := os.Readlink(link); readErr == nil && current == target {
			return nil
		}
	} else if !errors.Is(err, os.ErrNotExist) {
		return err
	}
	dir := filepath.Dir(link)
	tmp := filepath.Join(dir, "."+filepath.Base(link)+".cxx-path-"+strconv.Itoa(os.Getpid()))
	_ = os.Remove(tmp)
	if err := os.Symlink(target, tmp); err != nil {
		return sudoAbsLink(link, target, err)
	}
	if err := os.Rename(tmp, link); err != nil {
		_ = os.Remove(tmp)
		return sudoAbsLink(link, target, err)
	}
	return nil
}

func sudoAbsLink(link, target string, cause error) error {
	if _, err := exec.LookPath("sudo"); err != nil {
		return cause
	}
	if info, err := os.Lstat(link); err == nil && info.IsDir() {
		return fmt.Errorf("wrapper path link %s is a directory", link)
	} else if err != nil && !errors.Is(err, os.ErrNotExist) {
		return err
	}
	tmp, err := privilegedTempPath(link, "path")
	if err != nil {
		return fmt.Errorf("%v; allocate sudo path-link staging path: %w", cause, err)
	}
	out, err := runSudo("ln", "-s", target, tmp)
	if err != nil {
		return fmt.Errorf("%v; sudo path link failed: %w: %s", cause, err, strings.TrimSpace(string(out)))
	}
	defer runSudo("rm", "-f", tmp)
	mvArgs := []string{"mv", "-f"}
	if runtime.GOOS == "linux" {
		mvArgs = append(mvArgs, "-T")
	}
	mvArgs = append(mvArgs, tmp, link)
	out, err = runSudo(mvArgs...)
	if err != nil {
		return fmt.Errorf("%v; sudo atomic path-link move failed: %w: %s", cause, err, strings.TrimSpace(string(out)))
	}
	return nil
}

// InstallAtomic copies source to a same-directory temporary file and renames
// it over dest. Its privileged fallback follows the same stage-and-rename
// protocol; it never truncates the live wrapper in place.
func InstallAtomic(source, dest string) error {
	if info, err := os.Lstat(dest); err == nil && info.IsDir() {
		return fmt.Errorf("wrapper destination %s is a directory", dest)
	} else if err != nil && !errors.Is(err, os.ErrNotExist) {
		return err
	}
	in, err := os.Open(source)
	if err != nil {
		return err
	}
	defer in.Close()
	out, err := os.CreateTemp(filepath.Dir(dest), ".cxx-*.new")
	if err != nil {
		return sudoInstall(source, dest, err)
	}
	tmp := out.Name()
	defer os.Remove(tmp)
	if _, err := io.Copy(out, in); err != nil {
		_ = out.Close()
		return err
	}
	if err := out.Sync(); err != nil {
		_ = out.Close()
		return err
	}
	if err := out.Close(); err != nil {
		return err
	}
	if err := os.Chmod(tmp, 0o755); err != nil {
		return err
	}
	if err := os.Rename(tmp, dest); err != nil {
		return sudoInstall(source, dest, err)
	}
	return nil
}

func normalizeEngines(engines []string) []string {
	seen := map[string]bool{}
	out := make([]string, 0, 2)
	for _, engine := range engines {
		engine = strings.ToLower(strings.TrimSpace(engine))
		if (engine == EngineCodex || engine == EngineClaude || engine == EngineGrok || engine == EngineKimi) && !seen[engine] {
			seen[engine] = true
			out = append(out, engine)
		}
	}
	return out
}

func aliasForEngine(engine string) string {
	switch engine {
	case EngineCodex:
		return "cdx"
	case EngineClaude:
		return "clx"
	case EngineGrok:
		return "cgx"
	case EngineKimi:
		return "ckx"
	default:
		return ""
	}
}

func sudoInstall(source, dest string, cause error) error {
	if _, err := exec.LookPath("sudo"); err != nil {
		return cause
	}
	tmp, err := privilegedTempPath(dest, "new")
	if err != nil {
		return fmt.Errorf("%v; allocate sudo staging path: %w", cause, err)
	}
	out, err := runSudo("install", "-m", "0755", source, tmp)
	if err != nil {
		return fmt.Errorf("%v; sudo install failed: %w: %s", cause, err, strings.TrimSpace(string(out)))
	}
	defer runSudo("rm", "-f", tmp) // best-effort cleanup after a failed move
	out, err = runSudo("mv", "-f", tmp, dest)
	if err != nil {
		return fmt.Errorf("%v; sudo atomic move failed: %w: %s", cause, err, strings.TrimSpace(string(out)))
	}
	return nil
}

func sudoAlias(alias string, cause error) error {
	if _, err := exec.LookPath("sudo"); err != nil {
		return cause
	}
	if info, err := os.Lstat(alias); err == nil && info.IsDir() {
		return fmt.Errorf("wrapper alias path %s is a directory", alias)
	} else if err != nil && !errors.Is(err, os.ErrNotExist) {
		return err
	}
	tmp, err := privilegedTempPath(alias, "link")
	if err != nil {
		return fmt.Errorf("%v; allocate sudo alias staging path: %w", cause, err)
	}
	out, err := runSudo("ln", "-s", "cxx", tmp)
	if err != nil {
		return fmt.Errorf("%v; sudo alias failed: %w: %s", cause, err, strings.TrimSpace(string(out)))
	}
	defer runSudo("rm", "-f", tmp)
	mvArgs := []string{"mv", "-f"}
	if runtime.GOOS == "linux" {
		mvArgs = append(mvArgs, "-T")
	}
	mvArgs = append(mvArgs, tmp, alias)
	out, err = runSudo(mvArgs...)
	if err != nil {
		return fmt.Errorf("%v; sudo atomic alias move failed: %w: %s", cause, err, strings.TrimSpace(string(out)))
	}
	return nil
}

var runSudo = func(args ...string) ([]byte, error) {
	return exec.Command("sudo", append([]string{"-n"}, args...)...).CombinedOutput()
}

func privilegedTempPath(dest, kind string) (string, error) {
	var nonce [16]byte
	if _, err := rand.Read(nonce[:]); err != nil {
		return "", err
	}
	return filepath.Join(filepath.Dir(dest), "."+filepath.Base(dest)+".cxx-"+kind+"-"+hex.EncodeToString(nonce[:])), nil
}

func sudoRemove(path string, cause error) error {
	if _, err := exec.LookPath("sudo"); err != nil {
		return cause
	}
	out, err := exec.Command("sudo", "-n", "rm", "-f", path).CombinedOutput()
	if err != nil {
		return fmt.Errorf("%v; sudo remove failed: %w: %s", cause, err, strings.TrimSpace(string(out)))
	}
	return nil
}
