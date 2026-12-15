package agentbus

import (
	"context"
	"fmt"
	"os"
	"time"

	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/backoff"
)

// trackerSettleFor bounds the repetition of one receipt in this process. The
// end of the session settles whatever is still open then on the server.
const trackerSettleFor = 30 * time.Minute

// settleAmbiguous gives up a delivery whose outcome this process cannot know.
// The delivery leaves the tracker at once. Its receipt is repeated in the
// background until the server took or refused it: while the session lives, an
// accepted message without a receipt keeps its address occupied.
func (t *channelTracker) settleAmbiguous(ctx context.Context, messageID string, pending *channelPending, code string) {
	send := func(ctx context.Context) error { return t.acknowledge(ctx, messageID, pending, "ambiguous", code) }
	err := send(ctx)
	t.drop(messageID, pending)
	if err != nil {
		repeatReceipt(ctx, messageID, code, err, send)
	}
}

// endForSessionChange ends a delivery whose native conversation was replaced
// (/new, /clear, /resume). Without a stored body its outcome is unknown and it
// is settled ambiguous. A reply or task result the model already gave, but the
// server has not stored yet, is not lost to that: it is sent again, in the
// background after a failure, until the server stores or refuses it; only
// past trackerSettleFor, or once a refusal cleared the body, is the delivery
// settled ambiguous. The caller holds pending.opMu.
func (t *channelTracker) endForSessionChange(ctx context.Context, messageID string, pending *channelPending) {
	const code = "native_session_changed"
	stored := func() bool { return pending.reply() != nil || pending.completion() != nil }
	if !stored() {
		t.settleAmbiguous(ctx, messageID, pending, code)
		return
	}
	err := t.completePendingHeld(ctx, messageID, pending)
	if err == nil || t.get(messageID) != pending {
		return
	}
	ctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), trackerSettleFor)
	go func() {
		defer cancel()
		retry := backoff.New(receiptRetryFirst, receiptRetryMax)
		for stored() && waitContext(ctx, retry.Next(retryHint(err))) {
			if err = t.completePending(ctx, messageID, pending); err == nil || t.get(messageID) != pending {
				return
			}
		}
		pending.opMu.Lock()
		defer pending.opMu.Unlock()
		if t.get(messageID) == pending {
			t.settleAmbiguous(context.WithoutCancel(ctx), messageID, pending, code)
		}
	}()
}

// repeatReceipt sends a receipt again in the background after its first attempt
// failed with err. It logs the receipt that finally could not be stored.
func repeatReceipt(ctx context.Context, messageID, code string, err error, send func(context.Context) error) {
	report := func(err error) {
		fmt.Fprintf(os.Stderr, "agent messaging receipt (%s) for message %s was not stored: %s\n", code, messageID, sanitizedError(err))
	}
	if receiptRefused(err) {
		report(err)
		return
	}
	ctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), trackerSettleFor)
	go func() {
		defer cancel()
		retry := backoff.New(receiptRetryFirst, receiptRetryMax)
		for waitContext(ctx, retry.Next(retryHint(err))) {
			if err = send(ctx); err == nil {
				return
			}
			if receiptRefused(err) {
				break
			}
		}
		report(err)
	}()
}
