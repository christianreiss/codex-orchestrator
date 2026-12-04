// Package schedulewatch supervises only a Cmd owned by this wrapper. An absent,
// stale or unavailable policy never grants permission to terminate a process.
package schedulewatch

import (
	"context"
	"encoding/json"
	"golang.org/x/term"
	"io"
	"os"
	"os/exec"
	"strings"
	"sync"
	"time"
)

type Policy struct {
	TimeoutSeconds     int  `json:"progress_timeout_seconds"`
	BindingGeneration  int  `json:"binding_generation"`
	TerminateRequested bool `json:"terminate_requested"`
	Supervisor         bool `json:"supervisor"`
}

var pollInterval = 5 * time.Second
var supervisorStopGrace = 60 * time.Second

// While the last answer named no timeout and no termination, the server is
// asked again only this often. Every live session asked every 5 s (the largest
// idle request stream, 2026-10-23); a schedule that adds a timeout is
// enforced from the next read on, and absent policy never terminates.
var idlePolicyEvery = 30 * time.Second

// Plain progress (no failure) is reported at most this often per session. The
// server keeps it only in RAM and needs it far less often than the 5 s poll;
// hang detection is wrapper-local and failures are never delayed.
var progressReportEvery = 30 * time.Second

type PolicyReader func(context.Context) (Policy, error)
type key struct{}
type activityKey struct{}

// WithActivity includes another child owned by this launch when deciding
// whether the primary child is idle. It grants no authority to signal siblings.
func WithActivity(ctx context.Context, cmd *exec.Cmd) context.Context {
	if cmd == nil || cmd.Process == nil {
		return ctx
	}
	previous, _ := ctx.Value(activityKey{}).([]*os.Process)
	processes := append(append([]*os.Process(nil), previous...), cmd.Process)
	return context.WithValue(ctx, activityKey{}, processes)
}

func launchActivity(ctx context.Context, pid int) processActivity {
	result := activity(pid)
	processes, _ := ctx.Value(activityKey{}).([]*os.Process)
	for _, process := range processes {
		if process.Pid == pid {
			continue
		}
		other := activity(process.Pid)
		result.cpu += other.cpu
		result.tool = result.tool || other.tool
	}
	return result
}

type Watch struct {
	mu       sync.Mutex
	last     time.Time
	read     PolicyReader
	progress time.Time
	report   func(context.Context, time.Time, string) error
	// Throttle state shared by every Start loop of the session: the progress
	// instant last reported and when it was sent (zero reportedAt = never).
	reportedProgress time.Time
	reportedAt       time.Time
}

func WithPolicy(ctx context.Context, read PolicyReader) context.Context {
	return context.WithValue(ctx, key{}, &Watch{last: time.Now(), progress: time.Now(), read: read})
}
func WithReporter(ctx context.Context, report func(context.Context, time.Time, string) error) context.Context {
	if w := watch(ctx); w != nil {
		w.report = report
	}
	return ctx
}
func ReportFailure(ctx context.Context, failure string) {
	if w := watch(ctx); w != nil && w.report != nil {
		request, cancel := context.WithTimeout(ctx, 4*time.Second)
		defer cancel()
		w.mu.Lock()
		p := w.progress
		w.mu.Unlock()
		if w.report(request, p, failure) == nil {
			w.mu.Lock()
			if p.After(w.reportedProgress) {
				w.reportedProgress = p
			}
			w.reportedAt = time.Now()
			w.mu.Unlock()
		}
	}
}

// claimProgressReport reserves the single plain-report slot when progress is
// newer than the last report and the throttle window has passed since the
// last attempt. The caller must call the returned release func if the send
// fails; the progress is then sent again after the next window.
func (w *Watch) claimProgressReport() (time.Time, func(), bool) {
	w.mu.Lock()
	defer w.mu.Unlock()
	progress := w.progress
	if !progress.After(w.reportedProgress) {
		return progress, nil, false
	}
	if !w.reportedAt.IsZero() && time.Since(w.reportedAt) < progressReportEvery {
		return progress, nil, false
	}
	prevProgress := w.reportedProgress
	w.reportedProgress, w.reportedAt = progress, time.Now()
	// A failed send makes the progress pending again but keeps the send time:
	// the retry waits a full progressReportEvery like any other report. It used
	// to free the slot at once, so a session the server kept refusing sent it
	// on every 5 s poll.
	release := func() {
		w.mu.Lock()
		if w.reportedProgress.Equal(progress) {
			w.reportedProgress = prevProgress
		}
		w.mu.Unlock()
	}
	return progress, release, true
}
func watch(ctx context.Context) *Watch { w, _ := ctx.Value(key{}).(*Watch); return w }
func Touch(ctx context.Context) {
	if w := watch(ctx); w != nil {
		w.mu.Lock()
		w.last = time.Now()
		w.progress = w.last
		w.mu.Unlock()
	}
}

func reset(ctx context.Context) {
	if w := watch(ctx); w != nil {
		w.mu.Lock()
		w.last = time.Now()
		w.mu.Unlock()
	}
}

