package agentbus

import (
	"context"
	"encoding/json"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/agentportal"
	"io"
	"net/http"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

// A busy Codex turn whose agent asked the operator a question
// (agent_portal_ask) receives the answer inside that turn through the
// immediate path, not at the turn boundary (FB-C918-INTURN).
func TestBusyReceiverClaimsPortalAnswerImmediately(t *testing.T) {
	answer := `{"message":{"message_id":"answer","kind":"answer","prompt_id":"question","content":"82 cm","lease_owner":"%CLAIM%"}}`
	instruction := `{"message":{"message_id":"instruction","kind":"message","content":"refactor","lease_owner":"%CLAIM%"}}`
	for _, tc := range []struct {
		name string
		// advertised is the server's portal_answer_immediate_v1.
		advertised bool
		held       bool // a Portal delivery is already held by this receiver
		offer      string
		ended      bool  // the turn ends between the claim and the write
		claims     int32 // Portal claims expected during the busy turn
		steers     int32
		queued     int32 // answers handed to the native queue instead
		failed     bool  // the connection ends with an error
	}{
		{name: "answer", advertised: true, offer: answer, claims: 1, steers: 1},
		{name: "turn ended before the write", advertised: true, ended: true, offer: answer, claims: 1, queued: 1},
		{name: "older server", offer: answer},
		{name: "portal delivery held", advertised: true, held: true, offer: answer},
		{name: "instruction refused", advertised: true, offer: instruction, claims: 1, failed: true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			t.Setenv("CXX_AGENT_PORTAL_ENGINE", "codex")
			t.Setenv("CODEX_HOME", t.TempDir())
			var steers, claims, accepted, queued atomic.Int32
			delivered := make(chan struct{}, 1)
			socket, _ := fakeCodexAppServer(t, func(method string, params map[string]any) nativeAnswer {
				switch method {
				case "thread/loaded/list":
					return nativeAnswer{result: map[string]any{"data": []string{"native"}}}
				case "thread/read":
					return nativeAnswer{result: map[string]any{"thread": map[string]any{"id": "native", "source": "cli", "status": map[string]any{"type": "active"}}}}
				case "thread/turns/list":
					status := "inProgress"
					// The claim loop has seen the turn running; it is over by the write.
					if tc.ended && accepted.Load() > 0 {
						status = "completed"
					}
					return nativeAnswer{result: map[string]any{"data": []any{map[string]any{"id": "existing-turn", "status": status}}}}
				case "thread/queue/add":
					queued.Add(1)
					delivered <- struct{}{}
					return nativeAnswer{result: map[string]any{"queuedSubmission": map[string]any{"id": "queued", "clientUserMessageId": params["clientUserMessageId"]}}}
				case "turn/steer":
					if len(params) == 0 {
						return nativeAnswer{err: map[string]any{"code": -32602}}
					}
					wire, _ := json.Marshal(params)
					if params["expectedTurnId"] != "existing-turn" || !strings.Contains(string(wire), "82 cm") || !strings.Contains(string(wire), "agent_receiver_reply") {
						t.Errorf("the answer did not steer the running turn: %s", wire)
					}
					steers.Add(1)
					delivered <- struct{}{}
					return nativeAnswer{result: map[string]any{"turnId": "existing-turn"}}
				default:
					t.Errorf("unexpected native method %s", method)
					return nativeAnswer{}
				}
			})
			t.Setenv("CXX_CODEX_SOCKET", socket)
			client := &sessionClient{id: "session", socket: receiverStateSocket(t, nil, "portal"), http: &http.Client{Transport: roundTripFunc(func(req *http.Request) (*http.Response, error) {
				body := `{}`
				switch {
				case strings.HasSuffix(req.URL.Path, "/register"):
					body = `{"sources":["portal"],"capabilities":{"control_state_protocol":1,"delivery_timing_v1":true,"queue_delivery_v1":true,"portal_answer_immediate_v1":` + map[bool]string{true: "true", false: "false"}[tc.advertised] + `}}`
				case strings.HasSuffix(req.URL.Path, "/receiver/claim"):
					var request map[string]any
					_ = json.NewDecoder(req.Body).Decode(&request)
					if request["source"] != "portal" || request["immediate_only"] != true {
						t.Errorf("busy claim widened: %v", request)
					}
					claims.Add(1)
					body = strings.ReplaceAll(tc.offer, "%CLAIM%", "lease")
				case strings.HasSuffix(req.URL.Path, "/ack"):
					accepted.Add(1)
					body = `{"status":"accepted"}`
				}
				return &http.Response{StatusCode: 200, Header: make(http.Header), Body: io.NopCloser(strings.NewReader(body))}, nil
			})}}
			ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
			defer cancel()
			tracker := newChannelTracker(client)
			r := &autoReceiver{client: client, tracker: tracker, immediateBudgetInitialized: true, pace: receiverPace{poll: 20 * time.Millisecond}}
			if tc.held {
				r.pendingPortal = map[string]any{"message_id": "earlier-instruction", "kind": "message"}
			}
			tracker.receiver = r
			done := make(chan error, 1)
			go func() { done <- r.connection(ctx) }()
			// A delivery ends the wait early; later polls must claim nothing more.
			var err error
			select {
			case err = <-done:
			case <-delivered:
				time.Sleep(10 * r.pace.poll)
			case <-time.After(40 * r.pace.poll):
			}
			if err == nil {
				cancel()
				err = <-done
			}
			if failed := err != nil && ctx.Err() == nil; failed != tc.failed {
				t.Fatalf("connection error %v, want failure %t", err, tc.failed)
			}
			if claims.Load() != tc.claims || steers.Load() != tc.steers || queued.Load() != tc.queued {
				t.Fatalf("claims=%d steers=%d queued=%d, want %d, %d and %d", claims.Load(), steers.Load(), queued.Load(), tc.claims, tc.steers, tc.queued)
			}
			r.mu.Lock()
			defer r.mu.Unlock()
			switch {
			case tc.steers > 0 || tc.queued > 0:
				// The answer is the held Portal delivery, finished with
				// agent_receiver_reply, and used this busy spell's one slot.
				if stringArg(r.pendingPortal, "message_id") != "answer" || !r.immediateUsed || accepted.Load() != 1 {
					t.Fatalf("pending=%v immediateUsed=%t accepted=%d", r.pendingPortal, r.immediateUsed, accepted.Load())
				}
			case tc.held:
				if stringArg(r.pendingPortal, "message_id") != "earlier-instruction" {
					t.Fatalf("held Portal delivery replaced: %v", r.pendingPortal)
				}
			default:
				if accepted.Load() != 0 || (r.pendingPortal != nil && !tc.held) {
					t.Fatalf("an instruction was accepted during a busy turn: pending=%v accepted=%d", r.pendingPortal, accepted.Load())
				}
			}
		})
	}
}

// Claude has no steering call: the answer goes out as a channel notification,
// which Claude Code queues into the running turn, and uses the one slot.
func TestClaudePortalAnswerUsesTheChannelAndTheImmediateSlot(t *testing.T) {
	t.Setenv("CXX_AGENT_PORTAL_ENGINE", "claude")
	var output strings.Builder
	r := &autoReceiver{tracker: newChannelTracker(nil), deliveryTimingV1: true, output: &mcpWriter{w: &output},
		claudeActivity: activityObservation{State: "working", TurnProof: &agentportal.ClaudeTurnProof{State: "active"}}}
	if !r.immediateClaimAllowed("thread_working") {
		t.Fatal("a working Claude turn should claim immediately")
	}
	if err := r.deliverPortalAnswer("answer", "Operator portal instruction. 82 cm"); err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(output.String(), `"notifications/claude/channel"`) || !strings.Contains(output.String(), `"message_id":"answer"`) || !strings.Contains(output.String(), "82 cm") {
		t.Fatalf("channel write missing: %s", output.String())
	}
	if r.immediateClaimAllowed("thread_working") {
		t.Fatal("the answer did not use the busy spell's immediate slot")
	}
}
