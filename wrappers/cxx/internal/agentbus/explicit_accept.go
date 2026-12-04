package agentbus

import (
	"context"
	"errors"
	"fmt"
	"regexp"
	"strings"
)

var acceptUUID = regexp.MustCompile(`^[a-fA-F0-9]{8}-[a-fA-F0-9]{4}-[a-fA-F0-9]{4}-[a-fA-F0-9]{4}-[a-fA-F0-9]{12}$`)

// agentAccept exposes work in this tool response, never through the native
// adapter. Retain both the claim identity and unconfirmed acceptance so a lost
// receipt cannot become a fresh claim or a background native submission.
func agentAccept(ctx context.Context, client *sessionClient, state *channelTracker, args map[string]any) (map[string]any, error) {
	id, claim := strings.ToLower(stringArg(args, "message_id")), strings.ToLower(stringArg(args, "claim_id"))
	if !acceptUUID.MatchString(id) || !acceptUUID.MatchString(claim) {
		return nil, errors.New("message_id and claim_id must be UUIDs; retry with the original pair")
	}
	if state == nil || state.receiver == nil {
		return nil, errors.New("agent_accept requires the ready automatic receiver owner")
	}
	state.acceptMu.Lock()
	defer state.acceptMu.Unlock()
	r := state.receiver
	if r.health()["state"] != "ready" {
		return nil, errors.New("agent_accept receiver_unavailable: automatic receiver is not ready")
	}
	r.mu.Lock()
	generation := r.generation
	r.mu.Unlock()
	if generation == "" {
		return nil, errors.New("agent_accept receiver_unavailable: receiver generation is missing")
	}
	if state.acceptClaims == nil {
		state.acceptClaims = make(map[string]string)
	}
	if original := state.acceptClaims[id]; original != "" && original != claim {
		return nil, errors.New("agent_accept retry must retain the original claim_id")
	}
	pending := state.get(id)
	if pending != nil && (!pending.explicit || pending.claimID != claim) {
		return nil, errors.New("agent_accept cannot replace an existing delivery claim")
	}
	if pending == nil {
		state.acceptClaims[id] = claim
		var out struct {
			Delivery map[string]any        `json:"delivery"`
			Blocked  *explicitClaimBlocker `json:"blocked"`
		}
		if err := client.post(ctx, "deliveries/claim", map[string]any{"message_id": id, "claim_id": claim, "receiver_generation": generation, "wait_seconds": 0}, &out); err != nil {
			return nil, err
		}
		if out.Delivery == nil {
			return nil, errors.New(out.Blocked.message())
		}
		kind := stringArg(out.Delivery, "work_kind")
		if stringArg(out.Delivery, "message_id") != id || (kind != "request" && kind != "task") {
			return nil, errors.New("agent_accept refused unexpected delivery identity or work kind; no work exposed")
		}
		pending = state.trackDelivery(ctx, id, claim, true, true, out.Delivery)
	}
	pending.opMu.Lock()
	defer pending.opMu.Unlock()
	if state.get(id) != pending {
		return nil, errors.New("agent_accept original claim is no longer held")
	}
	if err := state.acknowledge(ctx, id, pending, "accepted", ""); err != nil {
		return nil, fmt.Errorf("agent_accept acceptance unconfirmed; retry the original message_id and claim_id: %w", err)
	}
	pending.mu.Lock()
	pending.admission = nil
	delivery := pending.acceptBody
	pending.mu.Unlock()
	return map[string]any{"status": "accepted", "message_id": id, "claim_id": claim, "delivery": delivery}, nil
}

const notClaimable = "agent_accept target is not currently claimable; retry the same message_id and claim_id"

