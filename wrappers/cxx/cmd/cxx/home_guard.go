package main

import (
	"io"

	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/clihelp"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/homeowner"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/terminalui"
)

// checkForeignHome is a seam: tests cannot run as root.
var checkForeignHome = homeowner.CheckHome

// refuseForeignHome stops a run as root whose HOME belongs to another user
// before it writes configuration, synced content, housekeeping or maintenance
// state there. It covers the persona runs (cdx/clx/cgx/ckx, `cxx <engine>`,
// `cxx native <engine>`, which also carry the cron engine ticks) and the
// host-wide `cxx sync` and `cxx update`. Daemon, agent service, communicator,
// reboot, native-entry and `cron install|remove` are deliberately not routed
// here: they run as root on purpose and handle other accounts' homes
// themselves. Help and version output write nothing and stay available.
func refuseForeignHome(prefix string, args []string, stderr io.Writer) bool {
	if writesNothing(args) {
		return false
	}
	err := checkForeignHome()
	if err == nil {
		return false
	}
	terminalui.Failure(stderr, prefix, "home", err)
	return true
}

func writesNothing(args []string) bool {
	if clihelp.Requested(args) {
		return true
	}
	if len(args) == 1 {
		switch args[0] {
		case "help", "--version", "--wrapper-version", "-W":
			return true
		}
	}
	return false
}
