package communicator

import (
	"encoding/json"
	"testing"
	"time"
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
	} {
		if got := pendingSettled(tc.result, tc.reconcile); got != tc.want {
			t.Errorf("%s: pendingSettled = %v, want %v", tc.name, got, tc.want)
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
