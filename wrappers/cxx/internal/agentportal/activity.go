package agentportal

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"net"
	"net/http"
	"path/filepath"
	"strings"
	"time"
)

// ActivityObservation contains metadata only, never prompt or tool contents.
type ActivityObservation struct {
	// The opaque ID correlates the current wait with a single delayed attention event.
	ApprovalID        string           `json:"approval_id,omitempty"`
	ApprovalNoticeDue bool             `json:"approval_notice_due,omitempty"`
	State             string           `json:"state"`
	TurnProof         *ClaudeTurnProof `json:"turn_proof,omitempty"`
	WaitReason        *string          `json:"wait_reason"`
	Source            string           `json:"source"`
	EvidenceAgeMS     int64            `json:"evidence_age_ms"`
}

type ActivityHook struct {
	AgentID   string `json:"agent_id,omitempty"`
	ToolUseID string `json:"tool_use_id,omitempty"`
	NativeID  string `json:"native_session_id"`
	Event     string `json:"event"`
	Tool      string `json:"tool,omitempty"`
	// Source is SessionStart's startup|resume|clear|compact; empty elsewhere.
	Source string `json:"source,omitempty"`
	// Transcript is the session's transcript path (subagent hooks carry the
	// root's). The broker reads it only to see a pending approval end.
	Transcript string `json:"transcript_path,omitempty"`
	// Observer marks a poll from the receiver's activity loop, the one reader that
	// pins its first sequence and reports to the server.
	Observer bool `json:"observer,omitempty"`
}

// ClaudeWriterHook identifies the native decisions that can refuse work on
// an occupied transcript before the model or tool runs.
func ClaudeWriterHook(event string) bool {
	return event == "UserPromptSubmit" || event == "PreToolUse"
}

// kimiRootAgentID is Kimi's id for a session's main agent (MAIN_AGENT_ID).
const kimiRootAgentID = "main"

// SubagentHook reports whether a hook's agent_id names a subagent. Only Kimi
// also names the root agent: 2.11.0 on every agent-level hook, 2.10.0 on the
// permission hooks. Every other engine sends an id for subagents only.
func SubagentHook(engine, agentID string) bool {
	agentID = strings.TrimSpace(agentID)
	return agentID != "" && (engine != "kimi" || agentID != kimiRootAgentID)
}

func ClaudeActivity(h ActivityHook) ActivityObservation {
	a := ActivityObservation{State: "unknown", Source: "claude-hooks"}
	waiting := func(reason string) { a.State = "waiting"; a.WaitReason = &reason }
	switch h.Event {
	case "UserPromptSubmit", "PostToolUse", "PostToolUseFailure", "ElicitationResult":
		a.State = "working"
	case "PreToolUse":
		a.State = "working"
		if h.Tool == "AskUserQuestion" {
			waiting("input")
		}
	case "PermissionRequest":
		waiting("approval")
	case "Elicitation":
		waiting("input")
	case "Stop", "StopFailure":
		a.State = "idle"
	}
	return a
}

