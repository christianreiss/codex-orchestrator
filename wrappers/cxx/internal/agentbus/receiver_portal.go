package agentbus

import (
	"context"
	"errors"
	"net/http"
	"os"
	"reflect"
	"strings"
	"time"

	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/agentportal"
)

func (r *autoReceiver) coordinationEnabled() bool {
	if r == nil {
		return false
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.queueDeliveryV1
}

func (r *autoReceiver) deliver(id, content string) error {
	// Delivery can run concurrently while connection() sets
	// and clears the queue on reconnect, so the read has to be locked.
	r.mu.Lock()
	queue := r.queue
	r.mu.Unlock()
	if queue != nil {
		return queue.send(id, content)
	}
	if engine := os.Getenv("CXX_AGENT_PORTAL_ENGINE"); engine == "codex" || engine == "grok" || engine == "kimi" {
		return errors.New(engine + " native queue is disconnected")
	}
	return r.output.send(map[string]any{"jsonrpc": "2.0", "method": "notifications/claude/channel", "params": map[string]any{"content": content, "meta": map[string]string{"message_id": id}}})
}

// deliverPortalAnswer inserts the Portal answer to the agent's own question,
// claimed during a busy turn, through the native immediate path. It counts as
// an insertion into this busy spell. A turn that ended before the write gets the
// answer the ordinary way, as it would have at the boundary.
func (r *autoReceiver) deliverPortalAnswer(id, content string) error {
	r.mu.Lock()
	r.immediateUsed, r.immediateAt = true, time.Now()
	r.mu.Unlock()
	if r.nativeIdle() {
		return r.deliver(id, content)
	}
	_, err := r.deliverImmediate(id, content)
	if errors.Is(err, errNoActiveTurn) {
		return r.deliver(id, content)
	}
	return err
}

func (r *autoReceiver) portalAccept(ctx context.Context, d map[string]any) error {
	id := stringArg(d, "message_id")
	body := map[string]any{"session_id": r.client.id, "lease_owner": stringArg(d, "lease_owner"), "outcome": "accepted", "upstream_id": id}
	var out map[string]any
	ack := func() error {
		return doJSON(ctx, r.client.http, "http://agent-messaging.local", http.MethodPost, "/host/agent-commands/"+id+"/ack", body, nil, &out)
	}
	if err := ack(); err != nil {
		if err := ack(); err != nil {
			return err
		}
	}
	if stringArg(out, "status") != "accepted" {
		return errors.New("Portal acceptance was not confirmed")
	}
	// Acceptance sets active_turn_id atomically. A second heartbeat must not
	// strand an accepted instruction before it reaches the native conversation.
	return nil
}

// portalUndelivered gives up an instruction the model never received, so the
// session takes the next message. The server shows an accepted one as not
// delivered and never repeats it; one whose acceptance it did not see returns
// to its queue.
func (r *autoReceiver) portalUndelivered(ctx context.Context, d map[string]any, cause error) {
	id := stringArg(d, "message_id")
	r.mu.Lock()
	r.pendingPortal = nil
	r.mu.Unlock()
	if receiptRefused(cause) {
		return // the claim was already gone
	}
	body := map[string]any{"session_id": r.client.id, "lease_owner": stringArg(d, "lease_owner"), "outcome": "undelivered", "error": sanitizedError(cause)}
	send := func(ctx context.Context) error {
		return doJSON(ctx, r.client.http, "http://agent-messaging.local", http.MethodPost, "/host/agent-commands/"+id+"/ack", body, nil, nil)
	}
	if err := send(ctx); err != nil {
		repeatReceipt(ctx, id, "undelivered", err, send)
	}
}

// Model-authored receipt. Transport acceptance alone never calls this method.
func (r *autoReceiver) reportStatus(ctx context.Context, args map[string]any) (map[string]any, error) {
	r.portalReplyMu.Lock()
	defer r.portalReplyMu.Unlock()
	id, status := stringArg(args, "message_id"), stringArg(args, "status")
	kind := map[string]string{"read": "message_read", "working": "message_processing"}[status]
	if kind == "" {
		return nil, errors.New("status must be read or working")
	}
	r.mu.Lock()
	owned := r.pendingPortal != nil && stringArg(r.pendingPortal, "message_id") == id
	answered := r.answeredPortalLocked(id)
	r.mu.Unlock()
	if !owned {
		return nil, portalNotPendingError(id, answered)
	}
	body := map[string]any{"client_event_id": "status:" + status + ":" + id, "type": kind, "payload": map[string]any{"message_id": id}}
	var out map[string]any
	err := r.client.sessionPost(ctx, "events", body, &out)
	return out, err
}

func (r *autoReceiver) reply(ctx context.Context, args map[string]any) (map[string]any, error) {
	r.portalReplyMu.Lock()
	defer r.portalReplyMu.Unlock()
	id, content := stringArg(args, "message_id"), stringArg(args, "content")
	if strings.TrimSpace(content) == "" && args["attachments"] == nil {
		return nil, errors.New("content or attachments is required")
	}
	payload := map[string]any{"text": content, "message_id": id}
	copyOptional(args, payload, "attachments", "reply_to", "severity", "notice_id", "important")
	if summary := agentportal.CompactSummary(stringArg(args, "summary")); summary != "" {
		payload["summary"] = summary
	}
	body := map[string]any{"client_event_id": "receiver:" + id, "type": "assistant_message", "payload": payload}
	r.mu.Lock()
	pending := r.pendingPortal
	answered := r.answeredPortalLocked(id)
	r.mu.Unlock()
	if pending == nil || stringArg(pending, "message_id") != id {
		if answered != nil && reflect.DeepEqual(answered.body, body) {
			return answered.receipt, nil
		}
		return nil, portalNotPendingError(id, answered)
	}
	r.mu.Lock()
	if r.portalReplyBody != nil && !reflect.DeepEqual(r.portalReplyBody, body) {
		r.mu.Unlock()
		return nil, errors.New("a Portal reply receipt is still pending; retry agent_receiver_reply with the original content and summary")
	}
	r.portalReplyBody = body
	r.mu.Unlock()
	var out map[string]any
	if err := r.client.sessionPost(ctx, "events", body, &out); err != nil {
		if definiteRejection(err) {
			r.mu.Lock()
			r.portalReplyBody = nil
			r.mu.Unlock()
		}
		return nil, err
	}
	if err := r.client.sessionPost(ctx, "heartbeat", map[string]any{"active_turn_id": ""}, nil); err != nil {
		return nil, err
	}
	r.mu.Lock()
	r.pendingPortal = nil
	r.portalReplyBody = nil
	r.rememberAnsweredPortal(id, body, out)
	r.mu.Unlock()
	return out, nil
}
