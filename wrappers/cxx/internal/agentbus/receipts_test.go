package agentbus

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/config"
)

// receiptServer records every delivery request and answers with answer(n),
// where n counts the requests to that kind ("reply", "ack") from 1. Accepted
// receipts always succeed.
type receiptServer struct {
	mu       sync.Mutex
	requests []recordedRequest
	counts   map[string]int
	answer   func(kind string, n int) (int, string, error)
}

func (s *receiptServer) RoundTrip(req *http.Request) (*http.Response, error) {
	var body map[string]any
	_ = json.NewDecoder(req.Body).Decode(&body)
	kind := filepath.Base(req.URL.Path)
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.counts == nil {
		s.counts = map[string]int{}
	}
	s.requests = append(s.requests, recordedRequest{path: req.URL.Path, body: body})
	status, text := 200, `{"message":{"status":"accepted"}}`
	if body["outcome"] != "accepted" {
		s.counts[kind]++
		var err error
		if status, text, err = s.answer(kind, s.counts[kind]); err != nil {
			return nil, err
		}
	}
	return &http.Response{StatusCode: status, Header: make(http.Header), Body: io.NopCloser(strings.NewReader(text))}, nil
}

func (s *receiptServer) of(kind string) (bodies []map[string]any) {
	s.mu.Lock()
	defer s.mu.Unlock()
	for _, request := range s.requests {
		if filepath.Base(request.path) == kind && request.body["outcome"] != "accepted" {
			bodies = append(bodies, request.body)
		}
	}
	return bodies
}

func receiptFixture(t *testing.T, result nativeResult, answer func(string, int) (int, string, error)) (*relayClient, *receiptServer, *relayDelivery, *int) {
	t.Helper()
	t.Setenv("HOME", t.TempDir())
	first, limit, grace := receiptRetryFirst, receiptRetryMax, terminalAckGrace
	receiptRetryFirst, receiptRetryMax, terminalAckGrace = time.Millisecond, 2*time.Millisecond, 50*time.Millisecond
	old, runs := runNativeAdapter, 0
	t.Cleanup(func() {
		runNativeAdapter, receiptRetryFirst, receiptRetryMax, terminalAckGrace = old, first, limit, grace
	})
	runNativeAdapter = func(c *relayClient, ctx context.Context, _ *config.Config, d *relayDelivery, _ string, _ bool) nativeResult {
		runs++
		if err := c.ack(ctx, d, "accepted", "", nil); err != nil {
			return nativeResult{Err: err}
		}
		return result
	}
	server := &receiptServer{answer: answer}
	client := &relayClient{id: "relay", token: "fixture", baseURL: "https://relay.invalid", stderr: io.Discard, http: &http.Client{Transport: server}}
	client.connectionOwned.Store(true)
	delivery := &relayDelivery{MessageID: "delivery", ClaimID: "claim", Kind: "request", WorkKind: "request", Content: "do it",
		Target: map[string]any{"engine": config.EngineCodex, "address": "agent:target", "fresh_start_approved": true}}
	return client, server, delivery, &runs
}

func codexOnly() map[string]*config.Config {
	return map[string]*config.Config{config.EngineCodex: {Engine: config.EngineCodex}}
}

func waitingReceipts(t *testing.T, c *relayClient) []string {
	t.Helper()
	dir, err := receiptDir(c.baseURL)
	if err != nil {
		t.Fatal(err)
	}
	paths, _ := filepath.Glob(filepath.Join(dir, "*"))
	return paths
}

func TestTerminalReceiptIsRepeatedUntilStored(t *testing.T) {
	client, server, delivery, runs := receiptFixture(t, nativeResult{Accepted: true, Started: true, Err: errors.New("native codex exited unsuccessfully")}, func(_ string, n int) (int, string, error) {
		switch n {
		case 1:
			return 503, `{"message":"restarting"}`, nil
		case 2:
			return 0, "", io.ErrUnexpectedEOF
		}
		return 200, `{}`, nil
	})
	if err := client.processDelivery(context.Background(), codexOnly(), delivery); err == nil {
		t.Fatal("the failed run must be reported")
	}
	acks := server.of("ack")
	if len(acks) != 3 || *runs != 1 {
		t.Fatalf("receipts=%d native runs=%d", len(acks), *runs)
	}
	for _, body := range acks {
		if body["claim_id"] != "claim" || body["outcome"] != "ambiguous" || body["error_code"] != "native_outcome_ambiguous" {
			t.Fatalf("retry changed the receipt: %v", body)
		}
	}
	if left := waitingReceipts(t, client); len(left) != 0 {
		t.Fatal("settled receipt stayed on disk", left)
	}
}

func TestRefusedReceiptIsLoggedWithItsMessageAndDropped(t *testing.T) {
	client, server, delivery, _ := receiptFixture(t, nativeResult{Accepted: true, Started: true, Err: errors.New("exit")}, func(string, int) (int, string, error) {
		return 409, `{"code":"agent_messaging_lease_lost","message":"gone"}`, nil
	})
	var log strings.Builder
	client.stderr = &log
	_ = client.processDelivery(context.Background(), codexOnly(), delivery)
	if len(server.of("ack")) != 1 || !strings.Contains(log.String(), "delivery") || !strings.Contains(log.String(), "agent_messaging_lease_lost") || len(waitingReceipts(t, client)) != 0 {
		t.Fatalf("attempts=%d log=%q left=%v", len(server.of("ack")), log.String(), waitingReceipts(t, client))
	}
}

