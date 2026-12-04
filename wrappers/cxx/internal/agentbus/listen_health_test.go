package agentbus

import (
	"context"
	"errors"
	"io"
	"net/http"
	"strings"
	"testing"
	"time"
)

func TestDisconnectedCodexReceiverDoesNotUseClaudeTransport(t *testing.T) {
	t.Setenv("CXX_AGENT_PORTAL_ENGINE", "codex")
	var output strings.Builder
	r := &autoReceiver{output: &mcpWriter{w: &output}}
	if err := r.deliver("notice:msg:0", "notice"); err == nil {
		t.Fatal("disconnected Codex queue accepted a notice")
	}
	if output.Len() != 0 {
		t.Fatalf("Codex notice leaked to Claude transport: %s", output.String())
	}
}

// shortReceiverWaits keeps agent_listen's readiness and recovery waits short.
func shortReceiverWaits(t *testing.T, ready, recovery time.Duration) {
	t.Helper()
	previousReady, previousRecovery := receiverReadyWait, receiverRecoveryWait
	receiverReadyWait, receiverRecoveryWait = ready, recovery
	t.Cleanup(func() { receiverReadyWait, receiverRecoveryWait = previousReady, previousRecovery })
}

func TestListenReportsUnavailableReceiver(t *testing.T) {
	shortReceiverWaits(t, 10*time.Millisecond, 50*time.Millisecond)
	var calls []string
	c := heldDeliveryServer(t, &calls)
	tracker := newChannelTracker(c)
	tracker.receiver = &autoReceiver{client: c, tracker: tracker, sources: []string{"peer"}}
	out, err := agentListen(context.Background(), c, tracker, map[string]any{})
	if err != nil {
		t.Fatal(err)
	}
	if out["status"] != "receiver_unavailable" {
		t.Fatalf("a receiver that never registered reported %v", out["status"])
	}
	if !strings.Contains(out["message"].(string), "Do NOT yield") || !strings.Contains(out["message"].(string), "cxx agent listen --seconds 0") || !strings.Contains(out["message"].(string), "cannot accept work") {
		t.Fatalf("message = %v", out["message"])
	}

	// A registered receiver whose heartbeat has lapsed is just as unreachable.
	tracker.receiver.setConnected(true)
	tracker.receiver.mu.Lock()
	tracker.receiver.lastBeatOK = time.Now().Add(-2 * receiverStaleAfter)
	tracker.receiver.mu.Unlock()
	if out, _ = agentListen(context.Background(), c, tracker, map[string]any{}); out["status"] != "receiver_unavailable" {
		t.Fatalf("a stale receiver reported %v", out["status"])
	}
}

func TestListenReportsHealthyReceiverAndClaimGate(t *testing.T) {
	var calls []string
	c := heldDeliveryServer(t, &calls)
	tracker := newChannelTracker(c)
	tracker.receiver = &autoReceiver{client: c, tracker: tracker, sources: []string{"peer"}}
	tracker.receiver.setConnected(true)
	tracker.receiver.setGate("thread_active")
	out, err := agentListen(context.Background(), c, tracker, map[string]any{})
	if err != nil {
		t.Fatal(err)
	}
	health, _ := out["receiver"].(map[string]any)
	// Busy is the normal state of a working agent, not a fault.
	if out["status"] != "automatic" || health["state"] != "ready" || health["claim_gate"] != "thread_active" {
		t.Fatalf("out = %+v", out)
	}
	if note, _ := health["claim_gate_note"].(string); !strings.Contains(note, "does not guarantee immediate insertion") {
		t.Fatalf("a closed gate omits the admission limitation: %+v", health)
	}
	tracker.receiver.setGate("open")
	if out, _ = agentListen(context.Background(), c, tracker, map[string]any{}); out["receiver"].(map[string]any)["claim_gate_note"] != nil {
		t.Fatalf("an open gate needs no note: %+v", out)
	}
}

