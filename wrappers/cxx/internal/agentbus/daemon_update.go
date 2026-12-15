package agentbus

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"os/user"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"

	engines "github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/engine"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/layout"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/posix"
)

// The system daemon is updated in two steps. Staging (private binary copy,
// unit, daemon-reload, deployment marker) may happen at any time: each file is
// replaced by an atomic rename, and a running process keeps its old inode.
// Activation (the restart) happens only while the daemon runs no operation and
// no peer delivery, because KillMode=control-group ends every process of the
// unit. A daemon from this release restarts itself when idle; an older one is
// restarted by a later reconcile once its journals show it idle.

const daemonServiceUnit = "cxx-daemon.service"

var (
	daemonUnitPath   = "/etc/systemd/system/cxx-daemon.service"
	daemonInstallDir = "/usr/local/lib/cxx-daemon"
	daemonProcRoot   = "/proc"
	daemonEUID       = os.Geteuid
	daemonLoadConfig = daemonConfig
	daemonLookupUser = user.Lookup
	daemonSystemctl  = func(stdout, stderr io.Writer, args ...string) error {
		return runServiceProcess(stdout, stderr, "systemctl", args...)
	}
	daemonMainPID = func() (int, error) {
		out, err := exec.Command("systemctl", "show", "-p", "MainPID", "--value", daemonServiceUnit).Output()
		if err != nil {
			return 0, fmt.Errorf("systemctl show %s: %w", daemonServiceUnit, err)
		}
		return strconv.Atoi(strings.TrimSpace(string(out)))
	}
	daemonLookPath = exec.LookPath
	daemonSudo     = func(ctx context.Context, args ...string) ([]byte, error) {
		cmd := exec.CommandContext(ctx, "sudo", append([]string{"-n"}, args...)...)
		// sudo's own refusals are told apart by their C-locale text.
		cmd.Env = append(os.Environ(), "LC_ALL=C")
		return cmd.CombinedOutput()
	}
	daemonTrustedExecutable = rootOwnedExecutable
	// daemonEscalationRetry spaces out retries of an escalated update that
	// sudo allowed but that failed, for the same pending binary.
	daemonEscalationRetry = time.Hour
	// daemonUpdateCheckEvery is how often a running daemon compares itself
	// with the staged binary and unit.
	daemonUpdateCheckEvery = time.Minute
	// daemonDeferredRetry spaces out escalations while an older daemon is
	// too busy to restart; each one costs sudo, a config fetch and a reload.
	daemonDeferredRetry = 15 * time.Minute
	// daemonStateCount counts running work in a daemon state directory.
	daemonStateCount     = daemonStateBusy
	daemonProcessStarted = func(pid int) (time.Time, error) { return processStart(daemonProcRoot, pid) }
)

// daemonDeferredExit is the status of an escalated update that staged the
// files but left the restart to a later pass because the daemon was busy
// (EX_TEMPFAIL). sudo passes it through unchanged.
const daemonDeferredExit = 75

var errDaemonRestartDeferred = errors.New("the restart waits until the daemon is idle")

// daemonRestartAttempts bounds how often a daemon exits for one staged marker
// without ever starting at it.
const daemonRestartAttempts = 3

func daemonInstalledBinary() string    { return filepath.Join(daemonInstallDir, "cxx") }
func daemonDeploymentMarker() string   { return filepath.Join(daemonInstallDir, "deployment") }
func daemonRestartPendingPath() string { return filepath.Join(daemonInstallDir, "restart-pending") }

// errDaemonUpdateRestart ends an idle daemon with a non-zero status, so the
// unit's Restart=on-failure (present in every unit cxx has written) starts the
// staged binary and unit.
var errDaemonUpdateRestart = errors.New("restarting onto the updated daemon binary or unit")

type daemonMode int

const (
	daemonModeInstall   daemonMode = iota // explicit `cxx daemon install`
	daemonModeReconcile                   // a root-run sync, cron or launch
	daemonModeUpdate                      // escalated from an unprivileged reconcile
)

