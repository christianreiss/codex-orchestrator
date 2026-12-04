package kimi

import (
	"context"
	"errors"
	"fmt"
	"io"
	"strings"
	"sync"
	"time"

	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/accountpool"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/nativeargs"
)

// Account switching inside a running Kimi launch (multi-account phase 2).
//
// Every launch is its own scope: the pool is loaded from the launch's private
// KIMI_CODE_HOME, so a commit moves exactly this launch and never a sibling
// whose private credentials still hold the old account. The launch can
// `restart` when it runs the interactive TUI with the portal (the hooks give
// turn evidence and the native session id); its lease states that mode once
// the switch supervisor runs. Headless and utility launches, and launches
// without the portal, state nothing and keep the launch-time choice. The server's fleet setting
// account_live_switch_kimi (default on; an explicit '0' turns it off) gates everything else.

// errKimiSwitchRestart is the cancel cause of a kimi-code process stopped for
// an account switch; execute prints it as the reason.
var errKimiSwitchRestart = errors.New("switching the Kimi account; resuming this session")

// switchRestartWait bounds how long a stopped kimi-code waits for the switch
// to finish before it is started again on whatever credentials are in place.
var switchRestartWait = 2 * time.Minute

// switchStopWait bounds how long Stop waits for kimi-code to exit.
var switchStopWait = 30 * time.Second

// launchSwitchModes is what a launch can do on a switch; its lease states it
// only once the supervisor runs (accountpool.StartArmedSupervisor).
func launchSwitchModes(headless bool, args []string) []string {
	if headless {
		return nil
	}
	if command, _ := nativeargs.Command("kimi", args); command != "" {
		return nil
	}
	return []string{accountpool.SwitchModeRestart}
}

// nativeRestart runs kimi-code and, for an account switch, stops it and
// starts it again on the same native session. It is the adapter's
// kimi.NativeRestarter.
type nativeRestart struct {
	mu       sync.Mutex
	cancel   context.CancelCauseFunc
	exited   chan struct{}
	stopping bool
	// down: Stop ended kimi-code and it has not been started again.
	down   bool
	resume chan struct{}
	// nativeID is the native session to resume (session_<UUID>).
	nativeID func() string
}

func newNativeRestart(nativeID func() string) *nativeRestart {
	return &nativeRestart{resume: make(chan struct{}, 1), nativeID: nativeID}
}

// Stop ends the running kimi-code and waits for it to exit. It refuses when
// no native session is known: the restart could not resume it.
func (n *nativeRestart) Stop(ctx context.Context) error {
	if n.nativeID == nil || n.nativeID() == "" {
		return errors.New("the Kimi native session is not known yet; kimi-code not restarted")
	}
	n.mu.Lock()
	if n.cancel == nil {
		n.mu.Unlock()
		return errors.New("kimi-code is not running")
	}
	n.stopping = true
	cancel, exited := n.cancel, n.exited
	n.mu.Unlock()
	cancel(errKimiSwitchRestart)
	timer := time.NewTimer(switchStopWait)
	defer timer.Stop()
	select {
	case <-exited:
		n.mu.Lock()
		n.down = n.cancel == nil
		n.mu.Unlock()
		return nil
	case <-ctx.Done():
	case <-timer.C:
	}
	// The process is on its way out; start it again as soon as it is gone.
	n.Resume()
	return errors.New("kimi-code did not stop in time for the account switch")
}

// Stopped reports whether kimi-code is down for a switch.
func (n *nativeRestart) Stopped() bool {
	n.mu.Lock()
	defer n.mu.Unlock()
	return n.down
}

// Resume starts the stopped kimi-code again. It does nothing while kimi-code
// runs and no Stop is under way: a token left over would let the next Stop
// restart before the switch was written.
func (n *nativeRestart) Resume() {
	n.mu.Lock()
	held := n.down || n.stopping
	n.mu.Unlock()
	if !held {
		return
	}
	select {
	case n.resume <- struct{}{}:
	default:
	}
}

