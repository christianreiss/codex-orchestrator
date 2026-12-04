package agentbus

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
)

// answeredPortalReceiver answers every /events POST with receipt and counts
// the posts, so a test can prove that a call never reached the server.
func answeredPortalReceiver(t *testing.T, receipt map[string]any) (*autoReceiver, *atomic.Int32) {
	t.Helper()
	var events atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
		if strings.HasSuffix(req.URL.Path, "/events") {
			events.Add(1)
			_ = json.NewEncoder(w).Encode(receipt)
			return
		}
		_ = json.NewEncoder(w).Encode(map[string]any{})
	}))
	t.Cleanup(server.Close)
	return &autoReceiver{client: &sessionClient{id: "session", http: &http.Client{Transport: rewriteTransport{server: server}}}, pendingPortal: map[string]any{"message_id": "owned"}}, &events
}

func TestPortalReplyAfterAnswerNamesTheAnsweredState(t *testing.T) {
	for _, engine := range []string{"codex", "claude", "grok", "kimi"} {
		t.Run(engine, func(t *testing.T) {
			t.Setenv("CXX_AGENT_PORTAL_ENGINE", engine)
			r, events := answeredPortalReceiver(t, map[string]any{"cursor": 1234567, "type": "assistant_message"})
			first := map[string]any{"message_id": "owned", "content": "Understood, working on it.", "summary": "Working on it."}
			if _, err := r.reply(context.Background(), first); err != nil {
				t.Fatal(err)
			}
			// The final report on the same instruction cannot attach to it; the
			// error must say why and where follow-ups go.
			_, err := r.reply(context.Background(), map[string]any{"message_id": "owned", "content": "Final report.", "summary": "Done."})
			if err == nil {
				t.Fatal("second reply on an answered instruction was accepted")
			}
			for _, want := range []string{"Portal instruction owned was already answered at ", "(event 1234567)", "first agent_receiver_reply finishes", "agent_portal_say (reply_to=1234567)"} {
				if !strings.Contains(err.Error(), want) {
					t.Fatalf("error %q lacks %q", err, want)
				}
			}
			if strings.Contains(err.Error(), "not owned by this receiver") {
				t.Fatalf("misleading ownership error: %v", err)
			}
			_, err = r.reportStatus(context.Background(), map[string]any{"message_id": "owned", "status": "working"})
			if err == nil || !strings.Contains(err.Error(), "already answered") || !strings.Contains(err.Error(), "agent_portal_say") {
				t.Fatalf("status after answer: %v", err)
			}
			if got := events.Load(); got != 1 {
				t.Fatalf("calls on an answered instruction reached the server: %d events", got)
			}
		})
	}
}

func TestPortalReplyIdenticalRetryAfterSuccessReturnsTheReceipt(t *testing.T) {
	r, events := answeredPortalReceiver(t, map[string]any{"cursor": 42, "type": "assistant_message"})
	args := map[string]any{"message_id": "owned", "content": "Full answer.", "summary": "Answered."}
	first, err := r.reply(context.Background(), args)
	if err != nil {
		t.Fatal(err)
	}
	// The ACK of a successful reply was lost: retrying the identical call is
	// idempotent and never posts again (the heartbeat would clear a newer turn).
	again, err := r.reply(context.Background(), map[string]any{"message_id": "owned", "content": "Full answer.", "summary": "Answered."})
	if err != nil {
		t.Fatal(err)
	}
	if fmt.Sprint(again["cursor"]) != fmt.Sprint(first["cursor"]) || events.Load() != 1 {
		t.Fatalf("retry receipt %v, first %v, events %d", again, first, events.Load())
	}
	// A changed summary is a different reply, not a retry.
	if _, err := r.reply(context.Background(), map[string]any{"message_id": "owned", "content": "Full answer.", "summary": "Changed."}); err == nil || !strings.Contains(err.Error(), "already answered") {
		t.Fatalf("changed retry: %v", err)
	}
}

func TestPortalReplyAnsweredWithoutCursorOmitsTheEventReference(t *testing.T) {
	r, _ := answeredPortalReceiver(t, map[string]any{})
	if _, err := r.reply(context.Background(), map[string]any{"message_id": "owned", "content": "One."}); err != nil {
		t.Fatal(err)
	}
	_, err := r.reply(context.Background(), map[string]any{"message_id": "owned", "content": "Two."})
	if err == nil || !strings.Contains(err.Error(), "already answered") || strings.Contains(err.Error(), "event") || strings.Contains(err.Error(), "reply_to") {
		t.Fatalf("error without cursor: %v", err)
	}
}

func TestPortalReplyUnknownInstructionSaysNoPendingInstruction(t *testing.T) {
	r, events := answeredPortalReceiver(t, map[string]any{"cursor": 7})
	for _, call := range []func() error{
		func() error {
			_, err := r.reply(context.Background(), map[string]any{"message_id": "elsewhere", "content": "reply"})
			return err
		},
		func() error {
			_, err := r.reportStatus(context.Background(), map[string]any{"message_id": "elsewhere", "status": "read"})
			return err
		},
	} {
		err := call()
		if err == nil || !strings.Contains(err.Error(), "no pending Portal instruction elsewhere in this session") || !strings.Contains(err.Error(), "agent_portal_say") {
			t.Fatalf("unknown instruction: %v", err)
		}
	}
	if events.Load() != 0 {
		t.Fatal("unknown instruction reached the server")
	}
}

func TestPortalReplyRedeliveredInstructionIsPendingAgain(t *testing.T) {
	r, events := answeredPortalReceiver(t, map[string]any{"cursor": 9})
	if _, err := r.reply(context.Background(), map[string]any{"message_id": "owned", "content": "First."}); err != nil {
		t.Fatal(err)
	}
	// A live pending delivery (redelivery, reboot restore) wins over the record.
	r.mu.Lock()
	r.pendingPortal = map[string]any{"message_id": "owned"}
	r.mu.Unlock()
	if _, err := r.reply(context.Background(), map[string]any{"message_id": "owned", "content": "Second."}); err != nil {
		t.Fatal(err)
	}
	if events.Load() != 2 {
		t.Fatalf("events: %d", events.Load())
	}
}

func TestPortalAnsweredRecordIsBounded(t *testing.T) {
	r, _ := answeredPortalReceiver(t, map[string]any{"cursor": 1})
	for i := range 40 {
		id := fmt.Sprintf("portal-%d", i)
		r.mu.Lock()
		r.pendingPortal = map[string]any{"message_id": id}
		r.mu.Unlock()
		if _, err := r.reply(context.Background(), map[string]any{"message_id": id, "content": "done"}); err != nil {
			t.Fatal(err)
		}
	}
	_, oldest := r.reply(context.Background(), map[string]any{"message_id": "portal-0", "content": "late"})
	_, newest := r.reply(context.Background(), map[string]any{"message_id": "portal-39", "content": "late"})
	if oldest == nil || !strings.Contains(oldest.Error(), "no pending Portal instruction") || newest == nil || !strings.Contains(newest.Error(), "already answered") {
		t.Fatalf("oldest %v, newest %v", oldest, newest)
	}
}
