package accountpool

import (
	"context"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"sync"
	"time"
)

// AdoptionWatch sends one native adoption report (ReportAdopted) per
// binding, once the engine's signal for it is seen (cxx 0.9.222). It never
// holds a switch: the switch completes on its own terms and the report
// follows whenever the native client demonstrably took the new account.
//
// One watch is armed at a time. Arming again (a newer switch or repair)
// replaces the earlier watch, and a report is sent only while the pool is
// still bound to the account and binding generation it was armed for. A
// server without the route (ErrAdoptedUnsupported), a 4xx answer or a launch
// without a lease end the watch; other failures are retried a few times.
type AdoptionWatch struct {
	Pool   *Context
	Client Client
	Logger *slog.Logger
	// Every is the signal poll (zero: DefaultAdoptionPoll); MaxWait bounds
	// how long a watch looks for its signal (zero: DefaultAdoptionMaxWait).
	Every   time.Duration
	MaxWait time.Duration
	// RetryEvery spaces the report retries (zero: DefaultAdoptionRetry).
	RetryEvery time.Duration

	mu       sync.Mutex
	cancel   context.CancelFunc
	armed    uint64
	reported adoptionKey
	// pending is the binding the running watch is for; immediate: it was
	// armed by Report (the signal was already seen).
	pending   adoptionKey
	immediate bool
	wg        sync.WaitGroup
}

type adoptionKey struct{ account, generation int64 }

const (
	DefaultAdoptionPoll    = time.Second
	DefaultAdoptionMaxWait = 12 * time.Hour
	DefaultAdoptionRetry   = 15 * time.Second
	// adoptionReportTries bounds the retries of a report that failed for
	// another reason than a missing route or a refusal.
	adoptionReportTries = 4
)

// BindingSnapshot returns the scope's bound account and binding generation
// under one lock (0 generation: the server named none).
func (c *Context) BindingSnapshot() (accountID, generation int64) {
	if c == nil {
		return 0, 0
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.AccountID, c.BindingGeneration
}

func (w *AdoptionWatch) logger() *slog.Logger {
	if w.Logger != nil {
		return w.Logger
	}
	return slog.New(slog.NewTextHandler(io.Discard, nil))
}

// key resolves the binding a watch is for: generation <= 0 takes the pool's
// current one when the pool is bound to accountID (a repair answer carries
// none).
func (w *AdoptionWatch) key(accountID, generation int64) adoptionKey {
	if generation <= 0 {
		if bound, current := w.Pool.BindingSnapshot(); bound == accountID {
			generation = current
		}
	}
	return adoptionKey{accountID, generation}
}

// Arm starts looking for the signal of accountID's adoption: seen runs every
// poll on the watch goroutine until it reports true, the watch is replaced
// or stopped, or MaxWait passes. A binding already reported is not armed
// again, and a watch already running for the same binding is kept (a report
// the engine already observed is never put back to waiting).
func (w *AdoptionWatch) Arm(ctx context.Context, accountID, generation int64, evidence string, seen func() bool) {
	w.arm(ctx, accountID, generation, evidence, seen, false)
}

func (w *AdoptionWatch) arm(ctx context.Context, accountID, generation int64, evidence string, seen func() bool, immediate bool) {
	if w == nil || w.Pool == nil || w.Client == nil || accountID <= 0 || seen == nil {
		return
	}
	if _, session := w.Pool.Binding(); session == "" {
		// A launch without a lease has no session to report for.
		return
	}
	key := w.key(accountID, generation)
	w.mu.Lock()
	if w.reported == key || (w.cancel != nil && w.pending == key && (w.immediate || !immediate)) {
		w.mu.Unlock()
		return
	}
	if w.cancel != nil {
		w.cancel()
		w.cancel = nil
	}
	wctx, cancel := context.WithTimeout(ctx, orDefault(w.MaxWait, DefaultAdoptionMaxWait))
	w.armed++
	id := w.armed
	w.cancel, w.pending, w.immediate = cancel, key, immediate
	w.wg.Add(1)
	w.mu.Unlock()
	go func() {
		defer w.wg.Done()
		defer cancel()
		defer func() {
			w.mu.Lock()
			if w.armed == id {
				w.cancel, w.pending, w.immediate = nil, adoptionKey{}, false
			}
			w.mu.Unlock()
		}()
		every := orDefault(w.Every, DefaultAdoptionPoll)
		for !seen() {
			if !sleepCtx(wctx, every) {
				w.logger().Debug("native adoption not observed", "account", accountID, "evidence", evidence, "err", wctx.Err())
				return
			}
		}
		w.send(wctx, key, evidence)
	}()
}

// Report sends the report for accountID now: the engine observed its signal
// itself (Grok: the leader confirmed the bearer it serves). It runs in the
// background and is sent at most once per binding.
func (w *AdoptionWatch) Report(ctx context.Context, accountID, generation int64, evidence string) {
	w.arm(ctx, accountID, generation, evidence, func() bool { return true }, true)
}

// Stop ends a pending watch and waits for its goroutine.
func (w *AdoptionWatch) Stop() {
	if w == nil {
		return
	}
	w.mu.Lock()
	if w.cancel != nil {
		w.cancel()
		w.cancel = nil
	}
	w.mu.Unlock()
	w.wg.Wait()
}

// send reports key while the pool still has that binding.
func (w *AdoptionWatch) send(ctx context.Context, key adoptionKey, evidence string) {
	logger := w.logger()
	for try := 1; ; try++ {
		if ctx.Err() != nil {
			// Replaced or stopped.
			return
		}
		if bound, generation := w.Pool.BindingSnapshot(); bound != key.account || (key.generation > 0 && generation > 0 && generation != key.generation) {
			logger.Debug("native adoption not reported: the binding moved on", "account", key.account, "bound", bound)
			return
		}
		w.mu.Lock()
		if w.reported == key {
			w.mu.Unlock()
			return
		}
		w.mu.Unlock()
		rctx, cancel := context.WithTimeout(ctx, 20*time.Second)
		err := w.Pool.ReportAdopted(rctx, w.Client, key.account, key.generation, evidence)
		cancel()
		if err == nil {
			w.mu.Lock()
			w.reported = key
			w.mu.Unlock()
			logger.Info("native adoption reported", "account", key.account, "binding_generation", key.generation, "evidence", evidence)
			return
		}
		if errors.Is(err, ErrAdoptedUnsupported) {
			// Nobody waits for it: not a failure.
			return
		}
		var status interface{ HTTPStatus() int }
		if errors.As(err, &status) && status.HTTPStatus() >= http.StatusBadRequest && status.HTTPStatus() < http.StatusInternalServerError {
			logger.Debug("native adoption report refused", "account", key.account, "err", err)
			return
		}
		if try >= adoptionReportTries {
			logger.Warn("native adoption not reported", "account", key.account, "err", err)
			return
		}
		if !sleepCtx(ctx, orDefault(w.RetryEvery, DefaultAdoptionRetry)) {
			return
		}
	}
}

// CommittedGeneration is the binding generation of a commit answer (0: the
// answer named none, such as a repair's bound head).
func CommittedGeneration(res *LeaseResponse) int64 {
	if res == nil || res.BindingGeneration == nil {
		return 0
	}
	return *res.BindingGeneration
}