// installHostDaemon stages the current wrapper as the daemon's private binary
// and activates it under the idle gate. Two reconciles (cron and an
// interactive launch, or root and an escalated user) serialize on the layout
// lock of the installed binary.
func installHostDaemon(mode daemonMode, expectSHA string, stdout, stderr io.Writer) error {
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Minute)
	defer cancel()
	configTimeout := 2 * time.Minute
	if mode != daemonModeInstall {
		configTimeout = 10 * time.Second // the launch path waits for this
	}
	configCtx, stopConfig := context.WithTimeout(ctx, configTimeout)
	configs, _, settings, err := daemonLoadConfig(configCtx)
	stopConfig()
	if err != nil {
		return err
	}
	if !settings.Enabled {
		if mode == daemonModeInstall {
			return errors.New("enable the host daemon in the WebUI first")
		}
		return nil // the connected service drains itself
	}
	account, err := daemonLookupUser(settings.Username)
	if err != nil {
		return err
	}
	exe, err := daemonExecutable()
	if err != nil {
		return err
	}
	body, err := os.ReadFile(exe)
	if err != nil {
		return err
	}
	sum := sha256.Sum256(body)
	digest := hex.EncodeToString(sum[:])
	if expectSHA != "" && digest != expectSHA {
		return errors.New("the wrapper changed while the daemon update ran; the next sync retries it")
	}
	var env strings.Builder
	for _, d := range engines.All() {
		cfg := configs[d.Name]
		if cfg == nil {
			continue
		}
		path, ok := daemonAccountConfigPath(cfg.SourcePath(), d.Name, account.HomeDir)
		if !ok {
			continue
		}
		fmt.Fprintf(&env, "Environment=%s\n", systemdQuote(d.ConfigEnv+"="+path))
	}
	if env.Len() == 0 {
		return fmt.Errorf("daemon user %s has no enrolled engine config under %s", settings.Username, account.HomeDir)
	}
	installed := daemonInstalledBinary()
	unit := hostDaemonUnit(settings.Username, account.HomeDir, env.String(), installed)
	if mode == daemonModeUpdate {
		// An escalated update only refreshes a service the operator installed;
		// installing it or changing its account stays an explicit install.
		if err := daemonUpdateAllowed(daemonUnitPath, settings.Username); err != nil {
			return err
		}
	}
	wait := 2 * time.Minute
	if mode != daemonModeInstall {
		wait = 5 * time.Second
	}
	lockCtx, stopLock := context.WithTimeout(ctx, wait)
	defer stopLock()
	lock, err := layout.AcquireForTarget(lockCtx, installed)
	if err != nil {
		if mode != daemonModeInstall && lockCtx.Err() != nil {
			fmt.Fprintln(stdout, "host daemon: another reconcile is updating "+daemonServiceUnit)
			if mode == daemonModeUpdate {
				return errDaemonRestartDeferred
			}
			return nil
		}
		return err
	}
	defer lock.Release()
	// The idle gate reads the state of the account the running daemon uses,
	// which differs from the configured one while an account change is staged.
	stateHome := account.HomeDir
	if running := installedDaemonUser(daemonUnitPath); running != "" && running != settings.Username {
		previous, err := daemonLookupUser(running)
		if err != nil {
			return fmt.Errorf("daemon account %s of the running service: %w", running, err)
		}
		stateHome = previous.HomeDir
	}
	d := daemonDeployment{
		installed: installed,
		unitPath:  daemonUnitPath,
		marker:    daemonDeploymentMarker(),
		pending:   daemonRestartPendingPath(),
		procRoot:  daemonProcRoot,
		stateDir:  filepath.Join(stateHome, ".cxx", "daemon"),
		update:    mode == daemonModeUpdate,
	}
	pid, err := daemonMainPID()
	if err != nil {
		return err
	}
	changed, id, err := d.stage(pid, body, digest, []byte(unit), stdout, stderr)
	if err != nil {
		return err
	}
	deferred, err := d.activate(pid, id, changed, stdout, stderr)
	if err == nil && deferred && mode == daemonModeUpdate {
		return errDaemonRestartDeferred
	}
	return err
}