// The existing private broker is the hook collector. Hooks never wait on the server.
func (b *Broker) activityHook(w http.ResponseWriter, raw []byte) {
	var h ActivityHook
	if json.Unmarshal(raw, &h) != nil {
		writeBrokerError(w, 400, "activity_hook_invalid", "Invalid hook")
		return
	}
	if h.Event == "PermissionRequest" && approvedSessionTool(h.Tool) {
		// Answered by the plugin's own hook: the tool goes on, nobody waits.
		h.Event = "PreToolUse"
	}
	b.nativeMu.Lock()
	defer b.nativeMu.Unlock()
	// SessionStart can only warn. Recheck a picked transcript before native
	// work begins so an occupied writer is fenced and a finished turn can
	// hand over immediately, without waiting for the next receiver poll.
	if b.session.Engine == "claude" && ClaudeWriterHook(h.Event) {
		if b.nativeID == "" && b.pendingNativeID == "" && h.AgentID == "" && needsNativeWriter(h.NativeID) {
			// A prompt can arrive before its concurrent SessionStart report.
			b.pendingNativeID = h.NativeID
		}
		if b.pendingNativeID != "" && (h.NativeID == b.pendingNativeID || h.NativeID == "") {
			if err := b.claimPendingWriterLocked(); err != nil {
				writeNativeWriterError(w, err)
				return
			}
		}
	}
	if b.approvals.native != b.nativeID {
		b.approvals = claudeApprovals{native: b.nativeID}
	}
	if h.Event != "" {
		if (b.session.Engine != "claude" && b.session.Engine != "kimi") || h.NativeID == "" || h.NativeID != b.nativeID {
			writeBrokerError(w, 409, "activity_hook_stale", "Native identity changed")
			return
		}
		if b.session.Engine == "claude" {
			b.approvals.observe(h, time.Now())
			// A child hook affects its own approval, never the root turn's
			// activity timestamp, account-switch gate or delivery proof.
			if h.AgentID != "" || h.Event == "SubagentStop" {
				h.Event = ""
			}
		} else if SubagentHook(b.session.Engine, h.AgentID) {
			// A Kimi subagent's turn is not the root turn either.
			h.Event = ""
		}
	}
	if h.Event != "" {
		b.hookActivity = ClaudeActivity(h)
		if b.session.Engine == "kimi" {
			b.hookActivity = KimiActivity(h)
		}
		b.hookActivityAt = time.Now()
		b.hookActivityNativeID = h.NativeID
		b.hookInterrupt.observe(h)
	} else if b.session.Engine == "claude" && b.hookActivityNativeID == b.nativeID &&
		b.hookActivity.State == "working" && b.hookInterrupt.written() {
		// Only what is displayed: turn proof and account switch keep their own rules.
		b.hookActivity = ActivityObservation{State: "idle", Source: b.hookActivity.Source}
		b.hookActivityAt = time.Now()
	}
	instance, binding := b.nativeTurnIdentity()
	// No turn has been observed in this epoch (or the idle boundary is already
	// armed): the only state a SessionStart may legitimately turn into idle.
	quiet := b.turnProof.Epoch == "" || b.turnProofNativeID != b.nativeID || b.turnProof.Sequence <= 1 || b.sessionIdle > 0
	if h.Event != "" && b.session.Engine == "claude" {
		b.rootTurnIdle = claudeRootTurnIdle(h, b.rootTurnIdle, quiet)
		b.observeClaudeTurnLocked()
	}
	if h.Event != "" && b.session.Engine == "kimi" {
		b.kimiTurn = b.kimiTurn.next(h, quiet, time.Now())
	}
	proofEvent := h.Event
	if b.session.Engine == "kimi" {
		switch h.Event {
		case "TurnStarted", "PermissionResult":
			proofEvent = "UserPromptSubmit"
		case "StopFailure", "Interrupt", "SessionEnd":
			proofEvent = "Stop"
		}
	}
	proof := b.updateClaudeTurnProof(h.NativeID, instance, binding, proofEvent)
	proof = b.advanceSessionIdle(h, proof, instance, binding, quiet)
	a := b.hookActivity
	if b.hookActivityAt.IsZero() || b.hookActivityNativeID != b.nativeID || (h.NativeID != "" && h.NativeID != b.nativeID) {
		a = ActivityObservation{State: "unknown", Source: "claude-hooks"}
	} else {
		a.EvidenceAgeMS = time.Since(b.hookActivityAt).Milliseconds()
		if a.EvidenceAgeMS >= 45000 {
			a.State = "unknown"
			a.WaitReason = nil
		}
		if a.EvidenceAgeMS > 86400000 {
			a.EvidenceAgeMS = 86400000
		}
	}
	if b.session.Engine == "kimi" {
		a.Source = "kimi-hooks"
	}
	if b.session.Engine == "claude" && b.approvals.native == b.nativeID &&
		(h.NativeID == "" || h.NativeID == b.nativeID) && len(b.approvals.pending) > 0 {
		b.approvals.reconcile()
		// The root's own prompt ended without a hook (rejected, or blocked by
		// Claude Code): it no longer waits, and the next root hook says what
		// it does instead.
		if len(b.approvals.pending) == 0 && b.hookActivityNativeID == b.nativeID &&
			b.hookActivity.State == "waiting" && b.hookActivity.WaitReason != nil && *b.hookActivity.WaitReason == "approval" {
			b.hookActivity = ActivityObservation{State: "idle", Source: b.hookActivity.Source}
			b.hookActivityAt = time.Now()
			a = b.hookActivity
		}
	}
	if b.session.Engine == "claude" && b.approvals.native == b.nativeID &&
		(h.NativeID == "" || h.NativeID == b.nativeID) && len(b.approvals.pending) > 0 {
		approval := "approval"
		a.State, a.WaitReason = "waiting", &approval
		a.ApprovalID = b.approvals.noticeID
		a.ApprovalNoticeDue = h.Observer && time.Since(b.approvals.since) >= approvalNoticeAfter
	}
	a.TurnProof = &proof
	_ = json.NewEncoder(w).Encode(a)
}

// ClaudeActiveStaleAfter bounds how long an `active` turn proof may hold back
// default (after_turn) deliveries without any new native hook evidence. Claude
// Code queues channel notifications natively and presents them in order, so a
// delivery written into a turn that is in fact still running is not lost; a
// proof stuck `active` because a Stop never fired (Esc interrupt, crash,
// dropped hook) would otherwise close reception for good.
const ClaudeActiveStaleAfter = 10 * time.Minute

