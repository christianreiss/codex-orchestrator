package grok

import (
	"sync"

	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/accountpool"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/communicator"
)

// authStatusObserver applies what the communicator reports during a session.
func authStatusObserver(pool *accountpool.Context, fatal func()) func(communicator.AuthStatus) {
	var signal accountpool.SwitchSignal
	return func(status communicator.AuthStatus) {
		if status.Fatal {
			fatal()
		}
		signal.Observe(pool, status.SwitchSignal)
	}
}

// authWatch is the launch's auth readiness (communicator WatchAuth, or the
// direct readiness loop) as something a live account switch can stop and
// restart: both are bound to the account they started with, and a readiness
// call that names the old account after a commit is a fatal 409.
type authWatch struct {
	mu      sync.Mutex
	start   func() func()
	stop    func()
	paused  bool
	stopped bool
}

func (w *authWatch) Start() {
	w.mu.Lock()
	defer w.mu.Unlock()
	if w.stop == nil && !w.stopped && w.start != nil {
		w.stop = w.start()
	}
}

// Pause stops a running watch until Resume.
func (w *authWatch) Pause() {
	w.mu.Lock()
	defer w.mu.Unlock()
	if w.stop != nil {
		w.stop()
		w.stop = nil
		w.paused = true
	}
}

// Resume restarts a paused watch, bound to the current pool binding.
func (w *authWatch) Resume() {
	w.mu.Lock()
	defer w.mu.Unlock()
	if w.paused && !w.stopped && w.start != nil {
		w.stop = w.start()
		w.paused = false
	}
}

// Stop ends the watch for good.
func (w *authWatch) Stop() {
	w.mu.Lock()
	defer w.mu.Unlock()
	w.stopped = true
	if w.stop != nil {
		w.stop()
		w.stop = nil
	}
}