// installedDaemonUser is the User= of the installed unit, or "" without one.
func installedDaemonUser(unitPath string) string {
	body, err := os.ReadFile(unitPath)
	if err != nil {
		return ""
	}
	for _, line := range strings.Split(string(body), "\n") {
		if value, ok := strings.CutPrefix(line, "User="); ok {
			return value
		}
	}
	return ""
}

// daemonUpdateAllowed requires an installed unit that already runs as user.
func daemonUpdateAllowed(unitPath, username string) error {
	if _, err := os.Stat(unitPath); err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return errors.New("the system service is not installed: run 'sudo cxx daemon install'")
		}
		return err
	}
	switch value := installedDaemonUser(unitPath); value {
	case username:
		return nil
	case "":
		return errors.New("the installed unit names no account: run 'sudo cxx daemon install'")
	default:
		return fmt.Errorf("the daemon account changed from %s to %s: run 'sudo cxx daemon install'", value, username)
	}
}

type daemonDeployment struct {
	installed, unitPath, marker, pending, procRoot, stateDir string
	// update is an escalated refresh: it may stage and restart a running
	// daemon, but never starts a stopped one or enables a disabled one.
	update bool
}

// stage writes what changed and records the deployment that systemd now has
// loaded. The marker is written last, after daemon-reload, so a daemon that
// restarts for it always starts the definition it names.
func (d daemonDeployment) stage(pid int, body []byte, digest string, unit []byte, stdout, stderr io.Writer) (bool, string, error) {
	if err := os.MkdirAll(filepath.Dir(d.installed), 0o755); err != nil {
		return false, "", err
	}
	binaryChanged := true
	if current, err := fileSHA256(d.installed); err == nil && current == digest {
		binaryChanged = false
	}
	existing, _ := os.ReadFile(d.unitPath)
	if binaryChanged || !bytes.Equal(existing, unit) {
		// Recorded before the first change and removed only once the service
		// runs it: a pass that fails half way still leaves the next
		// unprivileged reconcile a reason to ask again.
		if err := writePublicFile(d.pending, []byte(strconv.Itoa(pid)+"\n")); err != nil {
			return false, "", err
		}
	}
	if binaryChanged {
		if err := replaceServiceBinary(d.installed, body); err != nil {
			return false, "", err
		}
	}
	unitChanged, err := writePublicFileIfChanged(d.unitPath, unit)
	if err != nil {
		return false, "", err
	}
	if err := daemonSystemctl(stdout, stderr, "daemon-reload"); err != nil {
		return false, "", err
	}
	if !d.update {
		if err := daemonSystemctl(stdout, stderr, "enable", daemonServiceUnit); err != nil {
			return false, "", err
		}
	}
	id := serviceDeploymentID(digest, unit)
	if readDaemonMarker(d.marker) != id {
		if err := writePublicFile(d.marker, []byte(id+"\n")); err != nil {
			return false, "", err
		}
	}
	return binaryChanged || unitChanged, id, nil
}

