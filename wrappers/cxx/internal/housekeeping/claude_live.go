package housekeeping

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"time"
)

// liveSessions is what running native processes have open.
type liveSessions struct {
	ids map[string]bool
	// unknown describes processes whose session cannot be told. Any session
	// could be theirs, so nothing is removed while there is one.
	unknown []string
}

// busyLive is the answer where processes cannot be matched to sessions: every
// running native process is an unknown one.
func (o Options) busyLive(string) (liveSessions, error) {
	busy, err := o.Busy(o.Engine)
	if err != nil || !busy {
		return liveSessions{}, err
	}
	detail := o.busyDetail()
	if detail == "" {
		detail = "native process"
	}
	return liveSessions{unknown: []string{detail}}, nil
}

// identifiedLive asks again while a process that just started has not said yet
// which session it has open. Headless runs take several seconds to do so.
func (o Options) identifiedLive(ctx context.Context) (liveSessions, error) {
	deadline := time.Now().Add(o.Identify)
	for {
		live, err := o.Live(o.Root)
		if err != nil || len(live.unknown) == 0 || !time.Now().Before(deadline) {
			return live, err
		}
		if err = pause(ctx, min(500*time.Millisecond, time.Until(deadline))); err != nil {
			return live, err
		}
	}
}

func pause(ctx context.Context, d time.Duration) error {
	timer := time.NewTimer(d)
	defer timer.Stop()
	select {
	case <-ctx.Done():
		return ctx.Err()
	case <-timer.C:
		return nil
	}
}

// listNative is replaced by tests, which must not see the host's own sessions.
var listNative = nativeProcesses

var registryRE = regexp.MustCompile(`^([0-9]+)\.json$`)

// claudeLive matches running Claude processes to sessions through Claude's own
// registry, sessions/<pid>.json. Claude rewrites the entry when a process moves
// to another session (/resume, /clear), which its arguments never show; the
// start time tells the entry of a process from that of an earlier one with the
// same pid. Every registered session counts as open, also those of processes
// this one cannot see (a container sharing the home).
func claudeLive(root string) (liveSessions, error) {
	live := liveSessions{ids: map[string]bool{}}
	// Processes first: one that registers in between is then still matched.
	procs, err := listNative("claude")
	if err != nil {
		return live, err
	}
	dir := filepath.Join(root, "sessions")
	entries, err := os.ReadDir(dir)
	if err != nil && !os.IsNotExist(err) {
		return live, err
	}
	started := map[int]string{}
	for _, e := range entries {
		m := registryRE.FindStringSubmatch(e.Name())
		if m == nil {
			continue
		}
		raw, err := os.ReadFile(filepath.Join(dir, e.Name()))
		if os.IsNotExist(err) {
			continue
		}
		if err != nil {
			return live, err
		}
		var entry struct {
			PID       int             `json:"pid"`
			SessionID string          `json:"sessionId"`
			ProcStart json.RawMessage `json:"procStart"`
		}
		// An unreadable entry leaves its process unidentified.
		if json.Unmarshal(raw, &entry) != nil || !uuidRE.MatchString(entry.SessionID) {
			continue
		}
		live.ids[strings.ToLower(entry.SessionID)] = true
		if pid, err := strconv.Atoi(m[1]); err == nil && pid == entry.PID {
			started[pid] = strings.Trim(string(entry.ProcStart), `"`)
		}
	}
	for _, p := range procs {
		named := argvSessions(p.argv)
		for _, id := range named {
			live.ids[id] = true
		}
		ticks := processStartTicks(filepath.Join("/proc", strconv.Itoa(p.pid)))
		if ticks == "" {
			continue // exited meanwhile
		}
		if started[p.pid] == ticks || len(named) > 0 || sessionless(p.argv) {
			continue
		}
		live.unknown = append(live.unknown, fmt.Sprintf("pid %d %s", p.pid, describeArgv(p.argv)))
	}
	return live, nil
}

// argvSessions are the sessions a launch names itself.
func argvSessions(argv []string) []string {
	var ids []string
	for i, arg := range argv {
		flag, value, joined := strings.Cut(arg, "=")
		if flag != "--resume" && flag != "-r" && flag != "--session-id" {
			continue
		}
		if !joined && i+1 < len(argv) {
			value = argv[i+1]
		}
		if uuidRE.MatchString(value) {
			ids = append(ids, strings.ToLower(value))
		}
	}
	return ids
}

// sessionless reports Claude subcommands that never open a session.
func sessionless(argv []string) bool {
	at := 1
	if len(argv) > 0 && !nativeExecutable("claude", argv[0]) {
		at = 2 // node cli.js mcp
	}
	if len(argv) <= at {
		return false
	}
	switch argv[at] {
	case "mcp", "auth", "doctor", "update", "upgrade", "install", "plugin", "plugins", "setup-token":
		return true
	}
	return false
}

func processStartTicks(procDir string) string {
	raw, err := os.ReadFile(filepath.Join(procDir, "stat"))
	if err != nil {
		return ""
	}
	i := strings.LastIndexByte(string(raw), ')')
	if i < 0 {
		return ""
	}
	fields := strings.Fields(string(raw[i+1:]))
	if len(fields) < 20 {
		return ""
	}
	return fields[19]
}

// claudeJobs are the sessions of Claude's background jobs. A job keeps its
// folder as long as it can be continued, so each of them is queued work.
func claudeJobs(root string) (map[string]bool, error) {
	ids := map[string]bool{}
	paths, err := filepath.Glob(filepath.Join(root, "jobs", "*", "state.json"))
	if err != nil {
		return nil, err
	}
	for _, path := range paths {
		raw, err := os.ReadFile(path)
		if os.IsNotExist(err) {
			continue
		}
		if err != nil {
			return nil, err
		}
		var job struct {
			SessionID string `json:"sessionId"`
			Resume    string `json:"resumeSessionId"`
		}
		if json.Unmarshal(raw, &job) != nil {
			return nil, errors.New("unsupported Claude job state")
		}
		ids[strings.ToLower(job.SessionID)] = true
		ids[strings.ToLower(job.Resume)] = true
	}
	delete(ids, "")
	return ids, nil
}
