package communicator

import (
	"fmt"
	"os"
	"strings"
	"time"

	engines "github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/engine"
)

// staleOwnerLongAfter is how long an owner may trail the installed cxx before
// status and doctor call it out. A quiet on-demand owner retires within a
// minute of its replacement, so an hour means it is held, not merely slow.
const staleOwnerLongAfter = time.Hour

var statusNow = time.Now

// installedBinaryModTime is when the cxx running status was written to its
// path. The updater installs fresh bytes by rename, so this is the newest
// install: a lower bound for how long an owner replaced at that path has run
// old code.
var installedBinaryModTime = func() (time.Time, bool) {
	path, err := os.Executable()
	if err != nil {
		return time.Time{}, false
	}
	info, err := os.Stat(path)
	if err != nil {
		return time.Time{}, false
	}
	return info.ModTime(), true
}

// staleOwner evaluates one owner's status against the cxx running status
// (version). It returns nil unless the owner is an older release. For an owner
// whose executable was replaced it also says since when: the owner's own
// observation when it reports one, otherwise the installed binary's
// modification time as a lower bound (owners before executable_replaced_at
// report only the flag, and such an owner is by definition the one that cannot
// be asked to report more). Past staleOwnerLongAfter the entry is marked
// long_stale and a warning sentence is returned for stderr. The owner keeps
// working, so none of this fails doctor.
func staleOwner(status map[string]any, version string, now time.Time) (map[string]any, string) {
	running, _ := status["version"].(string)
	if !OlderThan(running, version) {
		return nil, ""
	}
	mode, _ := status["mode"].(string)
	pid, _ := status["pid"].(float64)
	stale := map[string]any{"current_version": version, "remedy": Owner{Version: running, PID: int(pid), Mode: mode}.Remedy()}
	if status["executable_replaced"] != true {
		return stale, ""
	}
	var since time.Time
	source := ""
	if text, _ := status["executable_replaced_at"].(string); text != "" {
		if at, err := time.Parse(time.RFC3339, text); err == nil {
			since, source = at, "owner"
		}
	}
	if source == "" {
		if at, ok := installedBinaryModTime(); ok {
			since, source = at, "installed_binary_mtime"
		}
	}
	var engines []string
	if blocked, ok := status["retire_blocked_by"].(map[string]any); ok {
		if list, ok := blocked["native_sessions"].([]any); ok {
			for _, item := range list {
				if engine, ok := item.(string); ok && knownEngine(engine) {
					engines = append(engines, engine)
				}
			}
		}
	}
	if len(engines) > 0 {
		stale["retire_blocked_by"] = map[string]any{"native_sessions": engines}
	}
	// An owner that reports handover_due_by hands over by itself, also while
	// native sessions run; the generic "let the sessions end" remedy is for
	// owners that predate that, or report handover_suppressed.
	dueBy := ""
	if text, _ := status["handover_due_by"].(string); text != "" {
		if at, err := time.Parse(time.RFC3339, text); err == nil {
			dueBy = at.UTC().Format(time.RFC3339)
			stale["handover_due_by"] = dueBy
			stale["remedy"] = fmt.Sprintf("nothing to do: owner PID %d hands over to the installed cxx by itself at a quiet moment of its own work, also while native sessions run, at the latest by %s; its clients redial the installed binary", int(pid), dueBy)
		}
	}
	if source == "" || since.After(now) {
		return stale, ""
	}
	age := now.Sub(since).Truncate(time.Second)
	stale["since"] = since.UTC().Format(time.RFC3339)
	stale["since_source"] = source
	stale["stale_seconds"] = int64(age / time.Second)
	stale["stale_for"] = roughDuration(age)
	if age < staleOwnerLongAfter {
		return stale, ""
	}
	stale["long_stale"] = true
	bound := ""
	if source == "installed_binary_mtime" {
		bound = "at least "
	}
	holders := "a managed cdx, clx, cgx or ckx session of this user runs"
	if len(engines) > 0 {
		holders = "native sessions of this user (" + strings.Join(engines, ", ") + ") run"
	}
	why := fmt.Sprintf("The owner does not retire while %s: end them and it retires by itself within about a minute.", holders)
	if dueBy != "" {
		why = fmt.Sprintf("It was due to hand over by itself by %s and has not; its serve.log says why.", dueBy)
	}
	warning := fmt.Sprintf("owner PID %d still runs cxx %s, %s%s after its executable was replaced; cxx %s is installed, and its owner-side changes are not active on this host. %s Stopping it earlier is safe only after verifying no native sessions or in-flight work across the whole owner.",
		int(pid), running, bound, roughDuration(age), version, why)
	stale["warning"] = warning
	return stale, warning
}

func knownEngine(engine string) bool {
	_, ok := engines.Lookup(engine)
	return ok
}

// roughDuration renders an age in its two largest units.
func roughDuration(d time.Duration) string {
	days, hours, minutes := int(d/(24*time.Hour)), int(d/time.Hour)%24, int(d/time.Minute)%60
	switch {
	case days > 0:
		return fmt.Sprintf("%dd %dh", days, hours)
	case hours > 0:
		return fmt.Sprintf("%dh %dm", hours, minutes)
	case minutes > 0:
		return fmt.Sprintf("%dm", minutes)
	}
	return fmt.Sprintf("%ds", int(d/time.Second))
}
