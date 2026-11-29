package communicator

import (
	"fmt"
	"os"
	"runtime"
	"strings"
	"time"

	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/agentquiet"
)

// executableImage identifies the binary an owner runs and the path it was
// started from. `cxx update` (cron, explicit or the updater) installs by
// atomic rename, so after an update the path names a different file while the
// process keeps running the deleted old image. Streaming leases from a
// persistent host daemon or agent worker would otherwise keep that owner alive
// indefinitely: the idle exit never fires while a lease is open.
type executableImage struct {
	path    string
	running os.FileInfo
}

// currentExecutable captures the running image. On Linux /proc/self/exe
// resolves to the inode actually executing, even when it was already replaced
// before this point; elsewhere the path is stat'ed right after exec.
var currentExecutable = func() *executableImage {
	path, err := os.Executable()
	if err != nil || path == "" {
		return nil
	}
	var running os.FileInfo
	if runtime.GOOS == "linux" {
		running, err = os.Stat("/proc/self/exe")
	} else {
		running, err = os.Stat(path)
	}
	if err != nil {
		return nil
	}
	return &executableImage{path: path, running: running}
}

// replaced reports whether the start path now names a different file. A
// missing path (an install mid-removal) is not a replacement: nothing could
// start a successor from it.
func (i *executableImage) replaced() bool {
	if i == nil || i.running == nil {
		return false
	}
	info, err := os.Stat(i.path)
	if err != nil {
		return false
	}
	return !os.SameFile(i.running, info)
}

// nativeAgentsBusy is the updater's quiet gate: the engines with a running
// native session (or an unprovable quiet state) for this OS user. Its probe
// briefly takes each engine's exclusive housekeeping lock, so it runs only
// once a replacement is seen and at most every replacedQuietProbe.
var nativeAgentsBusy = func() []string { return agentquiet.Busy() }

var (
	replacedQuietProbe = 30 * time.Second
	// replacedLiveSettle is how long a replaced owner waits after it first saw
	// the replacement before it hands over while native sessions run. It gives
	// a running `cxx update` time to finish its remaining steps, and the fully
	// quiet retirement the first chance.
	replacedLiveSettle = 30 * time.Second
	// replacedHandoverBound is how long a replaced owner waits for a quiet
	// moment of its own work. Past it the owner hands over anyway with the
	// bounded terminate drain, so a steady stream of long calls (waits,
	// transfers) cannot keep old code serving for hours.
	replacedHandoverBound = 10 * time.Minute
)

// retireIfReplaced drains and ends an on-demand owner whose executable was
// replaced. Lease holders (native launches, the agent worker, the host
// daemon) redial and start the installed binary, as they do after any owner
// exit; a request refused while draining is a definitive "not sent" that
// callers retry. Residents are replaced by the root handoff instead. It
// returns true when the owner was told to stop.
//
// The owner first waits for a quiet moment of its own work: no request,
// shared call, sync worker, scope pass or accepted remote execution in
// flight. Native sessions of the user no longer hold it: an owner that serves
// account-switch-critical work (auth sync, provider leases and their state
// streams, switch routes) from old code for hours is the worse failure
// (biest.eulie.de, 2026-11-29: 0.9.215 owner logic under 0.9.220 installed).
// Their clients survive an owner exit the way they survive a crash, a console
// terminate or the below-minimum RetireNow: lease and state streams redial
// every one to five seconds and start the installed owner, connection-owned
// provider leases outlive a missing attachment for five minutes on the
// server, and receivers reconnect with a fresh epoch. Such a live handover
// happens at most once per installed binary and owner namespace (see
// handoverRecord); a successor that still runs a replaced image for the same
// install falls back to the fully quiet gate, so a handover that did not
// take effect cannot repeat. Without a record it cannot write, the owner
// keeps that gate too.
func (s *server) retireIfReplaced(cancel func()) bool {
	if s.image == nil || s.resident.Load() || s.draining.Load() || s.terminating.Load() {
		return false
	}
	if !s.exeReplaced.Load() {
		if !s.image.replaced() {
			return false
		}
		s.mu.Lock()
		s.replacedAt = time.Now()
		s.mu.Unlock()
		s.exeReplaced.Store(true)
		// Decide once up front, so status says from the start whether this
		// owner hands over by itself or keeps the fully quiet gate.
		s.liveHandoverAllowed()
	}
	busy := func() bool {
		s.mu.Lock()
		calls := len(s.calls)
		s.mu.Unlock()
		return calls > 0 || ownerUpdaterEnv{s: s}.Busy() > 0
	}
	now := time.Now()
	s.mu.Lock()
	replacedFor := now.Sub(s.replacedAt)
	s.mu.Unlock()
	if busy() {
		if replacedFor < replacedHandoverBound || !s.liveHandoverAllowed() {
			return false
		}
		return s.handOver(cancel, busy, "bound")
	}
	s.mu.Lock()
	due := now.Sub(s.replacedProbedAt) >= replacedQuietProbe
	if due {
		s.replacedProbedAt = now
	}
	s.mu.Unlock()
	if !due {
		return false
	}
	engines := nativeAgentsBusy()
	s.mu.Lock()
	s.retireBlockedBy = engines
	s.mu.Unlock()
	if len(engines) == 0 {
		return s.handOver(cancel, busy, "")
	}
	if replacedFor < replacedLiveSettle || !s.liveHandoverAllowed() {
		return false
	}
	return s.handOver(cancel, busy, "live")
}