// CapacityFailure requires a provider error shape; conversational mentions do not count.
func CapacityFailure(raw []byte) bool {
	var event map[string]any
	if json.Unmarshal(raw, &event) != nil {
		return false
	}
	typ, _ := event["type"].(string)
	_, hasError := event["error"]
	failed, _ := event["is_error"].(bool)
	if !hasError && !failed && typ != "error" {
		return false
	}
	text := strings.ToLower(string(raw))
	return strings.Contains(text, "at capacity") || strings.Contains(text, "rate_limit") || strings.Contains(text, "overloaded") || strings.Contains(text, "usage limit") || strings.Contains(text, "quota limit")
}

type progressWriter struct {
	ctx     context.Context
	next    io.Writer
	mu      sync.Mutex
	pending []byte
}

func (w *progressWriter) Write(p []byte) (int, error) {
	n, e := w.next.Write(p)
	if n > 0 {
		w.mu.Lock()
		w.pending = append(w.pending, p[:n]...)
		if len(w.pending) > 65536 {
			w.pending = nil
		}
		failure := false
		for {
			line, rest, ok := strings.Cut(string(w.pending), "\n")
			if !ok {
				break
			}
			if CapacityFailure([]byte(line)) {
				failure = true
			}
			w.pending = []byte(rest)
		}
		if CapacityFailure(w.pending) {
			failure = true
			w.pending = nil
		}
		w.mu.Unlock()
		Touch(w.ctx)
		if failure {
			ReportFailure(w.ctx, "capacity")
		}
	}
	return n, e
}

func Writer(ctx context.Context, next io.Writer) io.Writer {
	if file, ok := next.(*os.File); ok && term.IsTerminal(int(file.Fd())) {
		return next
	}
	if watch(ctx) == nil {
		return next
	}
	return &progressWriter{ctx: ctx, next: next}
}

// Start monitors a started child. stop must be called immediately after Wait.
// Signals use the original os.Process handle, never a PID discovered remotely.
func Start(ctx context.Context, cmd *exec.Cmd) func() {
	w := watch(ctx)
	if w == nil || w.read == nil || cmd == nil || cmd.Process == nil {
		return func() {}
	}
	childCtx, cancel := context.WithCancel(ctx)
	done := make(chan struct{})
	baseline := launchActivity(ctx, cmd.Process.Pid)
	go func() {
		defer close(done)
		ticker := time.NewTicker(pollInterval)
		defer ticker.Stop()
		generation := 0
		var known Policy
		var knownAt time.Time
		for {
			select {
			case <-childCtx.Done():
				return
			case <-ticker.C:
				current := launchActivity(ctx, cmd.Process.Pid)
				if current.known && (current.cpu != baseline.cpu || current.tool) {
					Touch(ctx)
				}
				baseline = current
				if w.report != nil {
					if progress, release, ok := w.claimProgressReport(); ok {
						request, c := context.WithTimeout(childCtx, 4*time.Second)
						if w.report(request, progress, "") != nil {
							release()
						}
						c()
					}
				}
				policy, err := known, error(nil)
				if knownAt.IsZero() || known.TimeoutSeconds > 0 || known.TerminateRequested || time.Since(knownAt) >= idlePolicyEvery {
					request, c := context.WithTimeout(childCtx, 4*time.Second)
					policy, err = w.read(request)
					c()
					if err == nil {
						known, knownAt = policy, time.Now()
					}
				}
				if err != nil || policy.TimeoutSeconds <= 0 || !current.known {
					reset(ctx)
					generation = 0
					continue
				}
				if generation != policy.BindingGeneration {
					reset(ctx)
					generation = policy.BindingGeneration
					continue
				}
				w.mu.Lock()
				stalled := time.Since(w.last) >= time.Duration(policy.TimeoutSeconds)*time.Second
				w.mu.Unlock()
				stalled = stalled || (policy.TerminateRequested && !current.tool)
				if !stalled {
					continue
				}
				if !policy.TerminateRequested {
					ReportFailure(ctx, "hang")
				}
				// Fresh authorization immediately before TERM. Lost binding resets the clock.
				request, c := context.WithTimeout(childCtx, 4*time.Second)
				fresh, err := w.read(request)
				c()
				if err != nil || fresh.Supervisor != policy.Supervisor || fresh.TimeoutSeconds != policy.TimeoutSeconds || fresh.BindingGeneration != generation || (policy.TerminateRequested && !fresh.TerminateRequested) {
					reset(ctx)
					continue
				}
				if launchActivity(ctx, cmd.Process.Pid).tool {
					Touch(ctx)
					continue
				}
				_ = terminate(cmd.Process)
				grace := 10 * time.Second
				if policy.Supervisor {
					grace = supervisorStopGrace
				}
				timer := time.NewTimer(grace)
				select {
				case <-childCtx.Done():
					timer.Stop()
					return
				case <-timer.C:
					if policy.Supervisor {
						ReportFailure(ctx, "termination_unconfirmed") // no confirmed exit: never resume a second process
						return
					}
					_ = cmd.Process.Kill()
					return
				}
			}
		}
	}()
	return func() { cancel(); <-done }
}
