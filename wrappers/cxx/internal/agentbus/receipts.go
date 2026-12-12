package agentbus

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"time"

	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/backoff"
)

// A finished delivery is reported exactly once, whatever happens to the
// connection or to this process. The report is written before the first
// attempt and repeated with the same identity until the server took or refused
// it. The native work behind it never runs again for a lost answer.

const (
	receiptMaxAge   = 7 * 24 * time.Hour
	receiptMaxCount = 256
)

var receiptRetryFirst, receiptRetryMax = time.Second, 30 * time.Second

// relayReceipt is one terminal report. Body holds its identity: the claim, and
// for a reply the client message ID. It can hold the model's answer, so the
// file is private to the user and removed with the server's final word.
type relayReceipt struct {
	Version   int             `json:"version"`
	RelayID   string          `json:"relay_id"`
	MessageID string          `json:"message_id"`
	ClaimID   string          `json:"claim_id"`
	Kind      string          `json:"kind"` // "reply" or "ack"
	Body      json.RawMessage `json:"body"`
	CreatedAt time.Time       `json:"created_at"`

	path string
}

// receiptDir is ~/.cxx/receipts/<server>/deliveries, beside the watchdog
// observations of the same server.
func receiptDir(base string) (string, error) {
	home, err := os.UserHomeDir()
	if err != nil {
		return "", err
	}
	digest := sha256.Sum256([]byte(strings.TrimRight(base, "/")))
	return filepath.Join(home, ".cxx", "receipts", hex.EncodeToString(digest[:16]), "deliveries"), nil
}

func (c *relayClient) logf(format string, args ...any) {
	out := c.stderr
	if out == nil {
		out = io.Writer(os.Stderr)
	}
	fmt.Fprintf(out, format+"\n", args...)
}

// report delivers the terminal report of one delivery. The native run is over
// by then, so the report outlives the worker's context for a moment, the way
// stop() does; what is still open after that stays on disk for the next
// connection of this relay.
func (c *relayClient) report(ctx context.Context, delivery *relayDelivery, kind string, body map[string]any) error {
	raw, err := json.Marshal(body)
	if err != nil {
		return err
	}
	receipt := &relayReceipt{Version: 1, RelayID: c.id, MessageID: delivery.MessageID, ClaimID: delivery.ClaimID, Kind: kind, Body: raw, CreatedAt: time.Now().UTC()}
	// "retry" returns work that never started; the server does that by itself
	// once this relay is gone.
	if body["outcome"] != "retry" {
		if err := c.saveReceipt(receipt); err != nil {
			c.logf("agent messaging receipt for message %s is not on disk and would not survive a restart: %v", receipt.MessageID, err)
		}
	}
	sendCtx, cancel := context.WithCancel(context.WithoutCancel(ctx))
	defer cancel()
	defer context.AfterFunc(ctx, func() { time.AfterFunc(terminalAckGrace, cancel) })()
	defer c.keepLease(sendCtx, delivery)()
	return c.sendReceipt(sendCtx, receipt)
}

// sendReceipt repeats the report until the server answered it for good or ctx
// ends.
func (c *relayClient) sendReceipt(ctx context.Context, receipt *relayReceipt) error {
	retry := backoff.New(receiptRetryFirst, receiptRetryMax)
	for {
		settled, err := c.tryReceipt(ctx, receipt)
		if settled {
			return err
		}
		if credentialSpent(err) || !waitContext(ctx, retry.Next(retryHint(err))) {
			if receipt.path != "" {
				c.logf("agent messaging %s for message %s is kept for the next connection: %s", receipt.Kind, receipt.MessageID, sanitizedError(err))
			} else {
				c.logf("agent messaging %s for message %s could not be delivered: %s", receipt.Kind, receipt.MessageID, sanitizedError(err))
			}
			return err
		}
	}
}

// tryReceipt sends the report once. It is settled when the server took it or
// refused it for a reason that repeating cannot change.
func (c *relayClient) tryReceipt(ctx context.Context, receipt *relayReceipt) (settled bool, err error) {
	err = c.relayPost(ctx, "/deliveries/"+url.PathEscape(receipt.MessageID)+"/"+receipt.Kind, receipt.Body, nil)
	if err == nil {
		receipt.remove()
		return true, nil
	}
	if !receiptRefused(err) {
		return false, err
	}
	receipt.remove()
	c.logf("agent messaging %s for message %s was refused and is not sent again: %s", receipt.Kind, receipt.MessageID, sanitizedError(err))
	return true, err
}