// activate starts a stopped daemon at once and restarts a running one only
// when it is stale and idle. A stale busy daemon keeps running; a restart
// pending marker (world-readable) lets a later unprivileged reconcile ask
// again. deferred reports that case.
func (d daemonDeployment) activate(pid int, id string, changed bool, stdout, stderr io.Writer) (bool, error) {
	started := func() (bool, error) {
		if d.update {
			// An escalated update leaves the service's state to the operator.
			_ = os.Remove(d.pending)
			if pid <= 0 {
				fmt.Fprintf(stdout, "host daemon: %s update staged; the service is stopped and runs it when started\n", daemonServiceUnit)
			} else {
				fmt.Fprintf(stdout, "host daemon: %s is current\n", daemonServiceUnit)
			}
			return false, nil
		}
		if err := daemonSystemctl(stdout, stderr, "start", daemonServiceUnit); err != nil {
			return false, err
		}
		_ = os.Remove(d.pending)
		fmt.Fprintf(stdout, "host daemon: %s enabled · started (connection: cxx daemon status)\n", daemonServiceUnit)
		return false, nil
	}
	if pid <= 0 {
		return started()
	}
	exeCurrent := sameFilePath(filepath.Join(d.procRoot, strconv.Itoa(pid), "exe"), d.installed)
	if record, ok := readDaemonSelfRestart(d.stateDir); ok && record.PID == pid {
		if exeCurrent && record.Deployment == id {
			return started()
		}
		_ = os.Remove(d.pending)
		fmt.Fprintf(stdout, "host daemon: %s enabled · update staged; the daemon restarts itself when idle\n", daemonServiceUnit)
		return false, nil
	}
	if !changed && exeCurrent && readDaemonPendingPID(d.pending) != pid {
		return started()
	}
	// An older daemon cannot restart itself. Its journals are its status;
	// journals older than the process were left by an earlier one.
	since, err := daemonProcessStarted(pid)
	if err != nil {
		since = time.Time{} // unknown: every unfinished journal counts
	}
	busy, err := daemonStateCount(d.stateDir, since)
	if err == nil && busy == 0 {
		restarted, err := d.restartIdle(since, stdout, stderr)
		if err != nil || restarted {
			return false, err
		}
		busy = 1 // work arrived during the final check
	}
	if err := writePublicFile(d.pending, []byte(strconv.Itoa(pid)+"\n")); err != nil {
		return false, err
	}
	reason := fmt.Sprintf("operations running: %d", busy)
	if err != nil {
		reason = "its state is unreadable"
	}
	fmt.Fprintf(stdout, "host daemon: %s enabled · update staged; restart waits until the daemon is idle (%s)\n", daemonServiceUnit, reason)
	return true, nil
}

// restartIdle reads the old daemon's state once more right before the
// restart and restarts only if it is still idle. The process is deliberately
// not paused: a reconcile that died while it was paused would leave the
// daemon frozen with nobody to continue it. What remains is the moment
// between this read and systemd's stop signal.
func (d daemonDeployment) restartIdle(since time.Time, stdout, stderr io.Writer) (bool, error) {
	if busy, err := daemonStateCount(d.stateDir, since); err != nil || busy != 0 {
		return false, nil
	}
	if err := daemonSystemctl(stdout, stderr, "restart", daemonServiceUnit); err != nil {
		return false, err
	}
	_ = os.Remove(d.pending)
	fmt.Fprintf(stdout, "host daemon: %s enabled · restarted (connection: cxx daemon status)\n", daemonServiceUnit)
	return true, nil
}

// processStart reads when pid started from /proc: field 22 of
// /proc/<pid>/stat in clock ticks since boot, plus btime from /proc/stat.
func processStart(procRoot string, pid int) (time.Time, error) {
	stat, err := os.ReadFile(filepath.Join(procRoot, strconv.Itoa(pid), "stat"))
	if err != nil {
		return time.Time{}, err
	}
	boot, err := os.ReadFile(filepath.Join(procRoot, "stat"))
	if err != nil {
		return time.Time{}, err
	}
	return parseProcessStart(stat, boot)
}

// Linux reports process times in USER_HZ, which is 100 on every architecture
// cxx ships for.
const userHZ = 100

func parseProcessStart(stat, procStat []byte) (time.Time, error) {
	text := string(stat)
	end := strings.LastIndexByte(text, ')')
	if end < 0 {
		return time.Time{}, errors.New("malformed process stat")
	}
	fields := strings.Fields(text[end+1:])
	// fields[0] is field 3 (state); starttime is field 22.
	if len(fields) < 20 {
		return time.Time{}, errors.New("malformed process stat")
	}
	ticks, err := strconv.ParseInt(fields[19], 10, 64)
	if err != nil {
		return time.Time{}, err
	}
	for _, line := range strings.Split(string(procStat), "\n") {
		if value, ok := strings.CutPrefix(line, "btime "); ok {
			boot, err := strconv.ParseInt(strings.TrimSpace(value), 10, 64)
			if err != nil {
				return time.Time{}, err
			}
			return time.Unix(boot, 0).Add(time.Duration(ticks) * time.Second / userHZ), nil
		}
	}
	return time.Time{}, errors.New("no boot time in /proc/stat")
}

