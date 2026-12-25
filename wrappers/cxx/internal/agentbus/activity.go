package agentbus

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"reflect"
	"strings"
	"time"

	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/agentportal"
)

type activityObservation = agentportal.ActivityObservation

func codexActivity(state string, flags []string) activityObservation {
	a := activityObservation{State: "unknown", Source: "codex-thread"}
	switch state {
	case "idle":
		a.State = "idle"
	case "active":
		a.State = "working"
		for _, reason := range []struct{ flag, reason string }{{"waitingOnApproval", "approval"}, {"waitingOnUserInput", "input"}} {
			for _, flag := range flags {
				if flag == reason.flag {
					a.State = "waiting"
					v := reason.reason
					a.WaitReason = &v
					return a
				}
			}
		}
	}
	return a
}

func (q *nativeQueue) activity() (activityObservation, error) {
	var read struct {
		Thread struct {
			Status struct {
				Type  string   `json:"type"`
				Flags []string `json:"activeFlags"`
			} `json:"status"`
		} `json:"thread"`
	}
	err := q.call("thread/read", map[string]any{"threadId": q.thread, "includeTurns": false}, &read)
	return codexActivity(read.Thread.Status.Type, read.Thread.Status.Flags), err
}

func grokActivity(state string) activityObservation {
	a := activityObservation{State: "unknown", Source: "grok-session"}
	switch state {
	case "idle":
		a.State = "idle"
	case "working":
		a.State = "working"
	case "needs_input":
		a.State = "waiting"
		reason := "input"
		a.WaitReason = &reason
	}
	return a
}

type activityReader interface {
	activity() (activityObservation, error)
	close()
}

func (q *grokQueue) activity() (activityObservation, error) {
	state, err := q.status()
	return grokActivity(state), err
}

// Separate passive connection: delivery ownership, held messages and approval RPCs
// cannot stall observation. No turn/start, prompt or approval reply is sent here.
func openActivityReader(ctx context.Context, engine, nativeID string) (activityReader, error) {
	if engine == "grok" {
		q, err := openGrokQueue(ctx, os.Getenv("CXX_GROK_SOCKET"), nativeID)
		if err != nil {
			return nil, err
		}
		return q, nil
	}
	if engine != "codex" {
		return nil, fmt.Errorf("no passive native queue for engine %q", engine)
	}
	q, err := openNativeQueue(ctx, os.Getenv("CXX_CODEX_SOCKET"))
	if err != nil {
		return nil, err
	}
	q.thread = nativeID
	return q, nil
}

func (r *autoReceiver) observeActivity(ctx context.Context, engine, nativeID, generation string, binding int) {
	var reader activityReader
	defer func() {
		if reader != nil {
			reader.close()
		}
	}()
	var seq int64
	var last activityObservation
	var sent time.Time
	var proofEpoch, notifiedApproval string
	var proofBaseline uint64
	ticker := time.NewTicker(paceOr(r.pace.activity, 2*time.Second))
	defer ticker.Stop()
	for ctx.Err() == nil {
		source := map[string]string{"codex": "codex-thread", "grok": "grok-session", "claude": "claude-hooks", "kimi": "kimi-hooks"}[engine]
		a := activityObservation{State: "unknown", Source: source}
		var err error
		if engine == "claude" || engine == "kimi" {
			err = r.client.receiver(ctx, "activity-hook", agentportal.ActivityHook{NativeID: nativeID, Observer: true}, &a)
		} else {
			if reader == nil {
				reader, err = openActivityReader(ctx, engine, nativeID)
			}
			if err == nil {
				a, err = reader.activity()
			}
			if err != nil && reader != nil {
				reader.close()
				reader = nil
			}
		}
		if err != nil {
			a = activityObservation{State: "unknown", Source: source}
		}
		if engine == "claude" || engine == "kimi" {
			r.mu.Lock()
			currentGeneration := r.generation
			r.mu.Unlock()
			if currentGeneration != "" && currentGeneration != generation {
				return
			}
			r.observeClaudeTurn(a)
			if engine == "kimi" {
				if a.State == "working" {
					r.setGate("thread_active")
				} else {
					r.setGate("thread_waiting")
				}
			}
		}
		reason := func(v *string) string {
			if v == nil {
				return ""
			}
			return *v
		}
		// Changes only: a receiver_bound observation stays current on the server
		// while this receiver keeps heartbeating. Resending an unchanged state
		// every 15 s was about 0.7 requests/s fleet-wide.
		r.mu.Lock()
		timingEnabled := r.deliveryTimingV1
		approvalAttention := r.approvalAttentionV1
		r.mu.Unlock()
		if sent.IsZero() || a.State != last.State || reason(a.WaitReason) != reason(last.WaitReason) || (approvalAttention && a.ApprovalID != last.ApprovalID) || (timingEnabled && !reflect.DeepEqual(a.TurnProof, last.TurnProof)) {
			seq++
			body := map[string]any{"generation": generation, "binding_generation": binding, "native_session_id": nativeID,
				"sequence": seq, "state": a.State, "wait_reason": a.WaitReason, "source": a.Source, "evidence_age_ms": a.EvidenceAgeMS,
				"receiver_bound": true}
			// The broker confirms a pending approval on every poll. Its separate
			// root-hook age still governs native delivery timing locally.
			if engine == "claude" && a.State == "waiting" && reason(a.WaitReason) == "approval" {
				body["evidence_age_ms"] = 0
				if approvalAttention && a.ApprovalID != "" {
					body["approval_id"] = a.ApprovalID
				}
			}
			if timingEnabled && a.TurnProof != nil {
				proof := *a.TurnProof
				if proofEpoch != proof.Epoch {
					proofEpoch = proof.Epoch
					proofBaseline = proof.Sequence
				}
				// A restarted observer cannot re-anchor an already cached idle
				// Stop. Pin unknown at the first observed sequence; only a new
				// lifecycle event may establish the next boundary.
				if proof.Sequence <= proofBaseline {
					proof.State = "unknown"
				}

				body["turn_proof"] = proof
			}
			sendCtx, cancel := context.WithTimeout(ctx, 3*time.Second)
			var out map[string]any
			err = r.client.sessionPost(sendCtx, "activity", body, &out)
			cancel()
			if err == nil {
				last = a
				sent = time.Now()
			}
		}
		if approvalAttention && a.ApprovalNoticeDue && a.ApprovalID != "" && a.ApprovalID == last.ApprovalID && a.ApprovalID != notifiedApproval {
			// Ordinary attention is push-eligible independently of follow settings.
			// No tool contents leave the broker. Keep the ID on uncertain retries.
			noticeCtx, cancel := context.WithTimeout(ctx, 3*time.Second)
			body := map[string]any{"client_event_id": a.ApprovalID, "type": "attention",
				"payload": map[string]any{"summary": "Claude has been waiting for terminal approval for two minutes.", "wait_reason": "approval", "approval_id": a.ApprovalID}}
			if err := r.client.sessionPost(noticeCtx, "events", body, nil); err == nil {
				notifiedApproval = a.ApprovalID
			}
			cancel()
		}
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
		}
	}
}

