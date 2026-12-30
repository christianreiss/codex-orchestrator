package agentbus

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"os"
	"slices"
	"strings"
	"sync"
	"time"
)

type autoReceiver struct {
	connectionOwned            bool
	queueDeliveryV1            bool
	queuePolicyV1              bool
	deliveryTimingV1           bool
	portalAnswerImmediate      bool // busy claims may take the Portal answer to its own question
	approvalAttentionV1        bool
	immediateUsed              bool
	immediateBudgetInitialized bool
	immediateBudgetEpoch       string
	immediateBudgetSequence    uint64
	immediateBudgetProofKnown  bool
	immediateUnsupported       bool
	lastTimingFallback         string
	claudeActivity             activityObservation
	client                     *sessionClient
	tracker                    *channelTracker
	output                     *mcpWriter
	mu                         sync.Mutex
	generation                 string
	pendingPortal              map[string]any
	portalReplyMu              sync.Mutex
	portalReplyBody            map[string]any
	answeredPortals            []answeredPortal
	lastPong                   time.Time
	pendingPing                string
	queue                      nativeDelivery
	aed                        capacityContinuer
	// watchdogReports are failure reports of native turns not yet
	// acknowledged; each keeps its observation id (receiver_failure.go).
	watchdogReports []watchdogReport
	// capacityContinueEnabled overrides the signed-config read in tests.
	capacityContinueEnabled func() bool
	boundNativeID           string
	nativeDeliveryID        string
	sessionName             sessionNameReporter
	// connected, lastBeatOK, gate and gateSince are this process's own account of
	// whether it can wake the session. They exist so agent_listen can tell "on the
	// line" from "the line is dead" without a server round trip: a model that
	// yields on a dead line waits forever, and nothing else will notice.
	connected  bool
	sources    []string
	lastBeatOK time.Time
	gate       string
	gateSince  time.Time
	// disconnectedSince, reconnectAttempts and lastConnectError describe the
	// current outage of a receiver that was ready before, from this process's own
	// view. The server's heartbeat_at is no substitute: with a connection-owned
	// receiver it is the registration instant, not liveness.
	disconnectedSince time.Time
	connectedAt       time.Time
	heldFor           time.Duration // how long the last ready connection lasted
	reconnectAttempts int
	lastConnectError  string
	// turnBusyAt and turnIdleSince follow a Codex/Grok thread through the turn
	// that consumes a native delivery (see releaseAfterNativeTurn). Only the
	// connection goroutine touches them.
	turnBusyAt    time.Time
	turnIdleSince time.Time
	// immediateCoordination: the server offers coordination-only claims, so a
	// busy spell takes further coordination immediateCoordinationEvery apart.
	// immediateAt is its last insertion; consumedCheckAt paces the proof that
	// the model was given it, and unproven is the transcript as last read
	// without one (immediate_coordination.go; connection goroutine).
	immediateCoordination bool
	immediateAt           time.Time
	consumedCheckAt       time.Time
	unproven              os.FileInfo
	pace                  receiverPace
}

// receiverPace holds the receiver's waits so tests can shorten them. A zero
// field means the default.
type receiverPace struct {
	heartbeat time.Duration // between liveness proofs, 15 s
	poll      time.Duration // between claims without a state stream, 1 s
	activity  time.Duration // between native activity readings, 2 s
	reconnect time.Duration // first window before a lost connection is retried, 5 s
	immediate time.Duration // between insertions into one busy spell, 1 min
}

func paceOr(d, fallback time.Duration) time.Duration {
	if d > 0 {
		return d
	}
	return fallback
}

// A native delivery transport proves identity and admission without granting
// tool approvals or treating submission as a model reply.
type nativeDelivery interface {
	identity() (string, error)
	status() (string, error)
	send(string, string) error
	close()
}

// receiverStaleAfter matches the server's freshness window for a receiver
// heartbeat (`RECEIVER_FRESH_MS`): past it the server no longer treats this
// receiver as listening, so neither should agent_listen.
const receiverStaleAfter = 45 * time.Second

// receiverReadyWait is how long agent_listen waits for a starting receiver to
// register before reporting it unavailable. A variable so tests need not wait.
var receiverReadyWait = 5 * time.Second

// receiverRecoveryWait bounds how long agent_listen, counted from the start of
// the call, waits for a receiver that was ready shortly before to come back.
// It stays well below the native tool timeout (35 s). receiverTransientOutage
// is the outage age up to which a reconnect counts as a transient gap rather
// than a failure that needs the manual path. Variables so tests need not wait.
var (
	receiverRecoveryWait    = 20 * time.Second
	receiverTransientOutage = 2 * time.Minute
)