// daemonStateBusy counts work in a daemon's state directory: an operation
// journal without a result, or a peer receipt not yet ready. Both formats are
// unchanged since 0.9.251, so they also describe a daemon that predates
// self-restart.
//
// A journal without a result whose last write precedes since (the running
// process's start) belongs to an earlier process: nothing runs it, and
// 0.9.251 resolves it as "unknown" only after it reaches the server, so it
// must not hold the restart. Peer receipts need no such bound, because every
// daemon start marks the earlier ones ready.
func daemonStateBusy(dir string, since time.Time) (int, error) {
	if _, err := os.Stat(dir); errors.Is(err, os.ErrNotExist) {
		return 0, nil
	}
	busy := 0
	journals, err := filepath.Glob(filepath.Join(dir, "*.json"))
	if err != nil {
		return 0, err
	}
	for _, path := range journals {
		if filepath.Base(path) == "deadline.json" {
			continue
		}
		if !since.IsZero() {
			if info, err := os.Lstat(path); err == nil && info.Mode().IsRegular() && info.ModTime().Before(since.Add(-2*time.Second)) {
				continue
			}
		}
		body, err := readDaemonStateFile(path)
		if errors.Is(err, os.ErrNotExist) {
			continue
		}
		var j daemonJournal
		if err != nil || json.Unmarshal(body, &j) != nil || j.Result == nil {
			busy++ // unreadable counts as busy: the restart waits
		}
	}
	receipts, _ := filepath.Glob(filepath.Join(dir, "receipts", "*.json"))
	for _, path := range receipts {
		body, err := readDaemonStateFile(path)
		if errors.Is(err, os.ErrNotExist) {
			continue
		}
		if err != nil {
			busy++
			continue
		}
		var receipt map[string]any
		if json.Unmarshal(body, &receipt) != nil {
			busy++
			continue
		}
		if ready, _ := receipt["ready"].(bool); !ready {
			busy++
		}
	}
	return busy, nil
}

type daemonSelfRestartRecord struct {
	PID        int    `json:"pid"`
	Deployment string `json:"deployment"`
}

// daemonStateFileLimit bounds what a root reconcile reads from the daemon
// account's state directory; a journal holds at most a prompt and a reply.
const daemonStateFileLimit = 8 << 20

// readDaemonStateFile reads a file the daemon account owns without following
// a symlink, blocking on a FIFO or reading without bound.
func readDaemonStateFile(path string) ([]byte, error) {
	f, err := posix.OpenFile(path, os.O_RDONLY|posix.O_NOFOLLOW|syscall.O_NONBLOCK, 0)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	info, err := f.Stat()
	if err != nil {
		return nil, err
	}
	if !info.Mode().IsRegular() || info.Size() > daemonStateFileLimit {
		return nil, fmt.Errorf("%s is not a daemon state file", path)
	}
	return io.ReadAll(io.LimitReader(f, daemonStateFileLimit))
}

func readDaemonSelfRestart(stateDir string) (daemonSelfRestartRecord, bool) {
	var record daemonSelfRestartRecord
	body, err := readDaemonStateFile(filepath.Join(stateDir, "self-restart"))
	if err != nil || json.Unmarshal(body, &record) != nil || record.PID <= 0 {
		return daemonSelfRestartRecord{}, false
	}
	return record, true
}

func readDaemonPendingPID(path string) int {
	body, err := os.ReadFile(path)
	if err != nil {
		return 0
	}
	pid, _ := strconv.Atoi(strings.TrimSpace(string(body)))
	return pid
}

