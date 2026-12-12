package agentbus

import (
	"context"
	"io"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/config"
)

func TestDaemonDeadlineBoundary(t *testing.T) {
	now := time.Date(2026, 10, 11, 12, 0, 0, 0, time.UTC)
	for _, value := range []string{"", now.Add(time.Second).Format(time.RFC3339)} {
		if deadlineExpired(value, now) {
			t.Fatalf("unexpected expiry for %q", value)
		}
	}
	for _, value := range []string{now.Format(time.RFC3339), now.Add(-time.Second).Format(time.RFC3339), "invalid"} {
		if !deadlineExpired(value, now) {
			t.Fatalf("missing expiry for %q", value)
		}
	}
}

// enrolledAs makes this machine the given host record.
func enrolledAs(t *testing.T, host int64) {
	t.Helper()
	old := workerLoadConfigs
	t.Cleanup(func() { workerLoadConfigs = old })
	seed := &config.Config{Engine: "codex", Host: config.Host{ID: host}}
	workerLoadConfigs = func() (map[string]*config.Config, *config.Config, error) {
		return map[string]*config.Config{"codex": seed}, seed, nil
	}
}

func TestExpiredIdleDaemonExitsWithoutServer(t *testing.T) {
	t.Setenv("HOME", t.TempDir())
	enrolledAs(t, 7)
	if err := rememberDaemonDeadline(daemonSettings{ExpiresAt: time.Now().Add(-time.Second).UTC().Format(time.RFC3339Nano)}); err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), time.Second)
	defer cancel()
	if err := runHostDaemon(ctx, "test", io.Discard, io.Discard); err != nil {
		t.Fatal(err)
	}
	if ctx.Err() != nil {
		t.Fatal("expired daemon waited for a server instead of stopping")
	}
}

func TestDaemonDeadlineSurvivesRestartAndIsNotAReceipt(t *testing.T) {
	t.Setenv("HOME", t.TempDir())
	enrolledAs(t, 7)
	if daemonLocalExpired() {
		t.Fatal("permanent daemon expired")
	}
	settings := daemonSettings{Enabled: true, ExpiresAt: time.Now().Add(-time.Second).UTC().Format(time.RFC3339Nano)}
	if err := rememberDaemonDeadline(settings); err != nil {
		t.Fatal(err)
	}
	if !daemonLocalExpired() {
		t.Fatal("persisted expiry lost")
	}
	if err := rememberDaemonDeadline(daemonSettings{Enabled: true}); err != nil {
		t.Fatal(err)
	}
	if !daemonLocalExpired() {
		t.Fatal("reconnect cleared deadline")
	}
	dir, _ := daemonStateDir()
	if len(pendingDaemonReceipts(dir)) != 0 {
		t.Fatal("deadline counted as a receipt")
	}
	if err := os.WriteFile(filepath.Join(dir, "deadline.json"), []byte("broken"), 0600); err != nil {
		t.Fatal(err)
	}
	if !daemonLocalExpired() {
		t.Fatal("corrupt deadline failed open")
	}
}

func TestANewHostRecordDoesNotInheritTheOldDeadline(t *testing.T) {
	t.Setenv("HOME", t.TempDir())
	enrolledAs(t, 7)
	if err := rememberDaemonDeadline(daemonSettings{ExpiresAt: time.Now().Add(-time.Second).UTC().Format(time.RFC3339Nano)}); err != nil {
		t.Fatal(err)
	}
	enrolledAs(t, 8)
	if daemonLocalExpired() {
		t.Fatal("a newly enrolled host is bound by the deadline of its deleted record")
	}
	// Without a readable config nobody knows which host this is: stay stopped.
	workerLoadConfigs = func() (map[string]*config.Config, *config.Config, error) { return nil, nil, os.ErrPermission }
	if !daemonLocalExpired() {
		t.Fatal("an expired deadline was ignored on an unidentified host")
	}
}
