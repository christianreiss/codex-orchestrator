package schedulewatch

import (
	"bytes"
	"context"
	"os/exec"
	"runtime"
	"sync/atomic"
	"testing"
	"time"
)

func TestAbsentPolicyDoesNotInstallWatch(t *testing.T) {
	if watch(context.Background()) != nil {
		t.Fatal("default enabled")
	}
}
func TestNativeOutputUpdatesProgress(t *testing.T) {
	ctx := WithPolicy(context.Background(), nil)
	w := watch(ctx)
	w.last = time.Now().Add(-time.Hour)
	var out bytes.Buffer
	_, err := Writer(ctx, &out).Write([]byte("native event"))
	if err != nil {
		t.Fatal(err)
	}
	if time.Since(w.last) > time.Second {
		t.Fatal("progress not observed")
	}
	if out.String() != "native event" {
		t.Fatal("output changed")
	}
}

func TestWatchdogStopsOnlyExplicitlyAuthorizedOwnedChild(t *testing.T) {
	if runtime.GOOS != "linux" {
		t.Skip("native /proc activity required")
	}
	prior := pollInterval
	pollInterval = 20 * time.Millisecond
	defer func() { pollInterval = prior }()
	ctx := WithPolicy(context.Background(), func(context.Context) (Policy, error) { return Policy{TimeoutSeconds: 1, BindingGeneration: 1}, nil })
	cmd := exec.Command("sleep", "30")
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	stop := Start(ctx, cmd)
	done := make(chan error, 1)
	go func() { err := cmd.Wait(); stop(); done <- err }()
	select {
	case <-done:
		t.Fatal("stopped before timeout")
	case <-time.After(100 * time.Millisecond):
	}
	select {
	case err := <-done:
		if err == nil {
			t.Fatal("sleep was not terminated")
		}
	case <-time.After(3 * time.Second):
		cmd.Process.Kill()
		t.Fatal("hung child was not stopped")
	}
}
func TestRevokedPolicyAndQuietChildToolsPreventTermination(t *testing.T) {
	if runtime.GOOS != "linux" {
		t.Skip("native /proc activity required")
	}
	prior := pollInterval
	pollInterval = 20 * time.Millisecond
	defer func() { pollInterval = prior }()
	for _, tc := range []struct {
		name, program string
		args          []string
		timeout       int
	}{
		{"revoked", "sleep", []string{"30"}, 0},
		{"quiet-tool", "sh", []string{"-c", "sleep 2; wait"}, 1},
	} {
		t.Run(tc.name, func(t *testing.T) {
			ctx := WithPolicy(context.Background(), func(context.Context) (Policy, error) {
				return Policy{TimeoutSeconds: tc.timeout, BindingGeneration: 1}, nil
			})
			cmd := exec.Command(tc.program, tc.args...)
			if err := cmd.Start(); err != nil {
				t.Fatal(err)
			}
			stop := Start(ctx, cmd)
			done := make(chan error, 1)
			go func() { err := cmd.Wait(); stop(); done <- err }()
			select {
			case <-done:
				t.Fatal("protected child terminated")
			case <-time.After(1300 * time.Millisecond):
			}
			cmd.Process.Kill()
			<-done
		})
	}
}

func TestCapacityErrorsRequireStructuredFailureAndHandleChunking(t *testing.T) {
	for _, raw := range []string{`{"type":"assistant","text":"model at capacity"}`, `{"type":"error","message":"invalid key"}`, `{"type":"result","is_error":false,"result":"rate_limit"}`} {
		if CapacityFailure([]byte(raw)) {
			t.Fatal("false recovery trigger", raw)
		}
	}
	ctx := WithPolicy(context.Background(), nil)
	calls := 0
	WithReporter(ctx, func(_ context.Context, _ time.Time, failure string) error {
		if failure == "capacity" {
			calls++
		}
		return nil
	})
	var out bytes.Buffer
	writer := Writer(ctx, &out)
	writer.Write([]byte(`{"type":"error","message":"Model at `))
	if calls != 0 {
		t.Fatal("partial event")
	}
	writer.Write([]byte("capacity\"}\n"))
	if calls != 1 {
		t.Fatal("split error lost", calls)
	}
	w := watch(ctx)
	before := w.progress
	w.last = time.Now().Add(-time.Hour)
	reset(ctx)
	if !w.progress.Equal(before) {
		t.Fatal("policy grace counted as progress")
	}
}
func TestFreshRevocationPreventsForcedTermination(t *testing.T) {
	if runtime.GOOS != "linux" {
		t.Skip("proc required")
	}
	prior := pollInterval
	pollInterval = 20 * time.Millisecond
	defer func() { pollInterval = prior }()
	reads := 0
	ctx := WithPolicy(context.Background(), func(context.Context) (Policy, error) {
		reads++
		if reads < 3 {
			return Policy{TimeoutSeconds: 60, BindingGeneration: 1, TerminateRequested: true}, nil
		}
		return Policy{}, nil
	})
	cmd := exec.Command("sleep", "30")
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	stop := Start(ctx, cmd)
	done := make(chan error, 1)
	go func() { err := cmd.Wait(); stop(); done <- err }()
	select {
	case <-done:
		t.Fatal("fresh revoke ignored")
	case <-time.After(150 * time.Millisecond):
	}
	cmd.Process.Kill()
	<-done
}

