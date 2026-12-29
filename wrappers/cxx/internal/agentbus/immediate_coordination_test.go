package agentbus

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/agentportal"
)

const (
	codexTestThread = "0199a213-81c0-7800-8aa1-bbab2a035a53"
	firstUpdate     = "11111111-1111-4111-8111-111111111111"
	stopOrder       = "22222222-2222-4222-8222-222222222222"
	stopBatch       = "33333333-3333-4333-8333-333333333333"
)

func codexUserRecord(id string) map[string]any {
	prompt := nativePeerPrompt(map[string]any{"message_id": id, "kind": "message", "delivery_timing": "immediate", "content": "stop"})
	return map[string]any{"type": "response_item", "payload": map[string]any{"type": "message", "role": "user", "content": []any{map[string]any{"type": "input_text", "text": prompt}}}}
}

func grokUserRecord(id string) map[string]any {
	return map[string]any{"timestamp": 1, "method": "session/update", "params": map[string]any{"sessionId": "s", "update": map[string]any{
		"sessionUpdate": "user_message_chunk", "_meta": map[string]any{"interjection": true},
		"content": map[string]any{"type": "text", "text": "The user sent a message while you were working:\n<user_query>\ncut… [truncated]\n</user_query>",
			"_meta": map[string]any{"displayText": `guidance {"message_id":"` + id + `"}`}}}}}
}

