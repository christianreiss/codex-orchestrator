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