// errKimiNotHeld: kimi-code is not held down for a switch (it runs, or the
// restart is already preparing the private home), so nothing may be written.
var errKimiNotHeld = errors.New("kimi-code is not stopped for the account switch; nothing written")

// WhileStopped runs write while kimi-code is held down for a switch, and
// refuses when it is not. The restart leaves the hold under the same lock
// before it prepares the private home, so a write never overlaps the
// preparation or the start.
func (n *nativeRestart) WhileStopped(write func() error) error {
	n.mu.Lock()
	defer n.mu.Unlock()
	if !n.down {
		return errKimiNotHeld
	}
	return write()
}

// Running reports a started kimi-code that no Stop is ending.
func (n *nativeRestart) Running() bool {
	n.mu.Lock()
	defer n.mu.Unlock()
	return n.cancel != nil && !n.stopping
}

// hold ends (held false) or re-enters (held true) the switch hold.
func (n *nativeRestart) hold(held bool) {
	n.mu.Lock()
	n.down = held
	n.mu.Unlock()
}

// run starts kimi-code with args and starts it again after every restart
// Stop asked for, resuming the native session. prepare re-renders the
// private home for the new account (provider endpoint, hooks) before each
// restart. It returns the exit code of the last kimi-code process.
func (n *nativeRestart) run(ctx context.Context, args []string, start func(context.Context, []string) int, prepare func([]string) error, stderr io.Writer) (int, error) {
	for {
		child, cancel := context.WithCancelCause(ctx)
		exited := make(chan struct{})
		n.mu.Lock()
		n.cancel, n.exited, n.stopping, n.down = cancel, exited, false, false
		select {
		case <-n.resume:
		default:
		}
		n.mu.Unlock()
		code := start(child, args)
		n.mu.Lock()
		restart := n.stopping
		n.cancel = nil
		n.mu.Unlock()
		close(exited)
		cancel(nil)
		if !restart || ctx.Err() != nil {
			return code, nil
		}
		timer := time.NewTimer(switchRestartWait)
		select {
		case <-ctx.Done():
			timer.Stop()
			return code, nil
		case <-n.resume:
		case <-timer.C:
		}
		timer.Stop()
		id := n.nativeID()
		if id == "" {
			return 1, errors.New("Kimi account switch: the native session to resume is unknown")
		}
		args = resumeArgs(args, id)
		// kimi-code starts again only on a private home that is one
		// complete account (prepare verifies it). The hold ends first, so
		// no switch write overlaps the preparation. A failure re-enters the
		// hold (the supervisor may write or restore again) and keeps the
		// switch unfinished: its next attempt (Resume) or the retry timer
		// tries again, a bounded number of times.
		for attempt := 1; ; attempt++ {
			n.hold(false)
			err := prepare(args)
			if err == nil {
				break
			}
			n.hold(true)
			if attempt >= switchPrepareAttempts || ctx.Err() != nil {
				return 1, fmt.Errorf("Kimi account switch: private home not prepared for the restart: %w", err)
			}
			fmt.Fprintf(stderr, "ckx: Kimi private home not ready for the restart (%v); retrying\n", err)
			retry := time.NewTimer(switchPrepareRetry)
			select {
			case <-ctx.Done():
			case <-n.resume:
			case <-retry.C:
			}
			retry.Stop()
		}
		fmt.Fprintf(stderr, "ckx: resuming Kimi session %s after the account switch\n", id)
	}
}

// switchPrepareAttempts and switchPrepareRetry bound the retries of a
// private home that could not be prepared for a restart.
var (
	switchPrepareAttempts = 10
	switchPrepareRetry    = 15 * time.Second
)

// kimiResumeDropped are the options a resumed launch must not repeat: the
// session choice (replaced by -S <id>), an initial prompt, and Kimi 2.9.0's
// worktree creation, which native refuses beside -S. A session started with
// -w resumes inside its worktree: -S switches to the session's directory.
var kimiResumeDropped = map[string]bool{"--session": true, "--continue": true, "--prompt": true, "--worktree": true, "--worktree-base": true}