// explicitClaimBlocker is the server's reason an explicit claim found nothing
// (feedback c7efe03e). Servers before it send none; then the generic text stays.
type explicitClaimBlocker struct {
	Code              string `json:"code"`
	Until             string `json:"until"`
	Status            string `json:"status"`
	Kind              string `json:"kind"`
	HeldByThisSession bool   `json:"held_by_this_session"`
	Blocking          *struct {
		MessageID         string `json:"message_id"`
		Kind              string `json:"kind"`
		Work              bool   `json:"work"`
		Status            string `json:"status"`
		DeliveryClass     string `json:"delivery_class"`
		HeldByThisSession bool   `json:"held_by_this_session"`
	} `json:"blocking"`
}

// message renders one actionable step. Only blockers that clear without a new
// claim say to retry the same message_id and claim_id.
func (b *explicitClaimBlocker) message() string {
	if b == nil {
		return notClaimable
	}
	const retry = "then retry the same message_id and claim_id"
	other := b.Blocking
	switch b.Code {
	case "held_delivery":
		if other == nil {
			break
		}
		switch {
		case other.Work && other.HeldByThisSession:
			return fmt.Sprintf("agent_accept blocked: work %s (%s, %s) is still held by this session and only one work item runs at a time; finish it with agent_task_result, %s", other.MessageID, other.Kind, other.Status, retry)
		case other.HeldByThisSession:
			return fmt.Sprintf("agent_accept blocked: delivery %s (%s, %s) is still held by this receiver; call agent_listen once to release it, %s", other.MessageID, other.Kind, other.DeliveryClass, retry)
		default:
			return fmt.Sprintf("agent_accept blocked: delivery %s (%s, %s) is held by another session of this agent; retry the same message_id and claim_id after it ends", other.MessageID, other.Kind, other.Status)
		}
	case "earlier_work":
		if other == nil {
			break
		}
		return fmt.Sprintf("agent_accept blocked: earlier queued work %s (%s) comes first; accept or receive it first, %s", other.MessageID, other.Kind, retry)
	case "earlier_delivery":
		if other == nil {
			break
		}
		return fmt.Sprintf("agent_accept blocked: earlier queued delivery %s (%s) must be presented first; let the receiver deliver it (agent_listen), %s", other.MessageID, other.Kind, retry)
	case "already_accepted":
		return "agent_accept: this claim_id is already accepted by this session; the work is yours, finish it with agent_task_result"
	case "retry_backoff":
		return fmt.Sprintf("agent_accept blocked: the target is in delivery backoff until %s; %s", b.Until, strings.TrimPrefix(retry, "then "))
	case "reboot_handoff_armed":
		return "agent_accept blocked: a planned reboot handoff is armed for this agent; retry the same message_id and claim_id after it resolves"
	case "quota_wait":
		return fmt.Sprintf("agent_accept blocked: quota emulation holds this work until %s; the receiver presents it after that, no agent_accept needed", b.Until)
	case "fresh_start_waiting_idle":
		return "agent_accept refused: this work waits for its approved fresh start of an idle agent and cannot be adopted by a running session"
	case "adapter_upgrade_required":
		return "agent_accept refused: this work needs a newer receiver (execution contract 2); update cxx and restart this session, it is then presented without agent_accept"
	case "delivery_timing_unsupported":
		return "agent_accept refused: this receiver does not support immediate delivery timing; update cxx"
	case "not_found":
		return "agent_accept refused: message_id is not a message addressed to this agent"
	case "not_queued":
		if b.HeldByThisSession {
			return fmt.Sprintf("agent_accept refused: the target is already %s by this session under another claim; use that delivery", b.Status)
		}
		return fmt.Sprintf("agent_accept refused: the target is no longer queued (status %s); nothing to accept", b.Status)
	case "expired":
		return "agent_accept refused: the target expired before acceptance; ask the sender to resend"
	case "canceled":
		return "agent_accept refused: the sender canceled the target"
	case "connector_authority_revoked":
		return "agent_accept refused: the connector authority behind this work was revoked"
	case "ineligible_kind":
		return fmt.Sprintf("agent_accept refused: only request and task messages can be adopted, this is %s", b.Kind)
	}
	return notClaimable
}