// The worker stops while the server is down: the answer exists only here.
func TestFinishedResultSurvivesAWorkerRestart(t *testing.T) {
	down := true
	reply := `{"content":"The answer","task_result":{"status":"succeeded","summary":"done"}}`
	client, server, delivery, runs := receiptFixture(t, nativeResult{Accepted: true, Started: true, Reply: reply, UpstreamSessionID: "native"}, func(string, int) (int, string, error) {
		if down {
			return 0, "", errors.New("connection refused")
		}
		return 200, `{}`, nil
	})
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan error, 1)
	go func() { done <- client.processDelivery(ctx, codexOnly(), delivery) }()
	for len(server.of("reply")) == 0 {
		time.Sleep(time.Millisecond)
	}
	paths := waitingReceipts(t, client)
	if len(paths) != 1 {
		t.Fatal("result was not stored before the first attempt", paths)
	}
	if info, err := os.Stat(paths[0]); err != nil || info.Mode().Perm() != 0o600 {
		t.Fatal("result file is not private", info, err)
	}
	// The process is gone; a new one registers the same relay.
	cancel()
	if err := <-done; err == nil {
		t.Fatal("undelivered result reported as stored")
	}
	server.mu.Lock()
	down = false
	server.mu.Unlock()
	first := server.of("reply")[0]
	other := &relayClient{id: "other-relay", baseURL: client.baseURL, http: client.http, stderr: io.Discard}
	before := len(server.of("reply"))
	other.replayReceipts(context.Background())()
	if len(server.of("reply")) != before {
		t.Fatal("another relay sent the receipt")
	}
	successor := &relayClient{id: "relay", baseURL: client.baseURL, http: client.http, stderr: io.Discard}
	successor.replayReceipts(context.Background())()
	replies := server.of("reply")
	last := replies[len(replies)-1]
	if len(replies) != before+1 || last["content"] != "The answer" || last["client_message_id"] != first["client_message_id"] || last["claim_id"] != "claim" {
		t.Fatalf("replayed %d times: %v", len(replies)-before, last)
	}
	if *runs != 1 || len(waitingReceipts(t, client)) != 0 {
		t.Fatalf("native runs=%d left=%v", *runs, waitingReceipts(t, client))
	}
}

func TestLostAcceptanceWithoutAStartIsStillSettled(t *testing.T) {
	client, server, delivery, _ := receiptFixture(t, nativeResult{Err: errors.New("accept delivery: lost response")}, func(_ string, n int) (int, string, error) {
		if n == 1 {
			return 409, `{"code":"agent_messaging_ack_invalid","message":"Accepted delivery cannot be retried safely"}`, nil
		}
		return 200, `{}`, nil
	})
	_ = client.processDelivery(context.Background(), codexOnly(), delivery)
	acks := server.of("ack")
	if len(acks) != 2 || acks[0]["outcome"] != "retry" || acks[1]["outcome"] != "dead" || acks[1]["error_code"] != "native_start_failed_after_accept" {
		t.Fatalf("%v", acks)
	}
}

func TestWaitingReceiptsAreBounded(t *testing.T) {
	client, _, _, _ := receiptFixture(t, nativeResult{}, nil)
	dir, err := receiptDir(client.baseURL)
	if err != nil {
		t.Fatal(err)
	}
	save := func(id string, at time.Time) {
		t.Helper()
		if err := client.saveReceipt(&relayReceipt{Version: 1, RelayID: "relay", MessageID: id, ClaimID: "claim", Kind: "ack", Body: json.RawMessage(`{}`), CreatedAt: at}); err != nil {
			t.Fatal(err)
		}
	}
	save("expired", time.Now().Add(-receiptMaxAge-time.Hour))
	start := time.Now().Add(-time.Hour)
	for i := range receiptMaxCount + 2 {
		save("m"+newUUID(), start.Add(time.Duration(i)*time.Second))
	}
	waiting := client.loadReceipts(dir)
	if len(waiting) != receiptMaxCount || !waiting[0].CreatedAt.After(start.Add(time.Second)) {
		t.Fatalf("waiting=%d oldest=%v", len(waiting), waiting[0].CreatedAt)
	}
}

// One failed request at the end of a turn must not leave the message accepted
// and the address occupied for as long as the session lives.
func TestSessionReceiptIsRepeatedAfterATransientFailure(t *testing.T) {
	_, server, _, _ := receiptFixture(t, nativeResult{}, func(_ string, n int) (int, string, error) {
		if n < 3 {
			return 503, `{"message":"restarting"}`, nil
		}
		return 200, `{}`, nil
	})
	tracker := newChannelTracker(&sessionClient{id: "session", http: &http.Client{Transport: server}})
	ctx, cancel := context.WithCancel(context.Background())
	tracker.track(ctx, "held", "claim")
	tracker.abandonFailedTurn(ctx, "crash")
	cancel() // the receiver reconnects
	if tracker.get("held") != nil {
		t.Fatal("the failed turn is still held")
	}
	deadline := time.Now().Add(2 * time.Second)
	for len(server.of("ack")) < 3 && time.Now().Before(deadline) {
		time.Sleep(time.Millisecond)
	}
	acks := server.of("ack")
	if len(acks) != 3 {
		t.Fatalf("receipts = %v", acks)
	}
	for _, body := range acks {
		if body["claim_id"] != "claim" || body["outcome"] != "ambiguous" || body["error_code"] != "native_turn_failed" {
			t.Fatalf("retry changed the receipt: %v", body)
		}
	}
}