// ClaudeTurnBusy reports whether a turn proof is positive, fresh evidence that
// the root turn is still running. Only that may defer a channel write: unknown
// (reconnect, reset, observer restart) and stale active fail open, because the
// native channel queue already serializes delivery with the running turn.
func ClaudeTurnBusy(proof *ClaudeTurnProof, evidenceAge time.Duration) bool {
	return proof != nil && proof.State == "active" && evidenceAge < ClaudeActiveStaleAfter
}

// ClaudeTurnProof is lifecycle order, separate from expiring activity telemetry.
// Sequence one is the unknown epoch bootstrap; only an observed Stop is idle.
type ClaudeTurnProof struct {
	Epoch             string `json:"epoch"`
	Sequence          uint64 `json:"sequence"`
	State             string `json:"state"`
	NativeInstanceID  string `json:"native_instance_id"`
	BindingGeneration int    `json:"binding_generation"`
}

// turnSessionIdle is the lifecycle event that marks a session sitting at its
// first idle prompt. No Stop ever announces it, so a session that has not yet
// received a message would stay `unknown` and claim nothing.
const turnSessionIdle = "SessionIdle"

// advanceSessionIdle turns startup/resume/clear into an idle boundary, but only
// after an observer has seen the epoch's unknown bootstrap: the server accepts an
// idle proof only on top of a stored epoch, and the observer pins the first
// sequence it sees to unknown. So SessionStart arms (1), the observer's first poll
// sees it (2), and its next poll applies idle; other readers (the receiver's
// readiness probe) neither advance nor consume it. compact can fire inside a running turn and
// never arms, a SessionStart after a turn was observed never arms, and any later
// lifecycle event disarms. Caller holds nativeMu.
func (b *Broker) advanceSessionIdle(h ActivityHook, proof ClaudeTurnProof, instance string, binding int, quiet bool) ClaudeTurnProof {
	switch {
	case h.Event == "SessionStart":
		// Two parallel SessionStart hooks report the same start; keep the first arming.
		armed := b.sessionIdle
		b.sessionIdle = 0
		switch h.Source {
		case "startup", "resume", "clear":
			if quiet {
				b.sessionIdle = max(armed, 1)
			}
		}
	case h.Event != "":
		b.sessionIdle = 0
	case !h.Observer:
	case b.sessionIdle == 1:
		b.sessionIdle = 2
	case b.sessionIdle == 2:
		if proof.State == "unknown" {
			proof = b.updateClaudeTurnProof(h.NativeID, instance, binding, turnSessionIdle)
		}
		if proof.State != "unknown" {
			b.sessionIdle = 0
		}
	}
	return proof
}

func (b *Broker) nativeTurnIdentity() (string, int) {
	b.session.mu.Lock()
	feed := b.session.nativeState
	b.session.mu.Unlock()
	if feed == nil {
		return "", 0
	}
	var view sessionState
	_, _, live := feed.Snapshot(&view)
	if !live || view.NativeControl == nil {
		return "", 0
	}
	var session struct {
		Binding int `json:"binding_generation"`
	}
	if json.Unmarshal(view.Session, &session) != nil {
		return "", 0
	}
	return view.NativeControl.InstanceID, session.Binding
}

