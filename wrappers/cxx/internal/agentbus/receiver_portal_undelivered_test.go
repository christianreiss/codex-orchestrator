package agentbus

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

// brokenChannelWriter answers channel health checks but cannot hand a message
// to the model.
type brokenChannelWriter struct {
	receiverHealthWriter
	broken *atomic.Bool
	prompt chan string
}

func (w brokenChannelWriter) Write(data []byte) (int, error) {
	if bytes.Contains(data, []byte("notifications/claude/channel")) {
		if w.broken.Load() {
			return 0, errors.New("broken pipe")
		}
		w.prompt <- string(data)
	}
	return w.receiverHealthWriter.Write(data)
}

func TestPortalInstructionThatNeverReachedTheModelFreesTheSession(t *testing.T) {
	t.Setenv("CXX_AGENT_PORTAL_ENGINE", "claude")
	oldFirst := receiptRetryFirst
	receiptRetryFirst = time.Millisecond
	t.Cleanup(func() { receiptRetryFirst = oldFirst })
	var mu sync.Mutex
	var acks []string
	next := 1
	client := &sessionClient{id: "session", socket: receiverStateSocket(t, nil, "portal"), http: &http.Client{Transport: roundTripFunc(func(req *http.Request) (*http.Response, error) {
		status, body := 200, `{}`
		switch {
		case strings.HasSuffix(req.URL.Path, "/native"):
			body = `{"native_session_id":"native"}`
		case strings.HasSuffix(req.URL.Path, "/register"):
			body = `{"sources":["portal"],"capabilities":{"control_state_protocol":1,"queue_delivery_v1":true}}`
		case strings.HasSuffix(req.URL.Path, "/receiver/claim"):
			mu.Lock()
			if next == 1 || next == 2 {
				body = `{"message":{"message_id":"instruction-` + string(rune('0'+next)) + `","lease_owner":"claim","content":"go"}}`
				next++
			}
			mu.Unlock()
		case strings.HasPrefix(req.URL.Path, "/host/agent-commands/"):
			var ack map[string]any
			_ = json.NewDecoder(req.Body).Decode(&ack)
			mu.Lock()
			acks = append(acks, strings.Split(req.URL.Path, "/")[3]+" "+stringArg(ack, "outcome")+" "+stringArg(ack, "lease_owner"))
			if stringArg(ack, "outcome") == "undelivered" && strings.Count(strings.Join(acks, "\n"), "undelivered") == 1 {
				status = 503 // the report itself must survive one lost attempt
			}
			mu.Unlock()
			body = `{"status":"accepted"}`
		}
		return &http.Response{StatusCode: status, Header: make(http.Header), Body: io.NopCloser(strings.NewReader(body))}, nil
	})}}
	var broken atomic.Bool
	broken.Store(true)
	prompt := make(chan string, 2)
	r := &autoReceiver{client: client, tracker: newChannelTracker(client), pace: receiverPace{poll: 5 * time.Millisecond}}
	output := func() *mcpWriter {
		return &mcpWriter{w: brokenChannelWriter{receiverHealthWriter{r: r, deliveries: new(atomic.Int32)}, &broken, prompt}}
	}
	r.output = output()
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	if err := r.connection(ctx); err == nil || !strings.Contains(err.Error(), "broken pipe") {
		t.Fatalf("connection ended with %v", err)
	}
	r.mu.Lock()
	held := r.pendingPortal
	r.mu.Unlock()
	if held != nil {
		t.Fatal("the session still waits for a reply to an instruction the model never saw")
	}
	broken.Store(false)
	r.output = output()
	go func() { _ = r.connection(ctx) }()
	select {
	case got := <-prompt:
		if !strings.Contains(got, "instruction-2") {
			t.Fatalf("unexpected instruction: %s", got)
		}
	case <-ctx.Done():
		t.Fatal("the next instruction was not delivered")
	}
	want := []string{"instruction-1 accepted claim", "instruction-1 undelivered claim", "instruction-1 undelivered claim"}
	for deadline := time.Now().Add(2 * time.Second); ; time.Sleep(time.Millisecond) {
		mu.Lock()
		var first []string
		for _, ack := range acks {
			if strings.HasPrefix(ack, "instruction-1 ") {
				first = append(first, ack)
			}
		}
		mu.Unlock()
		if strings.Join(first, "\n") == strings.Join(want, "\n") {
			return
		}
		if time.Now().After(deadline) {
			t.Fatalf("receipts = %q", first)
		}
	}
}