func readDaemonMarker(path string) string {
	body, err := os.ReadFile(path)
	if err != nil {
		return ""
	}
	return strings.TrimSpace(string(body))
}

func sameFilePath(a, b string) bool {
	ai, err := os.Stat(a)
	if err != nil {
		return false
	}
	bi, err := os.Stat(b)
	return err == nil && os.SameFile(ai, bi)
}

// writePublicFile atomically writes a root-owned file every account may read:
// the daemon account and unprivileged reconciles read these markers.
// writePublicFileIfChanged keeps a unit file at 0644. The unit holds no secret
// (HOME and engine config paths only), and systemd warns on every
// daemon-reload about a world-inaccessible unit. An unchanged file whose mode
// drifted (older installs wrote 0600) is repaired in place.
func writePublicFileIfChanged(path string, body []byte) (bool, error) {
	existing, err := os.ReadFile(path)
	if err == nil && bytes.Equal(existing, body) {
		if err := os.Chmod(path, 0o644); err != nil {
			return false, err
		}
		return false, nil
	}
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		return false, err
	}
	if err := writePublicFile(path, body); err != nil {
		return false, err
	}
	return true, nil
}

func writePublicFile(path string, body []byte) error {
	tmp, err := os.CreateTemp(filepath.Dir(path), ".cxx-daemon-*")
	if err != nil {
		return err
	}
	defer os.Remove(tmp.Name())
	if err := tmp.Chmod(0o644); err != nil {
		_ = tmp.Close()
		return err
	}
	if _, err := tmp.Write(body); err != nil {
		_ = tmp.Close()
		return err
	}
	if err := tmp.Sync(); err != nil {
		_ = tmp.Close()
		return err
	}
	if err := tmp.Close(); err != nil {
		return err
	}
	return os.Rename(tmp.Name(), path)
}

// unprivilegedDaemonReconcile runs for a user who installed nothing. An
// installed service whose private binary is stale, or whose restart is still
// pending, is updated through the same non-interactive `sudo -n` the wrapper
// updater uses, running the verified wrapper itself. Installing the service,
// or changing its account, stays an explicit `sudo cxx daemon install`.
func unprivilegedDaemonReconcile(stdout io.Writer) error {
	if _, err := os.Stat(daemonUnitPath); err != nil {
		return errors.New("daemon enabled: run 'sudo cxx daemon install' to install the system service")
	}
	exe, err := daemonExecutable()
	if err != nil {
		return errors.New("daemon update unverified: run 'sudo cxx daemon install' to reconcile the system service")
	}
	pending := daemonBinaryPending(exe, daemonInstalledBinary())
	_, restartErr := os.Stat(daemonRestartPendingPath())
	if pending == nil && restartErr != nil {
		clearDaemonNotice()
		return nil
	}
	candidate, err := fileSHA256(exe)
	if err != nil {
		return pending
	}
	what := "daemon update pending"
	if pending == nil {
		what = "daemon restart pending"
	}
	notice := loadDaemonNotice()
	if notice.SHA256 == candidate {
		if notice.Deferred && time.Since(notice.At) < daemonDeferredRetry {
			return nil // staged; the daemon was busy a moment ago
		}
		if notice.Blocked {
			return nil // already shown for this version
		}
		if !notice.Deferred && time.Since(notice.At) < daemonEscalationRetry {
			return errors.New(notice.Message)
		}
	}
	reason, blocked := daemonEscalationBlocked(exe)
	if !blocked {
		ctx, cancel := context.WithTimeout(context.Background(), 3*time.Minute)
		out, err := daemonSudo(ctx, exe, "daemon", "reconcile", "--update-only", "--sha256", candidate)
		cancel()
		if err == nil {
			_, _ = stdout.Write(out)
			clearDaemonNotice()
			return nil
		}
		var status interface{ ExitCode() int }
		if errors.As(err, &status) && status.ExitCode() == daemonDeferredExit {
			_, _ = stdout.Write(out)
			saveDaemonNotice(daemonNotice{SHA256: candidate, Deferred: true, At: time.Now()})
			return nil
		}
		reason, blocked = sudoFailureReason(out, err)
	}
	message := fmt.Sprintf("%s: %s; run 'sudo cxx daemon install'", what, reason)
	saveDaemonNotice(daemonNotice{SHA256: candidate, Blocked: blocked, Message: message, At: time.Now()})
	return errors.New(message)
}

