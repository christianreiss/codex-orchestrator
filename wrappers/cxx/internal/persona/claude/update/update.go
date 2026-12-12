package update

import (
	"errors"
	"os"
	"strconv"
	"syscall"

	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/layout"
)

func ReExecAfterUpdate(exe string, argv []string) error {
	return ReExecAfterUpdateAs(exe, layout.EngineClaude, argv)
}

// ReExecAfterUpdateAs re-execs the freshly installed binary under an explicit
// persona. An empty engine selects the host form (`cxx <argv...>`), which the
// `cxx update` second pass needs so it syncs every installed engine.
func ReExecAfterUpdateAs(exe, engine string, argv []string) error {
	if exe == "" {
		return errors.New("ReExecAfterUpdate: empty exe path")
	}
	full := layout.ReexecArgv(exe, engine, argv)
	depth, _ := strconv.Atoi(os.Getenv("CLAUDE_WRAPPER_RESTART_DEPTH"))
	env := setEnvKV(os.Environ(), "CLAUDE_WRAPPER_RESTARTED", "1")
	env = setEnvKV(env, "CLAUDE_WRAPPER_RESTART_DEPTH", strconv.Itoa(depth+1))
	return syscall.Exec(exe, full, env)
}

func setEnvKV(env []string, key, val string) []string {
	prefix := key + "="
	for i, item := range env {
		if len(item) >= len(prefix) && item[:len(prefix)] == prefix || item == key {
			env[i] = prefix + val
			return env
		}
	}
	return append(env, prefix+val)
}

var SnapshottedArgv []string