// handOver closes admission, grants work that slipped in the bounded
// terminate drain and stops the owner. mode is "" for a fully quiet owner,
// "live" while native sessions run and "bound" past replacedHandoverBound;
// the latter two first record the handover and do not stop when that fails.
func (s *server) handOver(cancel func(), busy func() bool, mode string) bool {
	if mode != "" {
		if err := s.recordHandover(mode); err != nil {
			s.mu.Lock()
			s.handoverSuppressed = "record_unwritable"
			s.mu.Unlock()
			fmt.Fprintf(os.Stderr, "communicator: executable %s was replaced; not handing over while native sessions run: %v\n", s.image.path, err)
			return false
		}
	}
	// Single-shot with a remote terminate. Admission closes first; work that
	// slipped in before gets the same bounded drain a terminate grants.
	if !s.terminating.CompareAndSwap(false, true) {
		return false
	}
	s.draining.Store(true)
	for deadline := time.Now().Add(terminateDrain); busy() && time.Now().Before(deadline); {
		time.Sleep(50 * time.Millisecond)
	}
	switch mode {
	case "live":
		s.mu.Lock()
		engines := strings.Join(s.retireBlockedBy, ", ")
		s.mu.Unlock()
		fmt.Fprintf(os.Stderr, "communicator: executable %s was replaced; handing over to the installed binary while native sessions run (%s), at a quiet moment of this owner's own work\n", s.image.path, engines)
	case "bound":
		fmt.Fprintf(os.Stderr, "communicator: executable %s was replaced; handing over to the installed binary after waiting %s for a quiet moment, work still in flight got %s\n", s.image.path, replacedHandoverBound, terminateDrain)
	default:
		fmt.Fprintf(os.Stderr, "communicator: executable %s was replaced; retiring so the installed binary takes over\n", s.image.path)
	}
	cancel()
	return true
}

// replacedStatusLocked adds what a replaced owner knows about its own
// staleness to status. s.mu must be held.
func (s *server) replacedStatusLocked(status map[string]any) {
	if !s.exeReplaced.Load() {
		return
	}
	status["executable_replaced"] = true
	if !s.replacedAt.IsZero() {
		status["executable_replaced_at"] = s.replacedAt.UTC().Format(time.RFC3339)
	}
	if len(s.retireBlockedBy) > 0 {
		status["retire_blocked_by"] = map[string]any{"native_sessions": s.retireBlockedBy, "checked_at": s.replacedProbedAt.UTC().Format(time.RFC3339)}
	}
	if s.handoverSuppressed != "" {
		status["handover_suppressed"] = s.handoverSuppressed
	} else if !s.replacedAt.IsZero() {
		status["handover_due_by"] = s.replacedAt.Add(replacedHandoverBound).UTC().Format(time.RFC3339)
	}
}