// A long Codex turn has taken its one insertion. A later stop order follows
// once the interval has passed and the rollout shows the first insertion was
// given to the model; ordinary mail never widens the claim (feedback 0cf753ef).
func TestBusyReceiverTakesLaterCoordinationOfTheSameTurn(t *testing.T) {
	order := `{"message_id":"` + stopOrder + `","kind":"message","delivery_class":"coordination","delivery_timing":"immediate","content":"stop all load"}`
	batch := `{"message_id":"` + stopBatch + `","kind":"digest","delivery_class":"coordination","delivery_timing":"immediate","content":"{\"presentation\":\"peer_batch_v1\",\"entries\":[]}"}`
	ordinary := `{"message_id":"` + stopOrder + `","kind":"message","delivery_class":"information","delivery_timing":"immediate","content":"fyi"}`
	for _, tc := range []struct {
		name     string
		offered  bool // the server's immediate_coordination_v1
		refuses  bool // a server that does not know the capability answers 422
		consumed bool // the rollout shows the first insertion
		next     string
		steers   int32
		failed   bool
	}{
		{name: "stop order", offered: true, consumed: true, next: order, steers: 2},
		{name: "batch", offered: true, consumed: true, next: batch, steers: 2},
		{name: "first insertion not read yet", offered: true, next: order, steers: 1},
		{name: "older server", consumed: true, next: order, steers: 1},
		{name: "older server that refuses the capability", refuses: true, consumed: true, next: order, steers: 1},
		{name: "ordinary mail refused", offered: true, consumed: true, next: ordinary, steers: 1, failed: true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			t.Setenv("CXX_AGENT_PORTAL_ENGINE", "codex")
			t.Setenv("CODEX_HOME", t.TempDir())
			rollout := filepath.Join(t.TempDir(), "rollout-2026-12-29T00-00-00-"+codexTestThread+".jsonl")
			var records []map[string]any
			if tc.consumed {
				records = append(records, codexUserRecord(firstUpdate))
			}
			copyFixture(t, writeTranscript(t, records...), rollout)
			var steers, widened, refused atomic.Int32
			var mu sync.Mutex
			var completed []string
			socket, _ := fakeCodexAppServer(t, func(method string, params map[string]any) nativeAnswer {
				switch method {
				case "thread/loaded/list":
					return nativeAnswer{result: map[string]any{"data": []string{codexTestThread}}}
				case "thread/read":
					return nativeAnswer{result: map[string]any{"thread": map[string]any{"id": codexTestThread, "path": rollout, "source": "cli", "status": map[string]any{"type": "active"}}}}
				case "thread/turns/list":
					return nativeAnswer{result: map[string]any{"data": []any{map[string]any{"id": "long-turn", "status": "inProgress"}}}}
				case "turn/steer":
					if len(params) == 0 {
						return nativeAnswer{err: map[string]any{"code": -32602}}
					}
					steers.Add(1)
					return nativeAnswer{result: map[string]any{"turnId": "long-turn"}}
				}
				t.Errorf("unexpected native method %s", method)
				return nativeAnswer{}
			})
			t.Setenv("CXX_CODEX_SOCKET", socket)
			const every = 150 * time.Millisecond
			state, changed, gates := receiverSourceStream(t, []string{"peer"})
			go func() {
				for {
					select {
					case <-gates:
					case <-t.Context().Done():
						return
					}
				}
			}()
			var first atomic.Int64
			client := &sessionClient{id: "session", socket: state, http: &http.Client{Transport: roundTripFunc(func(req *http.Request) (*http.Response, error) {
				body := `{}`
				switch {
				case strings.HasSuffix(req.URL.Path, "/register"):
					var request struct {
						Capabilities map[string]any `json:"capabilities"`
					}
					_ = json.NewDecoder(req.Body).Decode(&request)
					switch asked := request.Capabilities["immediate_coordination_v1"] == true; {
					case tc.refuses && asked:
						refused.Add(1)
						return &http.Response{StatusCode: 422, Header: make(http.Header), Body: io.NopCloser(strings.NewReader(`{"error":{"code":"validation_failed","message":"Unrecognized key"}}`))}, nil
					case tc.refuses && request.Capabilities["delivery_timing_v1"] != true:
						t.Error("the retry dropped more than the refused capability")
					case !tc.refuses && !asked:
						t.Error("the server is not told that later coordination can be inserted")
					}
					body = fmt.Sprintf(`{"sources":["peer"],"capabilities":{"control_state_protocol":1,"delivery_timing_v1":true,"queue_delivery_v1":true,"immediate_coordination_v1":%t}}`, tc.offered)
				case strings.HasSuffix(req.URL.Path, "/receiver/claim"):
					var request map[string]any
					_ = json.NewDecoder(req.Body).Decode(&request)
					if request["immediate_only"] != true || request["informational_only"] != true {
						t.Errorf("busy claim widened: %v", request)
					}
					if first.CompareAndSwap(0, time.Now().UnixNano()) {
						if request["coordination_only"] != nil {
							t.Errorf("the first claim of a turn is not limited to coordination: %v", request)
						}
						body = `{"delivery":{"message_id":"` + firstUpdate + `","kind":"message","delivery_class":"information","delivery_timing":"immediate","content":"first"}}`
						break
					}
					if request["coordination_only"] != true {
						t.Errorf("a spent turn asked for ordinary information: %v", request)
					}
					if waited := time.Since(time.Unix(0, first.Load())); waited < every {
						t.Errorf("second insertion after only %s", waited)
					}
					if widened.Add(1) == 1 {
						body = `{"delivery":` + tc.next + `}`
					}
				case strings.HasSuffix(req.URL.Path, "/ack"):
					var ack map[string]any
					_ = json.NewDecoder(req.Body).Decode(&ack)
					if ack["outcome"] == "completed" {
						mu.Lock()
						completed = append(completed, filepath.Base(filepath.Dir(req.URL.Path)))
						mu.Unlock()
					}
					body = `{"message":{"status":"accepted"}}`
					changed([]string{"peer"}) // every status change moves the owner's revision
				}
				return &http.Response{StatusCode: 200, Header: make(http.Header), Body: io.NopCloser(strings.NewReader(body))}, nil
			})}}
			ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
			defer cancel()
			tracker := newChannelTracker(client)
			work := tracker.track(ctx, "work", "original-work-claim", map[string]any{"kind": "request"})
			r := &autoReceiver{client: client, tracker: tracker, immediateBudgetInitialized: true, pace: receiverPace{poll: 20 * time.Millisecond, immediate: every}}
			tracker.receiver = r
			done := make(chan error, 1)
			go func() { done <- r.connection(ctx) }()
			var err error
			for ends := time.Now().Add(3 * time.Second); steers.Load() < 2 && time.Now().Before(ends) && err == nil; {
				select {
				case err = <-done:
				case <-time.After(every / 5):
					if tc.steers == 1 && !tc.failed && time.Since(time.Unix(0, first.Load())) > 6*every {
						ends = time.Now() // nothing more may come; it had its chance
					}
				}
			}
			if err == nil {
				time.Sleep(2 * every) // a third insertion would show now
				cancel()
				<-done
			}
			if (err != nil) != tc.failed {
				t.Fatalf("connection error %v, want failure %t", err, tc.failed)
			}
			if steers.Load() != tc.steers {
				t.Fatalf("steers=%d, want %d", steers.Load(), tc.steers)
			}
			if tc.refuses != (refused.Load() == 1) {
				t.Fatalf("registration refused %d times", refused.Load())
			}
			if tracker.get("work") != work {
				t.Fatal("accepted work was released")
			}
			mu.Lock()
			defer mu.Unlock()
			if want := tc.offered && tc.consumed; (len(completed) == 1 && completed[0] == firstUpdate) != want || !want && len(completed) > 0 {
				t.Fatalf("completed %v; the first insertion is finished only by the rollout's proof (%t)", completed, want)
			}
			if !tc.failed && tc.steers == 2 {
				// Still one unfinished insertion: the second is held now.
				held := 0
				for id := range tracker.items {
					if id != "work" {
						held++
					}
				}
				if held != 1 {
					t.Fatalf("%d insertions held, want 1", held)
				}
			}
		})
	}
}

