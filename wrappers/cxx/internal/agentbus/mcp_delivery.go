package agentbus

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"reflect"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/agentportal"
)

type channelPending struct {
	explicit       bool // exposed only through agent_accept; never native submission
	acceptBody     map[string]any
	mu             sync.Mutex
	opMu           sync.Mutex // serialize reply/result/listen without blocking lease renewal
	completionBody map[string]any
	replyBody      map[string]any
	immediate      bool
	nativeTurn     string
	admission      map[string]any // unexposed automatic delivery awaiting acceptance confirmation
	claimID        string
	workKind       string
	conferenceID   string
	sender         string
	nativeAt       time.Time // submitted to a native queue or Claude channel
	replyClientID  string
	cancel         context.CancelFunc
}

func (p *channelPending) setCompletion(body map[string]any) error {
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.admission != nil {
		return errors.New("delivery acceptance is still pending; no work has been exposed")
	}
	if p.replyBody != nil || (p.completionBody != nil && !reflect.DeepEqual(p.completionBody, body)) {
		return errors.New("a result receipt is still pending; retry the original tool arguments or call agent_listen to confirm it")
	}
	p.completionBody = body
	return nil
}

func (p *channelPending) setReply(body map[string]any) error {
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.admission != nil {
		return errors.New("delivery acceptance is still pending; no work has been exposed")
	}
	if p.completionBody != nil || (p.replyBody != nil && !reflect.DeepEqual(p.replyBody, body)) {
		return errors.New("a reply receipt is still pending; retry the original tool arguments or call agent_listen to confirm it")
	}
	p.replyBody = body
	return nil
}

// definiteRejection reports a refusal after which the server stored nothing
// under the request's idempotency key: validation (400, 422) and a missing
// referenced object (404, such as a related_work_id that does not belong to
// the recipient). The server checks a prior receipt for the same
// client_message_id before it reports such an error, so a corrected payload
// under the same id cannot conflict. A canceled conversation is as final: it
// takes no reply any more. Other conflicts (409), 5xx and transport failures
// stay ambiguous.
func definiteRejection(err error) bool {
	var apiErr *APIError
	return errors.As(err, &apiErr) && (apiErr.Status == 400 || apiErr.Status == 404 || apiErr.Status == 422 ||
		apiErr.Code == "agent_messaging_conversation_canceled")
}

// suppressedReply reports a reply the server accepted without delivering it:
// the conversation was canceled while the work ran, so only the outcome was
// recorded. A success here would read as "the peer has my answer".
func suppressedReply(out map[string]any) error {
	why := stringArg(out, "delivery_suppressed")
	if why == "" {
		return nil
	}
	note := stringArg(out, "delivery_note")
	if note == "" { // a server that does not say who canceled and why
		note = "The conversation was canceled while you worked. Your reply was not stored and not delivered; only the task outcome is recorded with the request. Do not send it again and do not continue this work. Read the reason with agent_wait (this conversation_id, seconds 0); to reach the peer, use agent_send without conversation_id."
	}
	return fmt.Errorf("%s: %s", why, note)
}

// A definite rejection lets the caller correct its payload. Ambiguous
// failures retain the exact body until its receipt is recovered. A 404 on a
// result ack names a lost claim rather than a correctable payload, so the
// result stays pinned and agent_listen still reports its rejection.
func (p *channelPending) clearRejectedBody(err error) {
	if !definiteRejection(err) {
		return
	}
	var apiErr *APIError
	p.mu.Lock()
	p.replyBody = nil
	if !errors.As(err, &apiErr) || apiErr.Status != 404 {
		p.completionBody = nil
	}
	p.mu.Unlock()
}

func (p *channelPending) completion() map[string]any {
	p.mu.Lock()
	defer p.mu.Unlock()
	return p.completionBody
}

func (p *channelPending) reply() map[string]any { p.mu.Lock(); defer p.mu.Unlock(); return p.replyBody }

