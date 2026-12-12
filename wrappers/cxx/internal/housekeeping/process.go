package housekeeping

import (
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"syscall"

	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/posix"
)

// processGOOS selects the /proc scan (Linux) or the ps listing (BSD, macOS).
// Tests force the ps branch on Linux, whose procps accepts the same arguments.
var processGOOS = runtime.GOOS

// psArgs lists uid, pid and full command of every process. Each keyword gets
// its own -o: BSD ps (FreeBSD, pfSense, macOS) treats everything after the
// first '=' as that column's header, so "-o uid=,pid=,command=" prints the uid
// column alone. -ww keeps long commands untruncated. procps accepts both.
var psArgs = []string{"-ax", "-ww", "-o", "uid=", "-o", "pid=", "-o", "command="}

var psOutput = func() ([]byte, error) { return exec.Command("ps", psArgs...).Output() }

func nativeBusy(engine string) (bool, error) {
	if processGOOS != "linux" {
		raw, err := psOutput()
		if err != nil {
			return false, err
		}
		return psNativeBusy(engine, raw, os.Getuid(), os.Getpid())
	}
	procs, err := nativeProcesses(engine)
	return len(procs) > 0, err
}

type nativeProcess struct {
	pid  int
	argv []string
}

// nativeProcesses lists this user's native processes of engine from /proc.
func nativeProcesses(engine string) ([]nativeProcess, error) {
	entries, err := os.ReadDir("/proc")
	if err != nil {
		return nil, err
	}
	var found []nativeProcess
	for _, e := range entries {
		pid, err := strconv.Atoi(e.Name())
		if err != nil || pid == os.Getpid() {
			continue
		}
		p := filepath.Join("/proc", e.Name())
		st, err := os.Stat(p)
		if os.IsNotExist(err) {
			continue
		}
		if err != nil {
			return nil, err
		}
		info, ok := st.Sys().(*posix.Stat_t)
		if !ok {
			return nil, fmt.Errorf("cannot determine native process owner")
		}
		if info.Uid != uint32(os.Getuid()) {
			continue
		}
		raw, err := os.ReadFile(filepath.Join(p, "cmdline"))
		if os.IsNotExist(err) || errors.Is(err, syscall.ESRCH) {
			continue
		}
		if err != nil {
			return nil, err
		}
		argv := strings.Split(strings.TrimRight(string(raw), "\x00"), "\x00")
		if nativeArgv(engine, argv) {
			found = append(found, nativeProcess{pid: pid, argv: argv})
		}
	}
	return found, nil
}

// psNativeBusy reads psArgs output. A line that does not start with a numeric
// uid and pid means ps ignored the requested format; that is an error, never a
// silent "idle", so housekeeping removes nothing it cannot account for.
func psNativeBusy(engine string, raw []byte, uid, self int) (bool, error) {
	for _, line := range strings.Split(string(raw), "\n") {
		fields := strings.Fields(line)
		if len(fields) == 0 {
			continue
		}
		owner, pid, ok := -1, -1, len(fields) >= 2
		if ok {
			var uidErr, pidErr error
			owner, uidErr = strconv.Atoi(fields[0])
			pid, pidErr = strconv.Atoi(fields[1])
			ok = uidErr == nil && pidErr == nil
		}
		if !ok {
			return false, fmt.Errorf("unrecognised ps output %q; cannot tell whether a native session is running", strings.TrimSpace(line))
		}
		if len(fields) > 2 && owner == uid && pid != self && nativeCommand(engine, strings.Join(fields[2:], " ")) {
			return true, nil
		}
	}
	return false, nil
}

func nativeCommand(engine, cmd string) bool {
	// ps lacks argv boundaries. Preserve a native executable path containing
	// spaces when possible; otherwise conservatively inspect its words.
	f := strings.Fields(cmd)
	if len(f) == 2 && versionProbe(f[1:]) {
		return false
	}
	for n := 1; n <= len(f); n++ {
		if nativeExecutable(engine, strings.Join(f[:n], " ")) {
			return true
		}
	}
	return nativeArgv(engine, f)
}

func nativeExecutable(engine, path string) bool {
	bin := filepath.Base(path)
	return bin == engine || strings.HasPrefix(bin, engine+"-") ||
		engine == "claude" && (strings.Contains(path, "/claude-code/") || strings.Contains(path, "/engines/claude/"))
}

// versionProbe reports a bare version query. The wrappers run one for the boot
// card right after a launch requested background maintenance; it prints and
// exits without opening a session, so it must not defer housekeeping.
func versionProbe(args []string) bool {
	return len(args) == 1 && (args[0] == "--version" || args[0] == "-V" || args[0] == "-v")
}

func nativeArgv(engine string, argv []string) bool {
	if len(argv) == 0 || argv[0] == "" {
		return false
	}
	if nativeExecutable(engine, argv[0]) {
		return !versionProbe(argv[1:])
	}
	bin := filepath.Base(argv[0])
	if bin == "env" {
		for i := 1; i < len(argv); i++ {
			arg := argv[i]
			if arg == "-u" || arg == "--unset" || arg == "-C" || arg == "--chdir" {
				i++
				continue
			}
			if strings.HasPrefix(arg, "-") || strings.Contains(arg, "=") {
				continue
			}
			return nativeArgv(engine, argv[i:])
		}
	}
	if bin == "sh" || bin == "bash" || bin == "dash" || bin == "zsh" || bin == "node" || strings.HasPrefix(bin, "node-") {
		for i, arg := range argv[1:] {
			// -c/-e code and ordinary prompt arguments are not script paths.
			if arg == "-c" || arg == "-e" || arg == "--eval" || arg == "-p" || arg == "--print" {
				return false
			}
			if !strings.HasPrefix(arg, "-") {
				return nativeExecutable(engine, arg) && !versionProbe(argv[i+2:])
			}
		}
	}
	return false
}