func TestSiblingLeaderToolProtectsQuietTUI(t *testing.T) {
	if runtime.GOOS != "linux" {
		t.Skip("native /proc activity required")
	}
	prior := pollInterval
	pollInterval = 20 * time.Millisecond
	defer func() { pollInterval = prior }()
	leader := exec.Command("sh", "-c", "sleep 0.7; wait")
	if err := leader.Start(); err != nil {
		t.Fatal(err)
	}
	defer func() { _ = leader.Process.Kill(); _ = leader.Wait() }()
	ctx := WithPolicy(context.Background(), func(context.Context) (Policy, error) {
		return Policy{TimeoutSeconds: 60, BindingGeneration: 1, TerminateRequested: true}, nil
	})
	ctx = WithActivity(ctx, leader)
	tui := exec.Command("sleep", "30")
	if err := tui.Start(); err != nil {
		t.Fatal(err)
	}
	defer tui.Process.Kill()
	stop := Start(ctx, tui)
	done := make(chan error, 1)
	go func() { done <- tui.Wait(); stop() }()
	select {
	case err := <-done:
		t.Fatalf("leader's running tool failed to protect TUI: %v", err)
	case <-time.After(300 * time.Millisecond):
	}
	select {
	case err := <-done:
		if err == nil {
			t.Fatal("authorized idle TUI was not terminated")
		}
	case <-time.After(2 * time.Second):
		t.Fatal("finished leader tool blocked termination forever")
	}
}

func TestNoTimeoutPolicyIsNotReReadEveryTick(t *testing.T) {
	prior := pollInterval
	pollInterval = 5 * time.Millisecond
	defer func() { pollInterval = prior }()
	var reads atomic.Int32
	ctx := WithPolicy(context.Background(), func(context.Context) (Policy, error) {
		reads.Add(1)
		return Policy{}, nil
	})
	cmd := exec.Command("sleep", "30")
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	defer cmd.Process.Kill()
	stop := Start(ctx, cmd)
	time.Sleep(100 * time.Millisecond)
	stop()
	if got := reads.Load(); got != 1 {
		t.Fatalf("policy reads = %d over ~20 ticks, want 1", got)
	}
}

func TestSupervisorDoesNotKillAnUnconfirmedProcessAfterGrace(t *testing.T) {
	if runtime.GOOS != "linux" {
		t.Skip("proc required")
	}
	prior, grace := pollInterval, supervisorStopGrace
	pollInterval, supervisorStopGrace = 20*time.Millisecond, 60*time.Millisecond
	defer func() { pollInterval, supervisorStopGrace = prior, grace }()
	var blocked atomic.Bool
	// This shell has no child tools; it deliberately ignores TERM while blocked in read.
	cmd := exec.Command("sh", "-c", `trap '' TERM; echo ready; read x`)
	in, err := cmd.StdinPipe()
	if err != nil {
		t.Fatal(err)
	}
	defer in.Close()
	out, err := cmd.StdoutPipe()
	if err != nil {
		t.Fatal(err)
	}
	ctx := WithPolicy(context.Background(), func(context.Context) (Policy, error) {
		return Policy{TimeoutSeconds: 60, BindingGeneration: 1, TerminateRequested: true, Supervisor: true}, nil
	})
	WithReporter(ctx, func(_ context.Context, _ time.Time, failure string) error {
		if failure == "termination_unconfirmed" {
			blocked.Store(true)
		}
		return nil
	})
	if err = cmd.Start(); err != nil {
		t.Fatal(err)
	}
	defer func() { _ = cmd.Process.Kill(); _ = cmd.Wait() }()
	ready := make([]byte, 6)
	if _, err = out.Read(ready); err != nil {
		t.Fatal(err)
	}
	stop := Start(ctx, cmd)
	defer stop()
	deadline := time.Now().Add(time.Second)
	for !blocked.Load() && time.Now().Before(deadline) {
		time.Sleep(10 * time.Millisecond)
	}
	if !blocked.Load() {
		t.Fatal("unconfirmed exit was not escalated")
	}
	// A killed shell cannot accept input and print again.
	if _, err = in.Write([]byte("continue\n")); err != nil {
		t.Fatal("supervisor killed the unconfirmed process", err)
	}
}