// channelTracker ties an unacknowledged delivery to the lease that produced it.
//
// It serves both receive lanes. For the Claude Channel pump a notification is
// only acceptance; the delivery completes after the model stores a correlated
// agent_reply. Manual informational deliveries stay leased until agent_reply
// or the next agent_listen; work is durably accepted before exposure. Renewal
// keeps the lease alive while the model thinks beyond the 60s lease.
type channelTracker struct {
	acceptMu       sync.Mutex
	acceptClaims   map[string]string
	rebootMu       sync.Mutex
	rebootRestored bool
	receiver       *autoReceiver
	owner          *receiverOwner
	client         *sessionClient
	mu             sync.Mutex
	items          map[string]*channelPending
	// listenBound records that this process has bound receive_capable for the
	// listen lane, so the exit restore knows to undo it.
	listenBound bool
	// finished remembers the outcome stored for work this process already
	// finished, so a follow-up agent_task_result can name it instead of
	// claiming the delivery was never held (feedback 706ceff7). Bounded.
	finished      map[string]finishedWork
	finishedOrder []string
	// renewEvery overrides deliveryRenewEvery in tests.
	renewEvery time.Duration
}

type finishedWork struct {
	sent     *taskResult    // the body this process stored, nil for none (unknown)
	recorded map[string]any // the server's task_result echo, when it returned one
	by       string
}

const finishedWorkMemo = 64

func (t *channelTracker) rememberFinished(messageID, by string, sent any, out map[string]any) {
	if t == nil || messageID == "" {
		return
	}
	entry := finishedWork{by: by}
	if sent != nil {
		entry.sent = decodeTaskResult(sent)
	}
	if recorded, ok := out["task_result"].(map[string]any); ok {
		entry.recorded = recorded
	}
	t.mu.Lock()
	defer t.mu.Unlock()
	if t.finished == nil {
		t.finished = make(map[string]finishedWork)
	}
	if _, ok := t.finished[messageID]; !ok {
		t.finishedOrder = append(t.finishedOrder, messageID)
	}
	t.finished[messageID] = entry
	for len(t.finishedOrder) > finishedWorkMemo {
		delete(t.finished, t.finishedOrder[0])
		t.finishedOrder = t.finishedOrder[1:]
	}
}

func (t *channelTracker) finishedResult(messageID string) (finishedWork, bool) {
	if t == nil {
		return finishedWork{}, false
	}
	t.mu.Lock()
	defer t.mu.Unlock()
	entry, ok := t.finished[messageID]
	return entry, ok
}

func decodeTaskResult(raw any) *taskResult {
	data, err := json.Marshal(raw)
	if err != nil {
		return nil
	}
	var r taskResult
	if json.Unmarshal(data, &r) != nil {
		return nil
	}
	r.Summary = strings.TrimSpace(r.Summary)
	for i := range r.Evidence {
		r.Evidence[i].Description = strings.TrimSpace(r.Evidence[i].Description)
		r.Evidence[i].Reference = strings.TrimSpace(r.Evidence[i].Reference)
	}
	return &r
}

// alreadyFinished answers agent_task_result for work this process finished
// earlier. The same result is an idempotent retry; any other result cannot
// replace the stored one, which the server would refuse as well.
func alreadyFinished(messageID string, entry finishedWork, requested any) (map[string]any, error) {
	stored := entry.sent
	if stored == nil {
		stored = unknownResult()
	}
	recorded := entry.recorded
	if recorded == nil {
		recorded = map[string]any{"message_id": messageID, "status": stored.Status, "summary": stored.Summary}
	}
	if want := decodeTaskResult(requested); want == nil || !reflect.DeepEqual(want, stored) {
		return nil, fmt.Errorf("agent_task_result_conflict: %s already finished this work with outcome %q; a different result cannot replace it. Send any correction to the requester with agent_send in the same conversation, naming message %s", entry.by, stored.Status, messageID)
	}
	return map[string]any{
		"already_recorded": true,
		"recorded_by":      entry.by,
		"task_result":      recorded,
		"message":          "This outcome was already stored by " + entry.by + "; nothing was sent again.",
	}, nil
}

func newChannelTracker(client *sessionClient) *channelTracker {
	t := &channelTracker{client: client, items: make(map[string]*channelPending)}
	if os.Getenv("CXX_REBOOT_REQUEST_ID") != "" {
		// Headless continuation needs the original Portal receipt ownership,
		// but has no automatic delivery transport to advertise as ready.
		t.receiver = &autoReceiver{client: client, tracker: t}
	}
	return t
}

func (t *channelTracker) track(parent context.Context, messageID, claimID string, delivery ...map[string]any) *channelPending {
	return t.trackDelivery(parent, messageID, claimID, false, false, delivery...)
}