func copyFixture(t *testing.T, from, to string) {
	t.Helper()
	data, err := os.ReadFile(from)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(to, data, 0o600); err != nil {
		t.Fatal(err)
	}
}

func TestInsertionIsConsumedOnlyByTheNativeUserRecord(t *testing.T) {
	held := []heldDelivery{{MessageID: firstUpdate}, {MessageID: stopOrder}}
	quote := `{"message_id":"` + stopOrder + `"}`
	for _, tc := range []struct {
		name     string
		text     func([]byte) string
		consumed map[string]any
		others   []map[string]any
	}{
		{"codex", codexUserText, codexUserRecord(firstUpdate), []map[string]any{
			{"type": "response_item", "payload": map[string]any{"type": "function_call_output", "output": quote}},
			{"type": "response_item", "payload": map[string]any{"type": "message", "role": "assistant", "content": []any{map[string]any{"text": quote}}}},
			{"type": "event_msg", "payload": map[string]any{"type": "user_message", "message": quote}},
			{"type": "response_item", "payload": map[string]any{"type": "message", "role": "user", "content": []any{map[string]any{"text": `{"reply_to_message_id":"` + stopOrder + `"}`}}}},
		}},
		{"grok", grokUserText, grokUserRecord(firstUpdate), []map[string]any{
			{"method": "_x.ai/session/update", "params": map[string]any{"update": map[string]any{"sessionUpdate": "user_message_chunk", "content": map[string]any{"type": "text", "text": quote}}}},
			{"method": "session/update", "params": map[string]any{"update": map[string]any{"sessionUpdate": "tool_call_update", "content": map[string]any{"type": "text", "text": quote}}}},
			{"method": "x.ai/session/interjection", "params": map[string]any{"interjectionId": stopOrder, "text": quote}},
		}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			seen := consumedInRecords(writeTranscript(t, append(tc.others, tc.consumed)...), held, tc.text)
			if len(seen) != 1 || !seen[firstUpdate] {
				t.Fatalf("consumed %v, want only the user record", seen)
			}
		})
	}
	if seen := consumedInRecords("", held, codexUserText); len(seen) != 0 {
		t.Fatalf("a missing transcript proved %v", seen)
	}
}

func TestGrokAndClaudeFinishAReadInsertionFromTheirOwnTranscript(t *testing.T) {
	const native = "44444444-4444-4444-8444-444444444444"
	for _, engine := range []string{"claude", "grok"} {
		t.Run(engine, func(t *testing.T) {
			t.Setenv("CXX_AGENT_PORTAL_ENGINE", engine)
			root := t.TempDir()
			r := &autoReceiver{boundNativeID: native, deliveryTimingV1: true, immediateCoordination: true, immediateUsed: true,
				immediateAt:    time.Now().Add(-2 * immediateCoordinationEvery),
				claudeActivity: activityObservation{State: "working", TurnProof: &agentportal.ClaudeTurnProof{State: "active"}}}
			var file string
			record := absorbedChannel(firstUpdate)
			if engine == "claude" {
				t.Setenv("CLAUDE_CONFIG_DIR", root)
				file = filepath.Join(root, "projects", "p", native+".jsonl")
			} else {
				t.Setenv("GROK_HOME", root)
				file = filepath.Join(root, "sessions", "p", native, "updates.jsonl")
				record = grokUserRecord(firstUpdate)
				r.queue = &grokQueue{}
			}
			if err := os.MkdirAll(filepath.Dir(file), 0o700); err != nil {
				t.Fatal(err)
			}
			copyFixture(t, writeTranscript(t, queued(firstUpdate)), file)
			client := &sessionClient{id: "session", http: &http.Client{Transport: roundTripFunc(func(req *http.Request) (*http.Response, error) {
				return &http.Response{StatusCode: 200, Header: make(http.Header), Body: io.NopCloser(strings.NewReader(`{}`))}, nil
			})}}
			ctx, cancel := context.WithCancel(context.Background())
			defer cancel()
			r.tracker = newChannelTracker(client)
			held := r.tracker.track(ctx, firstUpdate, "claim", map[string]any{"kind": "message", "delivery_timing": "immediate"})
			held.nativeAt = time.Now()
			work := r.tracker.track(ctx, "work", "work-claim", map[string]any{"kind": "request"})
			now := time.Now()
			if !r.coordinationDue(now) {
				t.Fatal("coordination is not due after the interval")
			}
			r.releaseConsumedImmediate(ctx, now)
			if r.tracker.get(firstUpdate) != held || r.immediateLaneOpen("thread_working") {
				t.Fatal("a queued insertion was taken for a read one")
			}
			copyFixture(t, writeTranscript(t, queued(firstUpdate), record), file)
			r.releaseConsumedImmediate(ctx, now.Add(time.Second))
			if r.tracker.get(firstUpdate) != held {
				t.Fatal("the transcript was searched again before the pace allowed it")
			}
			r.releaseConsumedImmediate(ctx, now.Add(immediateConsumedCheckEvery))
			if r.tracker.get(firstUpdate) != nil || !r.immediateLaneOpen("thread_working") {
				t.Fatal("a read insertion still closes the turn to coordination")
			}
			if r.immediateClaimAllowed("thread_working") {
				t.Fatal("ordinary immediate mail got a second insertion")
			}
			if r.tracker.get("work") != work {
				t.Fatal("accepted work was released")
			}
		})
	}
}

