package communicator

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/config"
)

// Regression (2026-11-29, host biest): a retrieve-only dead-token heal that
// failed without an HTTP status left an "upload outcome unknown" marker that
// no later pass could clear, so the rejected-canonical report never went out.
func TestPendingMarkerSettlesWhenNoCandidateWasOffered(t *testing.T) {
	plain := &SyncError{Message: "local Claude credentials were cleared after a failed refresh; waiting for a newer verified canonical"}
	unknown := &SyncError{Message: "lost", HTTP: json.RawMessage(`{"StatusCode":409,"Code":"communicator_outcome_unknown"}`)}
	refused := &SyncError{Message: "refused", HTTP: json.RawMessage(`{"StatusCode":422,"Code":"auth_rejected"}`)}
	for _, tc := range []struct {
		name      string
		result    SyncResult
		reconcile bool
		want      bool
	}{
		{"heal failed, nothing offered", SyncResult{Error: plain, NoAuthCandidate: true}, false, true},
		{"heal failed in a reconcile pass, nothing offered", SyncResult{Error: plain, NoAuthCandidate: true, Deferred: true}, true, true},
		{"lost answer of an offered upload", SyncResult{Error: unknown}, false, false},
		{"transport error of an offered upload", SyncResult{Error: plain}, false, false},
		{"definitive refusal of an offered upload", SyncResult{Error: refused}, false, true},
		{"clean pass", SyncResult{}, false, true},
		{"reconcile still unknown", SyncResult{Error: plain, Deferred: true}, true, false},
		{"resolved marker, this pass sent nothing", SyncResult{Error: plain, PendingResolved: true, NoAuthCandidate: true}, true, true},
		{"resolved marker, acknowledgement held", SyncResult{Deferred: true, PendingResolved: true}, true, true},
		{"resolved marker, own upload refused", SyncResult{Error: refused, PendingResolved: true}, true, true},
		{"resolved marker, own upload lost", SyncResult{Error: plain, PendingResolved: true}, true, false},
		{"resolved marker, own upload answer unknown", SyncResult{Error: unknown, PendingResolved: true}, true, false},
	} {
		if got := PendingSettled(tc.result, tc.reconcile); got != tc.want {
			t.Errorf("%s: PendingSettled = %v, want %v", tc.name, got, tc.want)
		}
	}
}

// The report of a young dead-token clear falls due a fixed time after the
// clear; the scheduler must run then, not one backoff step later.
func TestAuthRetryAtTakesTheEarlierOfBackoffAndWorkerDeadline(t *testing.T) {
	now := time.Date(2026, 11, 29, 7, 54, 40, 0, time.UTC)
	due := now.Add(56 * time.Second)
	for _, tc := range []struct {
		name    string
		backoff time.Duration
		retryAt int64
		want    time.Time
	}{
		{"no deadline keeps the backoff", 5 * time.Second, 0, now.Add(5 * time.Second)},
		{"earlier backoff still runs first", 5 * time.Second, due.UnixMilli(), now.Add(5 * time.Second)},
		{"deadline before the next backoff step", time.Minute, due.UnixMilli(), due},
		{"past deadline is floored at a second", time.Minute, now.Add(-time.Hour).UnixMilli(), now.Add(time.Second)},
	} {
		if got := authRetryAt(now, tc.backoff, tc.retryAt); !got.Equal(tc.want) {
			t.Errorf("%s: authRetryAt = %v, want %v", tc.name, got, tc.want)
		}
	}
}

// The marker bracket around a worker pass, driven with real marker files: a
// pass that sent nothing clears only a marker it wrote itself. A lost store
// followed by a read-back that sends nothing and fails must keep it.
func TestFencedDispatchKeepsAMarkerOfAnEarlierLostStore(t *testing.T) {
	home := t.TempDir()
	auth := filepath.Join(home, ".codex", "auth.json")
	if err := os.MkdirAll(filepath.Dir(auth), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(auth, []byte(`{"tokens":{"access_token":"a"}}`), 0o600); err != nil {
		t.Fatal(err)
	}
	job := syncJob{Engine: "codex", Env: map[string]string{"HOME": home}, AuthPath: auth}
	plain := &SyncError{Message: "connection reset"}
	pass := func(result SyncResult, wantReconcile bool) {
		t.Helper()
		got, err := fencedDispatch(context.Background(), &config.Config{}, SyncRequest{Job: job, Operation: "auth"}, func(_ context.Context, _ *config.Config, req SyncRequest) SyncResult {
			if req.ReconcileOnly != wantReconcile {
				t.Errorf("reconcile_only = %v, want %v", req.ReconcileOnly, wantReconcile)
			}
			return result
		})
		if err != nil || got.Error != result.Error {
			t.Fatalf("dispatch = %+v %v", got, err)
		}
	}
	marked := func() bool { return pendingGeneration(job) == fileGeneration(auth) }

	pass(SyncResult{Error: plain}, false) // store sent, answer lost
	if !marked() {
		t.Fatal("lost store left no marker")
	}
	pass(SyncResult{Error: plain, Deferred: true}, true) // read-back fails
	if !marked() {
		t.Fatal("a failed read-back dropped the marker of the lost store")
	}
	pass(SyncResult{Deferred: true, PendingResolved: true, NoAuthCandidate: true}, true) // server holds it
	if pendingGeneration(job) != "" {
		t.Fatal("a resolving read-back kept the marker")
	}
	pass(SyncResult{Error: plain, NoAuthCandidate: true}, false) // retrieve-only pass fails
	if pendingGeneration(job) != "" {
		t.Fatal("a retrieve-only pass kept its own marker")
	}
}