// daemonEscalationBlocked names why this wrapper is not run through sudo.
// Only a root-owned wrapper in a root-owned directory is: a wrapper the user
// can replace must not become the code of a root service without an operator.
func daemonEscalationBlocked(exe string) (string, bool) {
	if _, err := daemonLookPath("sudo"); err != nil {
		return "sudo is not installed", true
	}
	if err := daemonTrustedExecutable(exe); err != nil {
		return err.Error(), true
	}
	return "", false
}

func rootOwnedExecutable(path string) error {
	for _, p := range []string{path, filepath.Dir(path)} {
		info, err := os.Stat(p)
		if err != nil {
			return fmt.Errorf("%s is unreadable", p)
		}
		stat, ok := info.Sys().(*posix.Stat_t)
		if !ok || stat.Uid != 0 || info.Mode().Perm()&0o022 != 0 {
			return fmt.Errorf("%s is not a root-owned install", p)
		}
	}
	return nil
}

// sudoFailureReason separates sudo refusing (shown once per version) from the
// escalated update failing (retried, see daemonEscalationRetry).
func sudoFailureReason(out []byte, err error) (string, bool) {
	text := strings.TrimSpace(string(out))
	lower := strings.ToLower(text)
	switch {
	case strings.Contains(lower, "password is required"):
		return "sudo -n needs a password on this host", true
	case strings.Contains(lower, "not allowed to execute"), strings.Contains(lower, "not in the sudoers"), strings.Contains(lower, "may not run sudo"):
		return "sudo does not permit 'cxx daemon reconcile' for this user", true
	case strings.HasPrefix(lower, "sudo:"):
		// sudo refused before running anything, in words of its own.
		return "sudo refused: " + strings.TrimSpace(strings.SplitN(text, "\n", 2)[0]), true
	}
	if text == "" {
		return err.Error(), false
	}
	lines := strings.Split(text, "\n")
	last := strings.TrimPrefix(strings.TrimSpace(lines[len(lines)-1]), "cxx daemon: ")
	return "the update failed: " + last, false
}

type daemonNotice struct {
	SHA256   string    `json:"sha256"`
	Blocked  bool      `json:"blocked"`
	Deferred bool      `json:"deferred,omitempty"`
	Message  string    `json:"message"`
	At       time.Time `json:"at"`
}

func daemonNoticePath() (string, error) {
	home, err := os.UserHomeDir()
	if err != nil {
		return "", err
	}
	return filepath.Join(home, ".cxx", "daemon-update.json"), nil
}

func loadDaemonNotice() daemonNotice {
	var notice daemonNotice
	path, err := daemonNoticePath()
	if err != nil {
		return notice
	}
	body, err := os.ReadFile(path)
	if err == nil {
		_ = json.Unmarshal(body, &notice)
	}
	return notice
}

func saveDaemonNotice(notice daemonNotice) {
	path, err := daemonNoticePath()
	if err != nil {
		return
	}
	body, err := json.Marshal(notice)
	if err == nil {
		_ = writeProtectedFile(path, body)
	}
}

func clearDaemonNotice() {
	if path, err := daemonNoticePath(); err == nil {
		_ = os.Remove(path)
	}
}

// daemonSelfUpdate lets a running daemon notice a staged binary or unit and
// restart onto it when idle. It acts only for the systemd service started from
// the private copy, never for a manual `cxx daemon run`.
type daemonSelfUpdate struct {
	eligible  bool
	started   string // deployment marker when this process started
	self      string
	installed string
	marker    string
	guard     string
	stderr    io.Writer
	warned    string
}