func (t *channelTracker) trackAdmission(parent context.Context, messageID, claimID string, delivery map[string]any) *channelPending {
	return t.trackDelivery(parent, messageID, claimID, true, false, delivery)
}

func (t *channelTracker) trackDelivery(parent context.Context, messageID, claimID string, unexposed, explicit bool, delivery ...map[string]any) *channelPending {
	ctx, cancel := context.WithCancel(parent)
	pending := &channelPending{explicit: explicit, claimID: claimID, replyClientID: newUUID(), cancel: cancel}
	if unexposed && len(delivery) > 0 {
		pending.admission = delivery[0]
		if explicit {
			pending.acceptBody = delivery[0]
		}
	}
	if len(delivery) > 0 {
		pending.immediate = immediateInformation(delivery[0])
		pending.workKind = stringArg(delivery[0], "work_kind")
		if sender, ok := delivery[0]["sender"].(map[string]any); ok {
			pending.sender = stringArg(sender, "name")
			if pending.sender == "" {
				pending.sender = stringArg(sender, "address")
			}
		}
		if pending.workKind == "" {
			// Accepted legacy work can lack v2 metadata; conference controls
			// must not finish those tasks either.
			switch kind := stringArg(delivery[0], "kind"); kind {
			case "task", "request", "schedule":
				pending.workKind = kind
			}
		}
		// Conference controls release only the informational message they answer.
		// TASK reports remain owned until an explicit result/reply or listen.
		header := strings.Fields(strings.SplitN(stringArg(delivery[0], "content"), "\n", 2)[0])
		if len(header) >= 3 && header[0] == "CONF/1" {
			for _, field := range header[2:] {
				if strings.HasPrefix(field, "conference=") {
					pending.conferenceID = strings.TrimPrefix(field, "conference=")
					break
				}
			}
		}
	}
	t.mu.Lock()
	if previous := t.items[messageID]; previous != nil {
		previous.cancel()
	}
	t.items[messageID] = pending
	t.mu.Unlock()
	t.mu.Lock()
	receiver := t.receiver
	t.mu.Unlock()
	connectionOwned := false
	if receiver != nil {
		receiver.mu.Lock()
		connectionOwned = receiver.connectionOwned
		receiver.mu.Unlock()
	}
	if connectionOwned {
		return pending
	}
	go func() {
		ticker := time.NewTicker(paceOr(t.renewEvery, deliveryRenewEvery))
		defer ticker.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case <-ticker.C:
				var ignored map[string]any
				if err := t.client.post(ctx, "deliveries/"+messageID+"/renew", map[string]any{"claim_id": claimID}, &ignored); err != nil {
					definitive := definitiveChannelRenewalError(err)
					if pending.admissionPending() {
						definitive = definitiveAdmissionError(err)
					}
					if definitive {
						// A committed result stops being renewable. If its response
						// was lost, retain correlation for the idempotent storage retry.
						pending.opMu.Lock()
						pending.mu.Lock()
						storing := pending.completionBody != nil || pending.replyBody != nil
						pending.mu.Unlock()
						if !storing {
							t.drop(messageID, pending)
						}
						pending.opMu.Unlock()
						return
					}
					// A transient transport or control-plane failure must not erase
					// the reply correlation. Retry until the server definitively says
					// the lease is gone or this MCP process exits.
					continue
				}
			}
		}
	}()
	return pending
}

func (t *channelTracker) get(messageID string) *channelPending {
	if t == nil {
		return nil
	}
	t.mu.Lock()
	defer t.mu.Unlock()
	return t.items[messageID]
}

func (t *channelTracker) drop(messageID string, expected *channelPending) {
	if t == nil || expected == nil {
		return
	}
	t.mu.Lock()
	if t.items[messageID] == expected {
		delete(t.items, messageID)
		expected.cancel()
	}
	t.mu.Unlock()
}