func TestLaterCoordinationWaitsForTheIntervalAndTheServer(t *testing.T) {
	now := time.Now()
	for _, tc := range []struct {
		name string
		r    *autoReceiver
		due  bool
	}{
		{"due", &autoReceiver{immediateCoordination: true, immediateUsed: true, immediateAt: now.Add(-immediateCoordinationEvery)}, true},
		{"too early", &autoReceiver{immediateCoordination: true, immediateUsed: true, immediateAt: now.Add(-immediateCoordinationEvery + time.Second)}, false},
		{"ordinary insertion still free", &autoReceiver{immediateCoordination: true, immediateAt: now.Add(-time.Hour)}, false},
		{"older server", &autoReceiver{immediateUsed: true, immediateAt: now.Add(-time.Hour)}, false},
	} {
		if tc.r.coordinationDue(now) != tc.due {
			t.Errorf("%s: due=%t", tc.name, !tc.due)
		}
	}
	// A new process cannot know what the previous one inserted: it waits the interval too.
	fresh := &autoReceiver{immediateCoordination: true}
	fresh.initializeImmediateBudget()
	if fresh.coordinationDue(time.Now()) || !fresh.coordinationDue(time.Now().Add(immediateCoordinationEvery)) {
		t.Error("a fresh receiver must wait one interval, no longer")
	}
}

func TestReceiverSaysThatOnlyCoordinationCanFollow(t *testing.T) {
	t.Setenv("CXX_AGENT_PORTAL_ENGINE", "claude")
	r := &autoReceiver{tracker: newChannelTracker(nil), deliveryTimingV1: true, immediateUsed: true, immediateCoordination: true, connected: true, lastBeatOK: time.Now(), sources: []string{"peer"}}
	health := r.health()
	if health["immediate_admission"] != "coordination_only" || !strings.Contains(health["immediate_admission_note"].(string), "at most once a minute") {
		t.Fatalf("unclear admission: %v", health)
	}
	if health["immediate_next_action"] == nil {
		t.Fatal("the read-only way to pending coordination is gone")
	}
}

func TestImmediateBatchPromptKeepsTheTurnAndTheOriginals(t *testing.T) {
	prompt := nativePeerPrompt(map[string]any{"message_id": stopBatch, "kind": "digest", "delivery_class": "coordination", "delivery_timing": "immediate",
		"content": `{"presentation":"peer_batch_v1","digest_id":"` + stopBatch + `","entries":[{"message_id":"` + stopOrder + `","sender":{"address":"agent:` + serverSenderID + `","engine":"server"},"content":"ROOM_CHAT/1"}]}`})
	for _, want := range []string{"during your current turn", "continue that work", "entry's message_id", "agent_digest_get", "author_role", "ROOM_CHAT/1", "natural turn boundary"} {
		if !strings.Contains(prompt, want) {
			t.Errorf("batch prompt lacks %q: %s", want, prompt)
		}
	}
	if strings.Contains(prompt, "then yield") {
		t.Error("an inserted batch ends the current turn")
	}
	if immediateInformation(map[string]any{"kind": "digest", "delivery_class": "information", "delivery_timing": "immediate"}) {
		t.Error("an ordinary catch-up digest entered a running turn")
	}
}