func newDaemonSelfUpdate(stateDir string, stderr io.Writer) *daemonSelfUpdate {
	u := &daemonSelfUpdate{
		self:      filepath.Join(daemonProcRoot, "self", "exe"),
		installed: daemonInstalledBinary(),
		marker:    daemonDeploymentMarker(),
		guard:     filepath.Join(stateDir, "update-restart"),
		stderr:    stderr,
	}
	u.eligible = os.Getenv("INVOCATION_ID") != "" && sameFilePath(u.self, u.installed)
	if !u.eligible {
		return u
	}
	u.started = readDaemonMarker(u.marker)
	if guard, ok := u.readGuard(); ok && guard.Target == u.started {
		_ = os.Remove(u.guard) // the restart reached its target
	}
	body, _ := json.Marshal(daemonSelfRestartRecord{PID: os.Getpid(), Deployment: u.started})
	if err := writeProtectedFile(filepath.Join(stateDir, "self-restart"), body); err != nil {
		// Without the record a reconcile treats this daemon as an older one
		// and restarts it under the same idle gate.
		fmt.Fprintln(stderr, "daemon self-restart record:", err)
	}
	return u
}

// daemonRestartGuard records exits for one staged marker from one starting
// marker. A process that starts at the target removes it.
type daemonRestartGuard struct {
	Target   string `json:"target"`
	Started  string `json:"started"`
	Attempts int    `json:"attempts"`
}

func (u *daemonSelfUpdate) readGuard() (daemonRestartGuard, bool) {
	var guard daemonRestartGuard
	body, err := os.ReadFile(u.guard)
	if err != nil || json.Unmarshal(body, &guard) != nil {
		return daemonRestartGuard{}, false
	}
	return guard, true
}

// due returns the staged marker this daemon should restart onto. Should
// restarts for it keep coming back at the same starting marker, the daemon
// stops after daemonRestartAttempts instead of looping.
func (u *daemonSelfUpdate) due() (string, bool) {
	if u == nil || !u.eligible {
		return "", false
	}
	// The marker names binary and unit together and is written after
	// daemon-reload, so a restart for it starts both. Reacting to the binary
	// alone could restart before the unit is reloaded, and then again.
	marker := readDaemonMarker(u.marker)
	if marker == "" || marker == u.started {
		return "", false
	}
	if guard, ok := u.readGuard(); ok && guard.Target == marker && guard.Started == u.started && guard.Attempts >= daemonRestartAttempts {
		if u.warned != marker {
			u.warned = marker
			fmt.Fprintln(u.stderr, "host daemon: a restart did not reach the staged update; run 'sudo cxx daemon install'")
		}
		return "", false
	}
	return marker, true
}

// recordExit counts this exit in the guard before the daemon ends.
func (u *daemonSelfUpdate) recordExit(target string) error {
	guard, ok := u.readGuard()
	if !ok || guard.Target != target || guard.Started != u.started {
		guard = daemonRestartGuard{Target: target, Started: u.started}
	}
	guard.Attempts++
	body, err := json.Marshal(guard)
	if err != nil {
		return err
	}
	return writeProtectedFile(u.guard, body)
}

// drainForUpdate ends the daemon for a staged update only while no operation
// and no peer delivery is active. It cancels the daemon context under activeMu:
// a peer delivery registering afterwards inherits the cancelled context and
// never starts. Operations are accepted on the caller's goroutine, so none can
// be between journal and active map while this runs.
func drainForUpdate(u *daemonSelfUpdate, mu *sync.Mutex, active map[string]context.CancelFunc, cancel context.CancelFunc) bool {
	target, due := u.due()
	if !due {
		return false
	}
	mu.Lock()
	defer mu.Unlock()
	if len(active) != 0 {
		return false
	}
	if err := u.recordExit(target); err != nil {
		fmt.Fprintln(u.stderr, "daemon update restart:", err)
		return false
	}
	cancel()
	fmt.Fprintln(u.stderr, "host daemon: idle; restarting onto the staged update")
	return true
}
