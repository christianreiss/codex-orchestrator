package agentbus

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net"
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

// fakeGrokLeader answers the receiver's calls on Grok's private leader socket
// and reports every message handed to the session, inserted or as a prompt.
func fakeGrokLeader(t *testing.T, native string, activity *atomic.Value, given chan<- string) string {
	t.Helper()
	socket := filepath.Join(socketFixtureDir(t), "grok.sock")
	listener, err := net.Listen("unix", socket)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = listener.Close() })
	serve := func(conn net.Conn) {
		defer conn.Close()
		q := &grokQueue{conn: conn}
		if _, err := q.read(); err != nil || q.write(map[string]any{"type": "registered", "ready": true}) != nil {
			return
		}
		for {
			frame, err := q.read()
			if err != nil {
				return
			}
			var rpc map[string]any
			_ = json.Unmarshal([]byte(stringArg(frame, "payload")), &rpc)
			params, _ := rpc["params"].(map[string]any)
			answer := map[string]any{"id": rpc["id"], "result": map[string]any{}}
			switch stringArg(rpc, "method") {
			case "_x.ai/sessions/list":
				answer["result"] = map[string]any{"sessions": []any{map[string]any{"sessionId": native, "resident": true, "activity": activity.Load()}}}
			case "_x.ai/interject":
				if len(params) == 0 {
					answer = map[string]any{"id": rpc["id"], "error": map[string]any{"code": -32602}}
					break
				}
				given <- "inserted " + stringArg(params, "interjectionId")
				answer = map[string]any{"method": "_x.ai/session/interjection", "params": map[string]any{"sessionId": native, "interjectionId": params["interjectionId"]}}
			case "session/prompt":
				meta, _ := params["_meta"].(map[string]any)
				given <- "prompted " + stringArg(meta, "promptId")
				answer = map[string]any{"method": "_x.ai/queue/changed", "params": map[string]any{"sessionId": native, "runningPromptId": meta["promptId"]}}
			}
			raw, _ := json.Marshal(answer)
			if q.write(map[string]any{"type": "acp", "payload": string(raw)}) != nil {
				return
			}
		}
	}
	go func() {
		for {
			conn, err := listener.Accept()
			if err != nil {
				return
			}
			go serve(conn)
		}
	}()
	return socket
}

// A Grok turn that ends soon after an insertion left it held until agent_listen
// or a reply, and ordinary mail waited behind it (feedback 7f0b594e). The end of
// the turn finishes it on the transcript's proof, never without.
func TestGrokTurnEndFinishesAReadInsertion(t *testing.T) {
	const native = "44444444-4444-4444-8444-444444444444"
	for _, tc := range []struct {
		name string
		// The transcript names the insertion before the turn ends, only after
		// it, or never: Grok drops what it had not drained when the operator
		// interrupts the turn.
		before, after bool
	}{
		{name: "read during the turn", before: true},
		{name: "transcript written after the turn end", after: true},
		{name: "never given to the model"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			t.Setenv("CXX_AGENT_PORTAL_ENGINE", "grok")
			root := t.TempDir()
			t.Setenv("GROK_HOME", root)
			transcript := filepath.Join(root, "sessions", "p", native, "updates.jsonl")
			if err := os.MkdirAll(filepath.Dir(transcript), 0o700); err != nil {
				t.Fatal(err)
			}
			write := func(read bool) {
				records := []map[string]any{queued(firstUpdate)}
				if read {
					records = append(records, grokUserRecord(firstUpdate))
				}
				copyFixture(t, writeTranscript(t, records...), transcript)
			}
			write(tc.before)
			var activity atomic.Value
			activity.Store("working")
			given := make(chan string, 8)
			t.Setenv("CXX_GROK_SOCKET", fakeGrokLeader(t, native, &activity, given))
			var insertion, ordinary atomic.Bool
			completed := make(chan string, 8)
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
			client := &sessionClient{id: "session", socket: state, http: &http.Client{Transport: roundTripFunc(func(req *http.Request) (*http.Response, error) {
				var request map[string]any
				_ = json.NewDecoder(req.Body).Decode(&request)
				body := `{}`
				switch {
				case strings.HasSuffix(req.URL.Path, "/receiver/native"):
					body = `{"native_session_id":"` + native + `"}`
				case strings.HasSuffix(req.URL.Path, "/register"):
					body = `{"sources":["peer"],"capabilities":{"control_state_protocol":1,"delivery_timing_v1":true,"queue_delivery_v1":true,"immediate_coordination_v1":true}}`
				case strings.HasSuffix(req.URL.Path, "/receiver/claim"):
					if request["immediate_only"] == true {
						if insertion.CompareAndSwap(false, true) {
							body = `{"delivery":{"message_id":"` + firstUpdate + `","kind":"message","delivery_timing":"immediate","content":"first"}}`
						}
					} else if ordinary.CompareAndSwap(false, true) {
						body = `{"delivery":{"message_id":"` + stopOrder + `","kind":"message","content":"ordinary"}}`
					}
				case strings.HasSuffix(req.URL.Path, "/ack"):
					if outcome := stringArg(request, "outcome"); outcome != "accepted" {
						completed <- outcome + " " + filepath.Base(filepath.Dir(req.URL.Path))
					}
					body = `{"message":{"status":"accepted"}}`
					changed([]string{"peer"}) // every status change moves the owner's revision
				}
				return &http.Response{StatusCode: 200, Header: make(http.Header), Body: io.NopCloser(strings.NewReader(body))}, nil
			})}}
			ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
			defer cancel()
			tracker := newChannelTracker(client)
			work := tracker.track(ctx, "work", "original-work-claim", map[string]any{"kind": "request"})
			// Only a pace well above the length of this turn keeps the check
			// for later coordination out of it.
			r := &autoReceiver{client: client, tracker: tracker, boundNativeID: native, immediateBudgetInitialized: true, queuePolicyV1: true,
				pace: receiverPace{poll: 10 * time.Millisecond, immediate: 400 * time.Millisecond}}
			tracker.receiver = r
			done := make(chan error, 1)
			go func() { done <- r.connection(ctx) }()
			next := func(from <-chan string, what string, limit time.Duration) string {
				t.Helper()
				select {
				case got := <-from:
					return got
				case err := <-done:
					t.Fatalf("connection ended before %s: %v", what, err)
				case <-time.After(limit):
				}
				return ""
			}
			if got := next(given, "the insertion", 3*time.Second); got != "inserted "+firstUpdate {
				t.Fatalf("busy turn was given %q", got)
			}
			activity.Store("idle")
			if !tc.before {
				if got := next(completed, "the check without proof", 600*time.Millisecond); got != "" {
					t.Fatalf("finished without the transcript's proof: %s", got)
				}
				if len(given) != 0 || tracker.get(firstUpdate) == nil {
					t.Fatal("an unread insertion no longer holds reception")
				}
				write(tc.after)
			}
			want := map[bool]string{true: "completed " + firstUpdate}[tc.before || tc.after]
			if got := next(completed, "the turn-end receipt", 1200*time.Millisecond); got != want {
				t.Fatalf("receipt after the turn = %q, want %q", got, want)
			}
			if want != "" {
				want = "prompted " + stopOrder
			}
			if got := next(given, "the ordinary message", 1200*time.Millisecond); got != want {
				t.Fatalf("after the turn the session was given %q, want %q", got, want)
			}
			if tracker.get("work") != work {
				t.Fatal("the end of the turn released accepted work")
			}
			cancel()
			<-done
		})
	}
}