// Feedback 0ad090b2: the outage is described from local state, so a model can
// tell a reconnect from a receiver that never got ready.
func TestReceiverHealthDescribesOutage(t *testing.T) {
	r := &autoReceiver{sources: []string{"peer"}}
	if health := r.health(); health["reason"] != "not_registered" || health["unavailable_seconds"] != nil || health["last_ready_at"] != nil {
		t.Fatalf("never-registered receiver: %+v", health)
	}
	// A deferred disconnect of an attempt that never got ready starts no outage.
	r.setConnected(false)
	if health := r.health(); health["reason"] != "not_registered" {
		t.Fatalf("failed first attempt: %+v", health)
	}
	r.setConnected(true)
	r.setConnected(false)
	r.noteConnectFailure(&APIError{Status: 502, Code: "native_attachment_unavailable"})
	r.noteConnectFailure(errors.New("dial unix /run/secret/path.sock: connection refused"))
	health := r.health()
	if health["state"] != "unavailable" || health["reason"] != "reconnecting" || health["unavailable_seconds"] != 0 || health["last_ready_at"] == nil || health["reconnect_attempts"] != 2 {
		t.Fatalf("reconnecting receiver: %+v", health)
	}
	if health["last_error"] != "connection_lost" {
		t.Fatalf("raw transport error leaked or lost: %+v", health)
	}
	if !transientReceiverOutage(health) {
		t.Fatal("a fresh reconnect is not transient")
	}
	r.setConnected(true)
	if health := r.health(); health["state"] != "ready" || health["reason"] != nil || health["reconnect_attempts"] != nil || health["last_error"] != nil {
		t.Fatalf("recovered receiver keeps outage fields: %+v", health)
	}
	// Connected but silent past the freshness window: the outage starts when
	// the heartbeat went stale, not at the last beat.
	r.mu.Lock()
	r.lastBeatOK = time.Now().Add(-receiverStaleAfter - 10*time.Second)
	r.mu.Unlock()
	if health := r.health(); health["reason"] != "heartbeat_stale" || health["unavailable_seconds"] != 10 {
		t.Fatalf("stale receiver: %+v", health)
	}
	// An old outage is no longer transient.
	r.setConnected(false)
	r.mu.Lock()
	r.disconnectedSince = time.Now().Add(-2 * receiverTransientOutage)
	r.mu.Unlock()
	if transientReceiverOutage(r.health()) {
		t.Fatal("a long outage counted as transient")
	}
}

func TestListenWaitsForReconnectingReceiver(t *testing.T) {
	shortReceiverWaits(t, 10*time.Millisecond, 3*time.Second)
	var calls []string
	c := heldDeliveryServer(t, &calls)
	tracker := newChannelTracker(c)
	tracker.receiver = &autoReceiver{client: c, tracker: tracker, sources: []string{"peer"}}
	tracker.receiver.setConnected(true)
	tracker.receiver.setConnected(false)
	go func() {
		time.Sleep(200 * time.Millisecond)
		tracker.receiver.setConnected(true)
	}()
	out, err := agentListen(context.Background(), c, tracker, map[string]any{})
	if err != nil {
		t.Fatal(err)
	}
	if out["status"] != "automatic" {
		t.Fatalf("a receiver back within the recovery wait reported %+v", out)
	}
}

func TestListenGuidesTransientAndLastingOutagesApart(t *testing.T) {
	shortReceiverWaits(t, 10*time.Millisecond, 50*time.Millisecond)
	var calls []string
	c := heldDeliveryServer(t, &calls)
	tracker := newChannelTracker(c)
	tracker.receiver = &autoReceiver{client: c, tracker: tracker, sources: []string{"peer"}}
	tracker.receiver.setConnected(true)
	tracker.receiver.setConnected(false)
	out, err := agentListen(context.Background(), c, tracker, map[string]any{})
	if err != nil {
		t.Fatal(err)
	}
	message, _ := out["message"].(string)
	if out["status"] != "receiver_unavailable" || out["receiver"].(map[string]any)["reason"] != "reconnecting" {
		t.Fatalf("out = %+v", out)
	}
	if !strings.Contains(message, "Do NOT yield") || !strings.Contains(message, "stay queued") || !strings.Contains(message, "call agent_listen once more") || strings.Contains(message, "--seconds 0") {
		t.Fatalf("transient outage message = %v", message)
	}

	tracker.receiver.mu.Lock()
	tracker.receiver.disconnectedSince = time.Now().Add(-2 * receiverTransientOutage)
	tracker.receiver.mu.Unlock()
	started := time.Now()
	out, _ = agentListen(context.Background(), c, tracker, map[string]any{})
	message, _ = out["message"].(string)
	if !strings.Contains(message, "Do NOT yield") || !strings.Contains(message, "cxx agent listen --seconds 0") || !strings.Contains(message, "receiver_owned, automatic reception is back") {
		t.Fatalf("lasting outage message = %v", message)
	}
	if time.Since(started) > time.Second {
		t.Fatal("a lasting outage waited for recovery")
	}
}

func TestCLIListenExplainsReceiverOwned(t *testing.T) {
	commandBroker(t, func(w http.ResponseWriter, r *http.Request) {
		if strings.HasSuffix(r.URL.Path, "/bind") {
			w.WriteHeader(http.StatusConflict)
			_, _ = io.WriteString(w, `{"code":"receiver_owned","message":"Automatic receiver owns this session"}`)
			return
		}
		t.Errorf("unexpected call after refused bind: %s", r.URL.Path)
		_, _ = io.WriteString(w, `{}`)
	})
	err := runListen([]string{"--seconds", "0"}, io.Discard, io.Discard)
	if err == nil || !strings.Contains(err.Error(), "automatic receiver is active") || !strings.Contains(err.Error(), "receiver_owned") || !strings.Contains(err.Error(), "agent_listen") {
		t.Fatalf("receiver_owned refusal = %v", err)
	}
}