// completeOutstanding finishes every releasable delivery this process holds.
//
// Required before claiming again, not politeness: the server hands out at most
// one in-flight delivery per address, and a fresh claim_id gets no replay match,
// so a second agent_listen would return empty until the previous lease expired.
// Calling listen therefore means "I am done with the previous message" -- which
// is also how a model declines to answer one.
//
// Accepted work is the exception. Completing it here, without a body, stores an
// "unknown" outcome and ends the claim while the work may still be running --
// seen live on 2026-10-14, when a coordinator waiting on its own subagents
// answered a turn-end ring with agent_listen and its 20-host maintenance request
// became completed/unknown mid-flight. Work therefore stays held until
// agent_task_result or agent_reply carries its result; only a result whose
// storage receipt is still uncertain is retried here.
func (t *channelTracker) completeOutstanding(ctx context.Context) error {
	return t.completeMatching(ctx, releasableByListen)
}

func releasableByListen(p *channelPending) bool {
	return !p.admissionPending() && (p.workKind == "" || p.completion() != nil || p.reply() != nil)
}

// heldWork lists accepted work that listen must not release.
func (t *channelTracker) heldWork() []heldDelivery {
	if t == nil {
		return nil
	}
	t.mu.Lock()
	defer t.mu.Unlock()
	var held []heldDelivery
	for id, p := range t.items {
		if !releasableByListen(p) {
			held = append(held, heldDelivery{MessageID: id, Kind: "work", Sender: p.sender})
		}
	}
	sort.Slice(held, func(i, j int) bool { return held[i].MessageID < held[j].MessageID })
	return held
}

// workHeldResult answers agent_listen while accepted work is still owned. The
// server leases one delivery per address, so nothing else can arrive until the
// work's result is stored; saying so beats a silent "automatic" or timeout.
func workHeldResult(held []heldDelivery, receiver map[string]any) map[string]any {
	ids := make([]string, 0, len(held))
	for _, h := range held {
		ids = append(ids, h.MessageID)
	}
	out := map[string]any{
		"status":    "work_held",
		"held_work": ids,
		"message":   "You still hold accepted work (" + strings.Join(ids, ", ") + "). agent_listen does not finish work: report its outcome with agent_task_result (or agent_reply with task_result) when it is actually done. Until then no other message, wake or call can be delivered to this session, and no call keeps the work held and reopens reception: a progress reply (agent_reply without task_result) keeps it held. To hear from a peer meanwhile, read without acknowledging: agent_message_get with a message_id a ring lists, or agent_wait with the conversation_id of a conversation you already know (a peer's new message can open another one). A message read that way is still delivered later. If the work is still running, for example in subagents, carry on and report when it finishes; never report success early.",
	}
	if receiver != nil {
		out["receiver"] = receiver
	}
	return out
}

func (t *channelTracker) completeConference(ctx context.Context, conferenceID string) error {
	return t.completeMatching(ctx, func(p *channelPending) bool {
		return conferenceID != "" && p.conferenceID == conferenceID && p.workKind == ""
	})
}

func (t *channelTracker) completeMatching(ctx context.Context, matches func(*channelPending) bool) error {
	if t == nil {
		return nil
	}
	t.mu.Lock()
	outstanding := make(map[string]*channelPending, len(t.items))
	for messageID, pending := range t.items {
		if matches(pending) {
			outstanding[messageID] = pending
		}
	}
	t.mu.Unlock()
	for messageID, pending := range outstanding {
		if err := t.completePending(ctx, messageID, pending); err != nil {
			return err
		}
	}
	return nil
}

func (t *channelTracker) completePending(ctx context.Context, messageID string, pending *channelPending) error {
	pending.opMu.Lock()
	defer pending.opMu.Unlock()
	return t.completePendingHeld(ctx, messageID, pending)
}

// completePendingHeld is completePending for a caller that holds pending.opMu.
func (t *channelTracker) completePendingHeld(ctx context.Context, messageID string, pending *channelPending) error {
	if t.get(messageID) != pending {
		return nil
	}
	if pending.admissionPending() {
		return errors.New("delivery acceptance is still pending; no work has been exposed")
	}
	if pending.reply() != nil {
		var out map[string]any
		if err := t.client.post(ctx, "reply", pending.reply(), &out); err != nil {
			var apiErr *APIError
			if errors.As(err, &apiErr) && (apiErr.Status == 400 || apiErr.Status == 403 || apiErr.Status == 404 || apiErr.Status == 409 || apiErr.Status == 422) {
				t.drop(messageID, pending)
			}
			return fmt.Errorf("reply storage pending; retry agent_listen: %w", err)
		}
		if err := suppressedReply(out); err != nil {
			t.drop(messageID, pending)
			return err
		}
	}
	if err := t.acknowledge(ctx, messageID, pending, "completed", ""); err != nil {
		var apiErr *APIError
		if !errors.As(err, &apiErr) || (apiErr.Status != 403 && apiErr.Status != 404 && apiErr.Status != 409) {
			pending.clearRejectedBody(err)
			return fmt.Errorf("delivery completion pending; retry agent_listen: %w", err)
		}
		if pending.completion() != nil {
			t.drop(messageID, pending)
			return fmt.Errorf("task result storage was rejected; inspect agent_message_get before reporting an outcome: %w", err)
		}
	}
	t.drop(messageID, pending)
	return nil
}