// Caller holds nativeMu, also used by synchronous native lifecycle hooks.
func (b *Broker) updateClaudeTurnProof(native, instance string, binding int, event string) ClaudeTurnProof {
	// A native state feed outage reports an empty identity. That is not a new
	// native instance: keep the epoch so a reconnect does not discard the last
	// observed boundary. Only a different non-empty identity starts a new epoch.
	if b.turnProof.Epoch == "" || b.turnProofNativeID != b.nativeID ||
		(instance != "" && b.turnProof.NativeInstanceID != instance) ||
		(binding > 0 && b.turnProof.BindingGeneration != binding) {
		b.turnProof = ClaudeTurnProof{Epoch: newUUID(), Sequence: 1, State: "unknown", NativeInstanceID: instance, BindingGeneration: binding}
		b.turnProofNativeID = b.nativeID
	}
	if instance == "" || binding <= 0 || b.nativeID == "" || (native != "" && native != b.nativeID) {
		out := b.turnProof
		out.State = "unknown"
		return out
	}
	if event != "" {
		b.turnProof.Sequence++
		switch event {
		case "Stop":
			b.turnProof.State = "idle"
		case turnSessionIdle:
			// Never downgrade a turn already observed as active.
			if b.turnProof.State == "unknown" {
				b.turnProof.State = "idle"
			}
		case "UserPromptSubmit", "PreToolUse", "PostToolUse", "PostToolUseFailure", "PermissionRequest", "Elicitation", "ElicitationResult":
			b.turnProof.State = "active"
		default:
			b.turnProof.State = "unknown"
		}
	}
	return b.turnProof
}
func (b *Broker) channelDeliver(w http.ResponseWriter, request *http.Request, raw []byte) {
	var input struct {
		NativeID  string `json:"native_session_id"`
		MessageID string `json:"message_id"`
		Content   string `json:"content"`
		Timing    string `json:"delivery_timing"`
	}
	if json.Unmarshal(raw, &input) != nil || input.MessageID == "" || input.Content == "" ||
		(input.Timing != "immediate" && input.Timing != "after_turn") {
		writeBrokerError(w, 400, "native_delivery_invalid", "Invalid native delivery")
		return
	}
	b.nativeMu.Lock()
	defer b.nativeMu.Unlock()
	instance, binding := b.nativeTurnIdentity()
	proof := b.updateClaudeTurnProof(input.NativeID, instance, binding, "")
	// Claude Code queues channel notifications and presents them in order, so
	// only fresh positive evidence of a running turn defers an after_turn write.
	// Unknown proof (reconnect, observer restart, missed Stop) fails open:
	// requiring a Stop that an idle prompt never produces left sessions deaf.
	evidenceAge := ClaudeActiveStaleAfter
	if !b.hookActivityAt.IsZero() && b.hookActivityNativeID == b.nativeID {
		evidenceAge = time.Since(b.hookActivityAt)
	}
	if b.session.Engine != "claude" || b.pendingNativeID != "" || input.NativeID != b.nativeID ||
		(input.Timing == "after_turn" && ClaudeTurnBusy(&proof, evidenceAge)) {
		writeBrokerError(w, 409, "native_boundary_changed", "Native turn boundary changed before submission")
		return
	}
	// Single-shot callback under the same mutex as UserPromptSubmit/Stop. Never
	// retry a failed transport: it may already have written the channel event.
	body, _ := json.Marshal(map[string]any{"session_id": b.session.ID, "message_id": input.MessageID, "content": input.Content, "native_session_id": input.NativeID, "write_deadline_ms": time.Now().Add(250 * time.Millisecond).UnixMilli()})
	transport := &http.Transport{DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
		return (&net.Dialer{}).DialContext(ctx, "unix", filepath.Join(b.dir, ReceiverOwnerSocketName))
	}}
	defer transport.CloseIdleConnections()
	client := &http.Client{Transport: transport, Timeout: 3 * time.Second}
	ctx, cancel := context.WithTimeout(request.Context(), 3*time.Second)
	defer cancel()
	callback, err := http.NewRequestWithContext(ctx, http.MethodPost, "http://receiver-owner/turn/deliver", bytes.NewReader(body))
	if err != nil {
		writeBrokerError(w, 502, "native_submission_uncertain", "Native submission outcome is unknown")
		return
	}
	callback.Header.Set("Content-Type", "application/json")
	response, err := client.Do(callback)
	if err != nil {
		writeBrokerError(w, 502, "native_submission_uncertain", "Native submission outcome is unknown")
		return
	}
	defer response.Body.Close()
	var receipt struct {
		Delivered bool   `json:"delivered"`
		MessageID string `json:"message_id"`
		Error     struct {
			Code string `json:"code"`
		} `json:"error"`
	}
	encoded, readErr := io.ReadAll(io.LimitReader(response.Body, 4097))
	valid := readErr == nil && len(encoded) <= 4096 && json.Unmarshal(encoded, &receipt) == nil && receipt.MessageID == input.MessageID
	// Only this exact correlated owner receipt proves no write was attempted.
	// A generic rejection or any transport failure remains unknown, never replay.
	if valid && response.StatusCode == http.StatusConflict && receipt.Error.Code == "native_boundary_changed" {
		writeBrokerError(w, 409, "native_boundary_changed", "Native turn boundary changed before submission")
		return
	}
	if !valid || response.StatusCode != http.StatusOK || !receipt.Delivered {
		writeBrokerError(w, 502, "native_submission_uncertain", "Native submission outcome is unknown")
		return
	}
	w.Header().Set("Content-Type", "application/json")
	_ = json.NewEncoder(w).Encode(map[string]any{"delivered": true, "message_id": input.MessageID, "turn_proof": proof})
}

// Kimi uses its own lifecycle event names, with the same metadata-only shape.
func KimiActivity(h ActivityHook) ActivityObservation {
	a := ClaudeActivity(h)
	a.Source = "kimi-hooks"
	switch h.Event {
	case "TurnStarted", "PermissionResult":
		a.State = "working"
		a.WaitReason = nil
	case "StopFailure", "Interrupt", "SessionEnd":
		a.State = "idle"
		a.WaitReason = nil
	}
	return a
}