func (r *autoReceiver) setConnected(up bool) {
	r.mu.Lock()
	if up {
		if !r.connected {
			r.connectedAt = time.Now()
		}
		r.lastBeatOK = time.Now()
		r.disconnectedSince, r.reconnectAttempts, r.lastConnectError = time.Time{}, 0, ""
	} else {
		if r.connected {
			// Only a real ready->down transition starts an outage. The deferred
			// call of an attempt that never got ready changes nothing.
			r.disconnectedSince = time.Now()
			r.heldFor = time.Since(r.connectedAt)
		}
		r.gate, r.gateSince = "", time.Time{}
	}
	r.connected = up
	r.mu.Unlock()
}

// noteConnectFailure records a failed or ended connection attempt. The error
// is reduced to an API code, an HTTP status or a fixed class: raw transport
// errors carry socket paths and URLs that do not belong in model output.
func (r *autoReceiver) noteConnectFailure(err error) {
	class := "connection_lost"
	var apiErr *APIError
	switch {
	case errors.As(err, &apiErr) && apiErr.Code != "":
		class = apiErr.Code
	case errors.As(err, &apiErr):
		class = fmt.Sprintf("http_%d", apiErr.Status)
	case errors.Is(err, context.DeadlineExceeded):
		class = "timeout"
	}
	r.mu.Lock()
	r.reconnectAttempts++
	r.lastConnectError = class
	r.mu.Unlock()
}

func (r *autoReceiver) setGate(gate string) {
	r.mu.Lock()
	if gate != r.gate {
		r.gate, r.gateSince = gate, time.Now()
	}
	r.mu.Unlock()
}

func (r *autoReceiver) setSources(sources []string) {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.sources = slices.Clone(sources)
	if !slices.Contains(sources, "portal") {
		// Explicit source closure revokes the gate for both heartbeat and
		// connection-owned receivers, preserving independent peer reception.
		r.pendingPortal = nil
		r.portalReplyBody = nil
	}
}

// claimGate is a bounded snapshot of the gate evidence, never a scheduling input.
func (r *autoReceiver) claimGate() map[string]any {
	r.mu.Lock()
	gate, since := r.gate, r.gateSince
	r.mu.Unlock()
	switch gate {
	case "open", "held_delivery", "work_active", "portal_pending", "thread_active", "thread_waiting":
	default:
		if strings.HasPrefix(gate, "thread_") {
			gate = "thread_other"
		} else {
			gate = "unknown"
		}
	}
	seconds := 0
	if gate != "unknown" && gate != "open" && !since.IsZero() {
		seconds = max(0, min(604800, int(time.Since(since).Seconds())))
	}
	return map[string]any{"state": gate, "seconds": seconds}
}

// Every health attempt has its own ID. A response from an earlier connection,
// or an MCP error instead of a pong, cannot certify the current input/output pipes.
func (r *autoReceiver) beginPing() string {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.pendingPing = "cxx-receiver-health:" + newUUID()
	r.lastPong = time.Time{}
	return r.pendingPing
}

