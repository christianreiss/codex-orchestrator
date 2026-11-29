package agentbus

import (
	"context"
	"encoding/json"
	"errors"
	"time"

	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/agentportal"
)

// observeFailure separates accepted-work liveness from optional recovery.
// A failed native turn cannot keep renewing work forever merely because the
// interactive session and its MCP process remain open.
func (r *autoReceiver) observeFailure(ctx context.Context, nativeID string) error {
	var (
		failure, retry, turnID string
		transient              bool
		err                    error
	)
	if gate, ok := r.queue.(capacityContinueGate); ok {
		failure, retry, transient, turnID, err = gate.observeLatestFailure()
		r.aed.noteCompleted(gate.completedTurn())
	} else if observed, ok := r.queue.(interface {
		watchdogFailure() (string, string, error)
	}); ok {
		failure, retry, err = observed.watchdogFailure()
	} else {
		return nil
	}
	// Reports still waiting from an earlier beat go first: the turn they
	// describe may no longer be the newest one.
	r.flushWatchdogReports(ctx)
	if err != nil || failure == "" {
		return err
	}
	var policy struct {
		Watchdog json.RawMessage `json:"watchdog"`
	}
	protected := r.client.post(ctx, "watchdog/get", map[string]any{}, &policy) == nil && len(policy.Watchdog) > 0 && string(policy.Watchdog) != "null"
	// While the auto-continue is retrying, the watchdog only gets a progress
	// ping: a capacity failure would let the server terminate and resume the
	// child underneath the retry. Exhaustion reports the failure as before.
	retrying := failure == "capacity" && transient && r.capacityContinueOn() && r.aed.arm(time.Now(), turnID, retry)
	if protected || failure == "capacity" || failure == "auth" || failure == "user_stop" || failure == "blocked" {
		body := map[string]any{"last_progress_at": time.Now().UTC().Format(time.RFC3339Nano), "native_session_id": nativeID}
		if !retrying {
			body["failure"] = failure
			if retry != "" {
				body["retry_not_before"] = retry
			}
			// Codex: the structured usage limit of the bound account, which
			// the server records as exhausted and moves the scope away from.
			if quota, ok := r.queue.(interface{ quotaLimitFailure() bool }); ok && failure == "capacity" && quota.quotaLimitFailure() {
				body["quota_limit"] = true
			}
		}
		if _, reported := body["failure"]; reported {
			r.queueWatchdogReport(nativeID, turnID, body)
			r.flushWatchdogReports(ctx)
		} else {
			// A progress ping under the auto-continue carries no evidence.
			_ = r.client.sessionPost(ctx, "watchdog/activity", body, nil)
			r.acknowledgeWatchdogTurn(turnID)
		}
	} else {
		r.acknowledgeWatchdogTurn(turnID) // Nothing to report.
	}
	return r.tracker.abandonFailedTurn(ctx, failure)
}

// watchdogReport is one failure report of a native turn, sent with the same
// observation id and body until the broker answers 2xx (the server took it,
// or the broker settled it). A lost answer is retried, never the native turn.
type watchdogReport struct {
	id     string
	turnID string
	body   map[string]any
}

const maxWatchdogReports = 8

func (r *autoReceiver) queueWatchdogReport(nativeID, turnID string, body map[string]any) {
	identity := turnID
	if identity == "" {
		// A queue without turn ids (an older adapter) reports each
		// observation once under its own identity.
		identity = newUUID()
	}
	report := watchdogReport{id: agentportal.WatchdogObservationID("codex-turn", "codex", nativeID, identity), turnID: turnID, body: body}
	r.mu.Lock()
	defer r.mu.Unlock()
	for _, queued := range r.watchdogReports {
		if queued.id == report.id {
			return
		}
	}
	r.watchdogReports = append(r.watchdogReports, report)
	if over := len(r.watchdogReports) - maxWatchdogReports; over > 0 {
		r.watchdogReports = append([]watchdogReport(nil), r.watchdogReports[over:]...)
	}
}

// flushWatchdogReports sends every pending report once. A report the
// receiving side refuses for good is dropped like an acknowledged one.
func (r *autoReceiver) flushWatchdogReports(ctx context.Context) {
	r.mu.Lock()
	pending := append([]watchdogReport(nil), r.watchdogReports...)
	r.mu.Unlock()
	for _, report := range pending {
		err := r.client.sessionPostHeaders(ctx, "watchdog/activity", report.body, map[string]string{agentportal.WatchdogObservationHeader: report.id}, nil)
		if err != nil && !permanentReportError(err) {
			continue
		}
		r.mu.Lock()
		for i, queued := range r.watchdogReports {
			if queued.id == report.id {
				r.watchdogReports = append(r.watchdogReports[:i:i], r.watchdogReports[i+1:]...)
				break
			}
		}
		r.mu.Unlock()
		r.acknowledgeWatchdogTurn(report.turnID)
	}
}

func (r *autoReceiver) acknowledgeWatchdogTurn(turnID string) {
	if acknowledged, ok := r.queue.(interface{ acknowledgeWatchdogTurn(string) }); ok && turnID != "" {
		acknowledged.acknowledgeWatchdogTurn(turnID)
	}
}

func permanentReportError(err error) bool {
	var api *APIError
	if !errors.As(err, &api) {
		return false
	}
	s := api.Status
	return s >= 400 && s < 500 && s != 408 && s != 409 && s != 425 && s != 429
}

func (t *channelTracker) abandonFailedTurn(ctx context.Context, failure string) error {
	t.mu.Lock()
	pending := make(map[string]*channelPending, len(t.items))
	for id, item := range t.items {
		pending[id] = item
	}
	t.mu.Unlock()
	var result error
	for id, item := range pending {
		item.opMu.Lock()
		// An explicit result already being stored outranks inferred failure.
		if t.get(id) == item && !item.admissionPending() && item.completion() == nil && item.reply() == nil {
			item.cancel()
			code := "native_turn_failed"
			if failure == "user_stop" {
				code = "native_turn_interrupted"
			}
			result = errors.Join(result, t.acknowledge(ctx, id, item, "ambiguous", code))
			// Even an unavailable server must no longer receive renewals. Its
			// lease expiry remains the fallback for an uncertain ACK response.
			t.drop(id, item)
		}
		item.opMu.Unlock()
	}
	return result
}