// ensureListenBind refreshes the receive heartbeat before every claim.
//
// The 45s freshness window is enforced inside the server's claimDelivery, not at
// bind time, so binding once and looping fails on the second claim. The matching
// `receive_capable:false` restore happens once on process exit -- flapping it per
// call would drive the address to `offline` between listens and make it blink out
// of agent_list mid-call.
func (t *channelTracker) ensureListenBind(ctx context.Context) error {
	protocol := "cxx-agent-listen-v1"
	if os.Getenv("CXX_AGENT_PORTAL_ENGINE") == "kimi" {
		protocol = "kimi-hooks-v1"
	}
	body := map[string]any{"receive_capable": true, "adapter_protocol": protocol, "adapter_capabilities": agentportal.ListenCapabilities()}
	var ignored map[string]any
	if err := t.client.post(ctx, "bind", body, &ignored); err != nil {
		return err
	}
	t.mu.Lock()
	t.listenBound = true
	t.mu.Unlock()
	return nil
}

func (t *channelTracker) listenWasBound() bool {
	if t == nil {
		return false
	}
	t.mu.Lock()
	defer t.mu.Unlock()
	return t.listenBound
}

func (t *channelTracker) acknowledge(ctx context.Context, messageID string, pending *channelPending, outcome, code string) error {
	body := map[string]any{"claim_id": pending.claimID, "outcome": outcome}
	if outcome == "completed" && pending.completion() != nil {
		body = pending.completion()
	}
	if code != "" {
		body["error_code"] = code
	}
	var ignored map[string]any
	err := t.client.post(ctx, "deliveries/"+messageID+"/ack", body, &ignored)
	if err != nil && outcome == "accepted" {
		err = t.client.post(ctx, "deliveries/"+messageID+"/ack", body, &ignored)
	}
	if err != nil {
		return err
	}
	if outcome == "accepted" {
		message, _ := ignored["message"].(map[string]any)
		if stringArg(message, "status") != "accepted" {
			return &APIError{Status: 409, Code: "agent_messaging_acceptance_unconfirmed", Message: "Delivery acceptance returned a non-accepted receipt"}
		}
	}
	return nil
}

func resultClaim(args map[string]any, pending *channelPending) (string, error) {
	claim := stringArg(args, "claim_id")
	if _, supplied := args["claim_id"]; supplied && !publicationUUIDPattern.MatchString(claim) {
		return "", errors.New("claim_id must be the original delivery UUID")
	}
	if pending != nil {
		if claim != "" && claim != pending.claimID {
			return "", errors.New("claim_id does not match this delivery")
		}
		return pending.claimID, nil
	}
	return claim, nil
}

func definitiveChannelRenewalError(err error) bool {
	var apiErr *APIError
	if !errors.As(err, &apiErr) {
		return false
	}
	// Authorization loss, a missing delivery, and claim/binding conflicts cannot
	// be repaired by renewing this claim. Keep transport/5xx/429 failures retryable.
	if apiErr.Status == 401 || apiErr.Status == 403 || apiErr.Status == 404 || apiErr.Status == 409 || apiErr.Status == 410 {
		return true
	}
	switch apiErr.Code {
	// agent_messaging_insecure_window_closed belongs with the definitive codes:
	// the host lost authorization mid-delivery, so renewing on a ticker cannot
	// recover the lease — only an operator reopening the window can.
	case "agent_messaging_lease_lost", "agent_messaging_message_expired", "agent_messaging_conversation_canceled", "agent_messaging_disabled", "agent_messaging_insecure_window_closed", "agent_session_finished":
		return true
	default:
		return false
	}
}