// credentialSpent is no answer about the work: the next registration of this
// relay brings a fresh token.
func credentialSpent(err error) bool {
	status := apiStatus(err)
	return status == http.StatusUnauthorized || status == http.StatusForbidden
}

// receiptRefused reports an answer that repeating cannot change.
func receiptRefused(err error) bool {
	var apiErr *APIError
	if !errors.As(err, &apiErr) {
		return false
	}
	switch apiErr.Code {
	case "agent_messaging_disabled", "agent_messaging_relay_detached":
		return false // states of the connection, not of the work
	}
	switch apiErr.Status {
	case http.StatusBadRequest, http.StatusNotFound, http.StatusConflict, http.StatusGone, http.StatusRequestEntityTooLarge, http.StatusUnprocessableEntity:
		return true
	}
	return false
}

func apiStatus(err error) int {
	var apiErr *APIError
	if errors.As(err, &apiErr) {
		return apiErr.Status
	}
	return 0
}

func (c *relayClient) saveReceipt(receipt *relayReceipt) error {
	dir, err := receiptDir(c.baseURL)
	if err != nil {
		return err
	}
	name := receipt.MessageID + "." + receipt.ClaimID + ".json"
	if filepath.Base(name) != name {
		return errors.New("invalid message ID")
	}
	pending := c.loadReceipts(dir)
	for len(pending) >= receiptMaxCount {
		c.logf("agent messaging %s for message %s is dropped: more than %d reports are waiting", pending[0].Kind, pending[0].MessageID, receiptMaxCount)
		pending[0].remove()
		pending = pending[1:]
	}
	raw, err := json.Marshal(receipt)
	if err != nil {
		return err
	}
	path := filepath.Join(dir, name)
	if err := writeProtectedFile(path, raw); err != nil {
		return err
	}
	receipt.path = path
	return nil
}

func (r *relayReceipt) remove() {
	if r.path != "" {
		_ = os.Remove(r.path)
	}
}

// loadReceipts reads every waiting report of this server, oldest first, and
// drops the ones past their age.
func (c *relayClient) loadReceipts(dir string) []*relayReceipt {
	paths, _ := filepath.Glob(filepath.Join(dir, "*.json"))
	var found []*relayReceipt
	for _, path := range paths {
		raw, err := os.ReadFile(path)
		if err != nil {
			continue
		}
		receipt := &relayReceipt{path: path}
		if json.Unmarshal(raw, receipt) != nil || receipt.Version != 1 || (receipt.Kind != "reply" && receipt.Kind != "ack") {
			c.logf("agent messaging receipt %s is unreadable and removed", filepath.Base(path))
			_ = os.Remove(path)
			continue
		}
		if time.Since(receipt.CreatedAt) > receiptMaxAge {
			c.logf("agent messaging %s for message %s could not be delivered for %d days and is dropped", receipt.Kind, receipt.MessageID, int(receiptMaxAge.Hours()/24))
			receipt.remove()
			continue
		}
		found = append(found, receipt)
	}
	slices.SortFunc(found, func(a, b *relayReceipt) int { return a.CreatedAt.Compare(b.CreatedAt) })
	return found
}

// replayReceipts sends what an earlier connection of this relay left open. It
// returns a function that waits for it. Reports written later belong to the
// delivery that writes them.
func (c *relayClient) replayReceipts(ctx context.Context) (wait func()) {
	done := make(chan struct{})
	var own []*relayReceipt
	if dir, err := receiptDir(c.baseURL); err == nil {
		for _, receipt := range c.loadReceipts(dir) {
			if receipt.RelayID == c.id {
				own = append(own, receipt)
			}
		}
	}
	go func() {
		defer close(done)
		retry := backoff.New(receiptRetryFirst, receiptRetryMax)
		// In rounds, so that one report the server cannot store yet does not
		// hold up the others.
		for len(own) > 0 {
			var open []*relayReceipt
			var hint time.Duration
			for _, receipt := range own {
				settled, err := c.tryReceipt(ctx, receipt)
				if !settled {
					if ctx.Err() != nil || credentialSpent(err) {
						return
					}
					open, hint = append(open, receipt), max(hint, retryHint(err))
				} else if err == nil {
					c.logf("agent messaging %s for message %s is delivered after a reconnect", receipt.Kind, receipt.MessageID)
				}
			}
			own = open
			if len(own) > 0 && !waitContext(ctx, retry.Next(hint)) {
				return
			}
		}
	}()
	return func() { <-done }
}