// throttleHarness starts a quiet child under a no-timeout policy so only the
// progress reporting path is exercised; callers drive progress with Touch.
func throttleHarness(t *testing.T, every time.Duration, report func(context.Context, time.Time, string) error) (context.Context, *exec.Cmd) {
	t.Helper()
	priorPoll, priorEvery := pollInterval, progressReportEvery
	pollInterval, progressReportEvery = 5*time.Millisecond, every
	t.Cleanup(func() { pollInterval, progressReportEvery = priorPoll, priorEvery })
	ctx := WithPolicy(context.Background(), func(context.Context) (Policy, error) { return Policy{}, nil })
	WithReporter(ctx, report)
	cmd := exec.Command("sleep", "30")
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = cmd.Process.Kill(); _ = cmd.Wait() })
	return ctx, cmd
}

func TestPlainProgressIsThrottledForActiveChild(t *testing.T) {
	var plain atomic.Int32
	ctx, cmd := throttleHarness(t, 100*time.Millisecond, func(_ context.Context, _ time.Time, failure string) error {
		if failure == "" {
			plain.Add(1)
		}
		return nil
	})
	stop := Start(ctx, cmd)
	began := time.Now()
	for time.Since(began) < 450*time.Millisecond {
		Touch(ctx) // progress changes on every iteration
		time.Sleep(2 * time.Millisecond)
	}
	elapsed := time.Since(began)
	stop()
	got, max := int(plain.Load()), int(elapsed/(100*time.Millisecond))+1
	if got < 2 || got > max {
		t.Fatalf("plain reports = %d over %v, want 2..%d", got, elapsed, max)
	}
}

func TestSharedWatchDoesNotDoubleReportAcrossLoops(t *testing.T) {
	var plain atomic.Int32
	ctx, cmd := throttleHarness(t, time.Hour, func(_ context.Context, _ time.Time, failure string) error {
		if failure == "" {
			plain.Add(1)
		}
		return nil
	})
	first, second := Start(ctx, cmd), Start(ctx, cmd)
	Touch(ctx)
	time.Sleep(100 * time.Millisecond)
	Touch(ctx)
	time.Sleep(100 * time.Millisecond)
	second()
	first()
	if got := plain.Load(); got != 1 {
		t.Fatalf("plain reports from two loops = %d, want 1", got)
	}
}

func TestFailureIsReportedImmediatelyAfterPlainReport(t *testing.T) {
	var plain, failures atomic.Int32
	ctx, cmd := throttleHarness(t, time.Hour, func(_ context.Context, _ time.Time, failure string) error {
		if failure == "" {
			plain.Add(1)
		} else {
			failures.Add(1)
		}
		return nil
	})
	stop := Start(ctx, cmd)
	defer stop()
	Touch(ctx)
	deadline := time.Now().Add(2 * time.Second)
	for plain.Load() == 0 && time.Now().Before(deadline) {
		time.Sleep(5 * time.Millisecond)
	}
	if plain.Load() != 1 {
		t.Fatalf("plain reports = %d, want 1", plain.Load())
	}
	ReportFailure(ctx, "capacity")
	if failures.Load() != 1 {
		t.Fatalf("failure reports = %d, want 1 immediately", failures.Load())
	}
	Touch(ctx)
	time.Sleep(60 * time.Millisecond)
	if plain.Load() != 1 {
		t.Fatalf("plain report inside the window after a failure: %d", plain.Load())
	}
}

func TestFailedPlainReportIsRetriedAfterTheWindow(t *testing.T) {
	var calls atomic.Int32
	ctx, cmd := throttleHarness(t, 200*time.Millisecond, func(_ context.Context, _ time.Time, failure string) error {
		if failure == "" && calls.Add(1) == 1 {
			return context.DeadlineExceeded
		}
		return nil
	})
	stop := Start(ctx, cmd)
	defer stop()
	Touch(ctx)
	deadline := time.Now().Add(2 * time.Second)
	for calls.Load() < 1 && time.Now().Before(deadline) {
		time.Sleep(5 * time.Millisecond)
	}
	failedAt := time.Now()
	// Polls run every 5 ms: a refused report is not resent on each of them.
	time.Sleep(100 * time.Millisecond)
	if got := calls.Load(); got != 1 {
		t.Fatalf("plain attempts inside the window after a failure = %d, want 1", got)
	}
	for calls.Load() < 2 && time.Now().Before(deadline) {
		time.Sleep(5 * time.Millisecond)
	}
	if calls.Load() != 2 || time.Since(failedAt) < 150*time.Millisecond {
		t.Fatalf("plain attempts = %d after %v, want the retry after the window", calls.Load(), time.Since(failedAt))
	}
	time.Sleep(300 * time.Millisecond)
	if got := calls.Load(); got != 2 {
		t.Fatalf("plain attempts = %d, want 2 (one failed, one retried, then quiet)", got)
	}
}