// resumeArgs is args for resuming native session id: every option kept
// except the session choice and the initial prompt, positional prompt words
// and anything after `--` dropped, then `-S <id>`.
func resumeArgs(args []string, id string) []string {
	out := make([]string, 0, len(args)+2)
	for i := 0; i < len(args); i++ {
		if args[i] == "--" {
			break
		}
		name, _, end := nativeargs.Option("kimi", args, i)
		token := args[i]
		switch {
		case isGroupedShort(token) && name != "":
			kept, valueKept := ungroupKept(token)
			if kept != "" {
				out = append(out, kept)
			}
			if valueKept && end > i {
				out = append(out, args[i+1:end+1]...)
			}
		case kimiResumeDropped[name]:
			// Dropped with its value.
		case !strings.HasPrefix(token, "-"):
			// A positional word: the initial prompt.
		default:
			out = append(out, args[i:end+1]...)
		}
		i = end
	}
	return append(out, "-S", id)
}

func isGroupedShort(token string) bool {
	return len(token) > 2 && strings.HasPrefix(token, "-") && !strings.HasPrefix(token, "--") && !strings.Contains(token, "=")
}

// ungroupKept rebuilds a grouped short-flag token (-yc) without the letters
// resumeArgs drops; "" when nothing is left. A letter that takes a value ends
// the group and keeps its attached value; valueKept says whether that letter
// was kept (its separate value then follows the token).
func ungroupKept(token string) (kept string, valueKept bool) {
	for offset := 1; offset < len(token); offset++ {
		letter := "-" + token[offset:offset+1]
		name, _, _ := nativeargs.Option("kimi", []string{letter}, 0)
		value := takesValue(letter)
		if !kimiResumeDropped[name] {
			kept += token[offset : offset+1]
			if value {
				kept += token[offset+1:]
				valueKept = true
			}
		}
		if value {
			break
		}
	}
	if kept == "" {
		return "", false
	}
	return "-" + kept, valueKept
}

// takesValue reports whether a single short flag reads a value.
func takesValue(letter string) bool {
	_, _, end := nativeargs.Option("kimi", []string{letter, "value"}, 0)
	return end == 1
}

// syncWatch is the launch's background auth sync (communicator watch or the
// readiness loop) as something the switch supervisor can pause across a
// commit and start again on the new binding.
type syncWatch struct {
	mu      sync.Mutex
	start   func() func()
	stop    func()
	paused  bool
	stopped bool
}

func (w *syncWatch) Start() {
	w.mu.Lock()
	defer w.mu.Unlock()
	if w.stop == nil && !w.stopped {
		w.stop = w.start()
	}
}

func (w *syncWatch) Pause() {
	w.mu.Lock()
	defer w.mu.Unlock()
	if w.stop != nil {
		w.stop()
		w.stop = nil
		w.paused = true
	}
}

func (w *syncWatch) Resume() {
	w.mu.Lock()
	defer w.mu.Unlock()
	if w.paused && !w.stopped {
		w.stop = w.start()
		w.paused = false
	}
}

// Stop ends the watch for good.
func (w *syncWatch) Stop() {
	w.mu.Lock()
	defer w.mu.Unlock()
	w.stopped = true
	if w.stop != nil {
		w.stop()
		w.stop = nil
	}
}

// restartRuntime is the slice of the private runtime a restart prepares.
type restartRuntime interface {
	RestoreProjection() error
	CoherentForStart() error
}

// prepareKimiRestart readies the private home for a kimi-code restart: the
// credential files are one complete projection (a write that failed half way
// is rolled back to the previous account), config.toml is rendered for its
// endpoint, and both are verified together before anything starts.
func prepareKimiRestart(rt restartRuntime, configure func() error) error {
	if err := rt.RestoreProjection(); err != nil {
		return err
	}
	if err := configure(); err != nil {
		return err
	}
	return rt.CoherentForStart()
}
