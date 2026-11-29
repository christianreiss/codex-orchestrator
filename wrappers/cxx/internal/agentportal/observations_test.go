package agentportal

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/testhome"
)

func observationBroker(t *testing.T, failActivity *atomic.Int32, posts *atomic.Int32, binding *accountBinding, mu *sync.Mutex) *Broker {
	t.Helper()
	testhome.Isolate(t)
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if strings.HasSuffix(r.URL.Path, "/watchdog/activity") {
			posts.Add(1)
			var body map[string]any
			_ = json.NewDecoder(r.Body).Decode(&body)
			if _, leaked := body["observation_id"]; leaked {
				t.Errorf("observation id sent to the strict activity schema: %v", body)
			}
			if failActivity.Load() != 0 {
				failActivity.Add(-1)
				w.WriteHeader(503)
				_, _ = io.WriteString(w, `{"error":{"code":"service_unavailable","message":"down"}}`)
				return
			}
		}
		_, _ = io.WriteString(w, `{}`)
	}))
	t.Cleanup(server.Close)
	session := &Session{ID: "observation-session", Engine: "claude", BridgeToken: "bridge", BaseURL: server.URL, http: server.Client(), watchdog: &watchdogFeed{}}
	broker, err := session.StartBroker(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = broker.Close() })
	broker.accountHandler = func(context.Context, string, json.RawMessage) (any, error) {
		mu.Lock()
		defer mu.Unlock()
		return *binding, nil
	}
	return broker
}

func postObservation(t *testing.T, b *Broker, id string) int {
	t.Helper()
	client := newUnixHTTPClient(b.socketPath, 2*time.Second)
	body := `{"last_progress_at":"2026-11-29T10:00:00Z","failure":"capacity","native_session_id":"native","quota_limit":true,"retry_not_before":"2026-11-29T15:00:00Z"}`
	req, _ := http.NewRequest(http.MethodPost, "http://broker/host/agent-sessions/observation-session/watchdog/activity", strings.NewReader(body))
	req.Header.Set(WatchdogObservationHeader, id)
	res, err := client.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	res.Body.Close()
	return res.StatusCode
}

// A report the server acknowledged is answered again without a resend.
func TestAcknowledgedObservationIsNotSentTwice(t *testing.T) {
	var fail, posts atomic.Int32
	var mu sync.Mutex
	binding := accountBinding{AccountID: 7, Generation: 3}
	b := observationBroker(t, &fail, &posts, &binding, &mu)
	id := WatchdogObservationID("test", "one")
	if status := postObservation(t, b, id); status != 200 {
		t.Fatalf("status %d", status)
	}
	if status := postObservation(t, b, id); status != 200 || posts.Load() != 1 {
		t.Fatalf("status %d upstream posts %d", status, posts.Load())
	}
}

// After the scope moved to another account the server would attribute the
// refusal to the new one: the replay is dropped, never sent.
func TestObservationIsNotReplayedOntoAnotherBinding(t *testing.T) {
	saved := observationRetryBase
	observationRetryBase = 200 * time.Millisecond
	defer func() { observationRetryBase = saved }()
	var fail, posts atomic.Int32
	fail.Store(1)
	var mu sync.Mutex
	binding := accountBinding{AccountID: 7, Generation: 3}
	b := observationBroker(t, &fail, &posts, &binding, &mu)
	if status := postObservation(t, b, WatchdogObservationID("test", "moved")); status != 503 {
		t.Fatalf("first report status %d", status)
	}
	mu.Lock()
	binding = accountBinding{AccountID: 9, Generation: 4}
	mu.Unlock()
	time.Sleep(700 * time.Millisecond)
	b.obsMu.Lock()
	left := len(b.obsPending)
	b.obsMu.Unlock()
	if posts.Load() != 1 || left != 0 {
		t.Fatalf("replayed onto another account: posts=%d pending=%d", posts.Load(), left)
	}
}