// Codex names the steered turn only while it is the latest one, and only a
// completed turn finishes the insertion. After an interrupt or an error the
// rollout decides, as Grok's transcript does; one that has not grown since it
// proved nothing is not read again.
func TestCodexInterruptedTurnFinishesOnlyAReadInsertion(t *testing.T) {
	for _, status := range []string{"interrupted", "failed"} {
		t.Run(status, func(t *testing.T) {
			rollout := filepath.Join(t.TempDir(), "rollout-2026-12-30T00-00-00-"+codexTestThread+".jsonl")
			socket, _ := fakeCodexAppServer(t, func(method string, _ map[string]any) nativeAnswer {
				if method == "thread/turns/list" {
					return nativeAnswer{result: map[string]any{"data": []any{map[string]any{"id": "long-turn", "status": status}}}}
				}
				return nativeAnswer{result: map[string]any{"thread": map[string]any{"id": codexTestThread, "path": rollout, "source": "cli", "status": map[string]any{"type": "idle"}}}}
			})
			q, err := openNativeQueue(context.Background(), socket)
			if err != nil {
				t.Fatal(err)
			}
			defer q.close()
			q.thread = codexTestThread
			var calls []string
			client := heldDeliveryServer(t, &calls)
			ctx, cancel := context.WithCancel(context.Background())
			defer cancel()
			r := &autoReceiver{client: client, tracker: newChannelTracker(client), queue: q}
			held := r.tracker.track(ctx, firstUpdate, "claim", map[string]any{"kind": "message", "delivery_timing": "immediate"})
			held.nativeAt, held.nativeTurn = time.Now(), "long-turn"
			work := r.tracker.track(ctx, "work", "work-claim", map[string]any{"kind": "request"})
			work.immediate, work.nativeAt = true, time.Now() // not even a malformed one
			now := time.Now()
			idle := func(step int) {
				t.Helper()
				if err := r.releaseCompletedImmediate(ctx); err != nil {
					t.Fatal(err)
				}
				r.releaseAfterNativeTurn(ctx, "idle", now.Add(time.Duration(step)*immediateConsumedCheckEvery))
			}
			copyFixture(t, writeTranscript(t, codexUserRecord(stopOrder)), rollout)
			idle(0)
			copyFixture(t, writeTranscript(t, codexUserRecord(firstUpdate)), rollout) // same size
			idle(1)
			if len(calls) != 0 || r.tracker.get(firstUpdate) != held {
				t.Fatalf("finished without a new record: %v", calls)
			}
			copyFixture(t, writeTranscript(t, codexUserRecord(stopOrder), codexUserRecord(firstUpdate)), rollout)
			idle(2)
			if strings.Join(calls, ",") != "deliveries/"+firstUpdate+"/ack" || r.tracker.get(firstUpdate) != nil {
				t.Fatalf("calls = %v; want only the read insertion finished", calls)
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
