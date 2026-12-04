package agentbus

import (
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"strconv"
	"time"
)

// The first successful agent_receiver_reply finishes a Portal instruction and
// releases its delivery, so a later reply or receipt on the same id has
// nothing to attach to. The receiver remembers the instructions it answered so
// that such a call says what happened and where follow-ups go, instead of
// reporting a foreign delivery, and so that a byte-identical retry of a reply
// whose receipt was lost gets that receipt back without posting again (its
// heartbeat would clear a newer turn). Kept in memory and bounded: after a
// wrapper restart an answered id reads as unknown.
const answeredPortalLimit = 32

type answeredPortal struct {
	id      string
	at      time.Time
	body    map[string]any
	receipt map[string]any
}

// rememberAnsweredPortal records a finished reply. The caller holds r.mu.
func (r *autoReceiver) rememberAnsweredPortal(id string, body, receipt map[string]any) {
	for i, a := range r.answeredPortals {
		if a.id == id {
			r.answeredPortals = append(r.answeredPortals[:i], r.answeredPortals[i+1:]...)
			break
		}
	}
	r.answeredPortals = append(r.answeredPortals, answeredPortal{id: id, at: time.Now(), body: body, receipt: receipt})
	if over := len(r.answeredPortals) - answeredPortalLimit; over > 0 {
		r.answeredPortals = append(r.answeredPortals[:0:0], r.answeredPortals[over:]...)
	}
}

// answeredPortalLocked returns the record for id, or nil. The caller holds r.mu.
func (r *autoReceiver) answeredPortalLocked(id string) *answeredPortal {
	for i := range r.answeredPortals {
		if r.answeredPortals[i].id == id {
			a := r.answeredPortals[i]
			return &a
		}
	}
	return nil
}

// portalNotPendingError explains why id has no pending Portal delivery here.
func portalNotPendingError(id string, answered *answeredPortal) error {
	if answered == nil {
		return fmt.Errorf("no pending Portal instruction %s in this session (already answered, released, or delivered elsewhere); use agent_portal_say for follow-ups", id)
	}
	event, replyTo := "", ""
	if cursor := portalEventCursor(answered.receipt); cursor != "" {
		event, replyTo = " (event "+cursor+")", " (reply_to="+cursor+")"
	}
	return errors.New("Portal instruction " + id + " was already answered at " + answered.at.UTC().Format(time.RFC3339) + event +
		"; the first agent_receiver_reply finishes an instruction. Send follow-ups with agent_portal_say" + replyTo)
}

// portalEventCursor is the receipt's event cursor as an integer string, or ""
// when the server returned none (a disabled portal, an older receipt).
func portalEventCursor(receipt map[string]any) string {
	switch v := receipt["cursor"].(type) {
	case float64:
		if v >= 1 && v == math.Trunc(v) && v <= 1<<53 {
			return strconv.FormatInt(int64(v), 10)
		}
	case json.Number:
		if n, err := v.Int64(); err == nil && n >= 1 {
			return strconv.FormatInt(n, 10)
		}
	case string:
		if n, err := strconv.ParseInt(v, 10, 64); err == nil && n >= 1 {
			return strconv.FormatInt(n, 10)
		}
	}
	return ""
}
