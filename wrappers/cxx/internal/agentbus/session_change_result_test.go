package agentbus

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

// A result or reply the model gave before /new, /clear or /resume, whose
// storage failed once, is not replaced by an "ambiguous" receipt when the
// native session changes: the stored body is sent again until the server
// takes it (CXX-4).
func TestNativeSessionChangeKeepsAPendingResult(t *testing.T) {
	defer func(first time.Duration) { receiptRetryFirst = first }(receiptRetryFirst)
	receiptRetryFirst = 10 * time.Millisecond
	for _, kind := range []string{"task result", "reply"} {
		t.Run(kind, func(t *testing.T) {
			t.Setenv("CXX_AGENT_PORTAL_ENGINE", "claude")
			ctx, cancel := context.WithCancel(context.Background())
			defer cancel()
			var mu sync.Mutex
			var acks []map[string]any
			replies, failures := 0, 1
			done := make(chan struct{})
			client := &sessionClient{id: "session", http: &http.Client{Transport: roundTripFunc(func(req *http.Request) (*http.Response, error) {
				mu.Lock()
				defer mu.Unlock()
				body := `{"native_session_id":"new-native"}`
				switch {
				case strings.HasSuffix(req.URL.Path, "/reply"):
					replies++
				case strings.HasSuffix(req.URL.Path, "/ack"):
					var args map[string]any
					_ = json.NewDecoder(req.Body).Decode(&args)
					acks = append(acks, args)
					if failures > 0 {
						failures--
						return &http.Response{StatusCode: 503, Header: make(http.Header), Body: io.NopCloser(strings.NewReader(`{"error":"unavailable"}`))}, nil
					}
					close(done)
				case strings.HasSuffix(req.URL.Path, "/register"):
					body = `{"sources":["peer"]}`
				case strings.HasSuffix(req.URL.Path, "/heartbeat"):
					cancel()
				}
				return &http.Response{StatusCode: 200, Header: make(http.Header), Body: io.NopCloser(strings.NewReader(body))}, nil
			})}}
			tracker := newChannelTracker(client)
			pending := tracker.track(ctx, "work", "claim")
			var err error
			if kind == "reply" {
				err = pending.setReply(map[string]any{"claim_id": "claim", "content": "done"})
			} else {
				err = pending.setCompletion(map[string]any{"claim_id": "claim", "outcome": "completed", "task_result": map[string]any{"status": "succeeded"}})
			}
			if err != nil {
				t.Fatal(err)
			}
			r := &autoReceiver{client: client, tracker: tracker, boundNativeID: "old-native"}
			r.output = &mcpWriter{w: receiverHealthWriter{r: r, deliveries: new(atomic.Int32)}}
			_ = r.connection(ctx)
			select {
			case <-done:
			case <-time.After(5 * time.Second):
				t.Fatal("the pending result was not sent again")
			}
			mu.Lock()
			defer mu.Unlock()
			for _, ack := range acks {
				if ack["outcome"] != "completed" || ack["error_code"] != nil {
					t.Fatalf("receipt %v replaced the stored result (all: %v)", ack, acks)
				}
				if kind == "task result" && ack["task_result"] == nil {
					t.Fatalf("receipt %v lost the task result", ack)
				}
			}
			if kind == "reply" && replies < 2 {
				t.Fatalf("the reply was sent %d times", replies)
			}
		})
	}
}