func (r *autoReceiver) acceptPong(raw []byte) {
	var response struct {
		ID     string          `json:"id"`
		Result json.RawMessage `json:"result"`
		Error  json.RawMessage `json:"error"`
	}
	if json.Unmarshal(raw, &response) != nil || len(response.Result) == 0 || len(response.Error) > 0 {
		return
	}
	var result map[string]any
	if json.Unmarshal(response.Result, &result) != nil || result == nil {
		return
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.pendingPing != "" && response.ID == r.pendingPing {
		r.lastPong = time.Now()
		r.pendingPing = ""
	}
}

// health reports whether the receiver can currently deliver into this session.
// `unavailable` means a message sent to this agent would not be claimed, so the
// model must not yield expecting one. `claim_gate` is informational: anything
// other than `open` (a held delivery, a busy Codex thread) delays delivery but is
// the normal state of a working agent, not a fault.
func (r *autoReceiver) health() map[string]any {
	r.mu.Lock()
	defer r.mu.Unlock()
	state := "ready"
	if !r.connected || time.Since(r.lastBeatOK) > receiverStaleAfter {
		state = "unavailable"
	}
	out := map[string]any{"state": state, "sources": slices.Clone(r.sources)}
	if state == "unavailable" {
		r.describeOutage(out)
	}
	out["delivery_timing_v1"] = r.deliveryTimingV1 && !r.immediateUnsupported
	// Transport readiness does not promise another mid-turn insertion. The
	// busy-spell budget survives listening/reconnects, even with accepted work.
	admission := "available"
	switch {
	case os.Getenv("CXX_AGENT_PORTAL_ENGINE") == "kimi":
		admission = "after_turn_only"
	case !r.deliveryTimingV1 || r.immediateUnsupported:
		admission = "unsupported"
	case r.immediateUsed && r.immediateCoordination:
		admission = "coordination_only"
	case r.immediateUsed:
		admission = "budget_exhausted"
	}
	out["immediate_admission"] = admission
	out["immediate_admission_note"] = "One outstanding immediate information slot and one insertion per busy spell; native admission is not a read receipt. Available means budget only, subject to receiver and native boundary checks."
	if admission == "coordination_only" {
		out["immediate_admission_note"] = "This busy spell has taken its insertion. Later coordination can still be inserted, at most once a minute and once the native transcript shows that you were given the previous one; other immediate messages stay queued until the turn ends. Native admission is not a read receipt."
	}
	if admission != "available" {
		out["immediate_next_action"] = "For pending coordination in a known conversation, use agent_wait with its conversation_id to read it during current work. Otherwise yield at a natural safe turn boundary. Keep accepted work and its original claim; do not finish work merely to open reception. agent_listen and reconnects do not reset the busy-spell budget."
	}

	if os.Getenv("CXX_AGENT_PORTAL_ENGINE") == "kimi" {
		out["delivery_timing"] = "after_turn"
		out["idle_push"] = false
	}
	if r.lastTimingFallback != "" {
		out["timing_fallback_reason"] = r.lastTimingFallback
	}
	if state == "ready" && !slices.Contains(r.sources, "peer") {
		out["state"] = "unavailable"
		out["reason"] = "peer_source_unavailable"
	}
	if r.gate != "" {
		out["claim_gate"] = r.gate
		if r.gate != "open" && !r.gateSince.IsZero() {
			out["claim_gate_seconds"] = int(time.Since(r.gateSince).Seconds())
		}
		// Read in a fleet selftest as a fault right after a delivery arrived.
		// Say plainly that a closed gate only defers the next delivery.
		if r.gate != "open" {
			out["claim_gate_note"] = "Delivery is gated; transport readiness does not guarantee immediate insertion. Check immediate_admission and immediate_next_action. Accepted work must retain its original result claim."
		}
	}
	return out
}

// describeOutage says why the transport is down and since when, from local
// state only. `reconnecting` and `heartbeat_stale` apply to a receiver that was
// ready before; one that never got ready is `not_registered`, whose outage age
// is unknown. Callers hold r.mu.
func (r *autoReceiver) describeOutage(out map[string]any) {
	var since time.Time
	switch {
	case r.lastBeatOK.IsZero():
		out["reason"] = "not_registered"
	case !r.connected:
		out["reason"] = "reconnecting"
		since = r.disconnectedSince
	default:
		out["reason"] = "heartbeat_stale"
		since = r.lastBeatOK.Add(receiverStaleAfter)
	}
	if !r.lastBeatOK.IsZero() {
		out["last_ready_at"] = r.lastBeatOK.UTC().Format(time.RFC3339)
	}
	if !since.IsZero() {
		out["unavailable_seconds"] = max(0, int(time.Since(since).Seconds()))
	}
	if r.reconnectAttempts > 0 {
		out["reconnect_attempts"] = r.reconnectAttempts
	}
	if r.lastConnectError != "" {
		out["last_error"] = r.lastConnectError
	}
}

// transientReceiverOutage reports whether health describes a receiver that was
// ready shortly before and is reconnecting: the normal gap after an API restart
// or a broker hiccup, which heals by itself while queued mail waits server-side.
func transientReceiverOutage(health map[string]any) bool {
	if reason := health["reason"]; reason != "reconnecting" && reason != "heartbeat_stale" {
		return false
	}
	seconds, ok := health["unavailable_seconds"].(int)
	return ok && time.Duration(seconds)*time.Second < receiverTransientOutage
}

// awaitReady gives a receiver that is still starting up a moment to register
// before agent_listen calls it dead. A session's first tool call can beat the
// receiver's registration, and a false "unavailable" would send the model to the
// human over a race.
func (r *autoReceiver) awaitReady(ctx context.Context, limit time.Duration) map[string]any {
	deadline := time.Now().Add(limit)
	for {
		health := r.health()
		if health["state"] == "ready" || health["reason"] == "peer_source_unavailable" || !time.Now().Before(deadline) {
			return health
		}
		select {
		case <-ctx.Done():
			return health
		case <-time.After(250 * time.Millisecond):
		}
	}
}

func (c *sessionClient) receiver(ctx context.Context, op string, body any, out any) error {
	return c.sessionPost(ctx, "receiver/"+op, body, out)
}

func (c *sessionClient) sessionPost(ctx context.Context, suffix string, body any, out any) error {
	return c.sessionPostHeaders(ctx, suffix, body, nil, out)
}

// sessionPostHeaders adds broker-local headers, which the broker never
// forwards upstream (an older broker ignores them).
func (c *sessionClient) sessionPostHeaders(ctx context.Context, suffix string, body any, headers map[string]string, out any) error {
	return doJSON(ctx, c.http, "http://agent-messaging.local", http.MethodPost, "/host/agent-sessions/"+c.id+"/"+suffix, body, headers, out)
}