func reportActivityHook(args []string, stdin io.Reader, stdout io.Writer) error {
	var h struct {
		SessionID string `json:"session_id"`
		Event     string `json:"hook_event_name"`
		Tool      string `json:"tool_name"`
		Source    string `json:"source"`
		AgentID   string `json:"agent_id"`
		ToolUseID string `json:"tool_use_id"`
		// Only the path: the broker looks for a pending approval's result there.
		Transcript string `json:"transcript_path"`
	}
	err := json.NewDecoder(io.LimitReader(stdin, 1<<20)).Decode(&h)
	hook := agentportal.ActivityHook{NativeID: h.SessionID, Event: h.Event, Tool: h.Tool, Source: h.Source, AgentID: h.AgentID, ToolUseID: h.ToolUseID, Transcript: h.Transcript}
	if err != nil {
		if len(args) != 1 || !agentportal.ClaudeWriterHook(args[0]) {
			return err
		}
		// Native supplies the event in the installed command too. Even a
		// large paste or tool argument that exceeds our telemetry budget
		// must check the launch's pending writer. Send no partial identity.
		hook = agentportal.ActivityHook{Event: args[0]}
	}
	if subagentHook(hook.AgentID) {
		if hookEngine() == "kimi" {
			// Kimi has no per-agent writer or approval state to keep.
			return nil
		}
		switch hook.Event {
		case "PreToolUse", "UserPromptSubmit", "PermissionRequest", "PostToolUse", "PostToolUseFailure", "PermissionDenied", "Stop", "StopFailure", "SubagentStop":
		default:
			return nil
		}
	}
	timeout := activityHookTimeout(hook.Event)
	client, err := sessionClientFromEnv(timeout)
	if err != nil {
		return err
	}
	ctx, cancel := context.WithTimeout(context.Background(), timeout)
	defer cancel()
	err = client.receiver(ctx, "activity-hook", hook, nil)
	if nativeSessionBusy(err) {
		switch hook.Event {
		case "UserPromptSubmit":
			return writeJSON(stdout, map[string]string{"decision": "block", "reason": claudeWriterBusyMessage})
		case "PreToolUse":
			return writeJSON(stdout, map[string]any{"hookSpecificOutput": map[string]string{
				"hookEventName": "PreToolUse", "permissionDecision": "deny", "permissionDecisionReason": claudeWriterBusyMessage,
			}})
		}
	}
	return err
}

// subagentHook reports a hook that fired inside a subagent. Claude Code runs
// those with the parent's session_id plus agent_id, and a background agent
// keeps firing tool hooks after the root turn's Stop. They are not root turn
// boundaries: counting them re-marked an idle prompt as an active turn and
// held every after_turn delivery until the operator typed. Kimi also names its
// root agent (agentportal.SubagentHook).
func subagentHook(agentID string) bool {
	return agentportal.SubagentHook(strings.TrimSpace(os.Getenv("CXX_AGENT_PORTAL_ENGINE")), agentID)
}

// Turn boundaries must outlive the broker's bounded serialized channel callback.
// Other telemetry hooks keep their existing half-second budget.
func activityHookTimeout(event string) time.Duration {
	if agentportal.ClaudeWriterHook(event) || event == "Stop" {
		return 5 * time.Second
	}
	return 500 * time.Millisecond
}
