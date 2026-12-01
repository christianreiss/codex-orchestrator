package agentbus

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"golang.org/x/net/websocket"
)

func TestCodexUsageLimitErrorReadsTheStructuredVariant(t *testing.T) {
	for _, tc := range []struct {
		raw  string
		want bool
	}{
		{`{"message":"You’ve hit your usage limit.","codexErrorInfo":"usageLimitExceeded"}`, true},
		{`{"message":"x","codexErrorInfo":{"usageLimitExceeded":{}}}`, true},
		// Service capacity and other limits say nothing about the account.
		{`{"message":"rate limited","codexErrorInfo":"rateLimitExceeded"}`, false},
		{`{"message":"overloaded","codexErrorInfo":"serverOverloaded"}`, false},
		{`{"message":"spend","codexErrorInfo":"apiKeySpendLimitExceeded"}`, false},
		{`{"message":"x","codexErrorInfo":{"httpConnectionFailed":{"httpStatusCode":429}}}`, false},
		// Text alone is not the structured signal.
		{`{"message":"You've hit your usage limit. Try again later."}`, false},
		{`{"message":"x","codexErrorInfo":null}`, false},
		{``, false},
	} {
		if got := codexUsageLimitError(json.RawMessage(tc.raw)); got != tc.want {
			t.Errorf("%s: %v, want %v", tc.raw, got, tc.want)
		}
	}
}

// codexTurnServer serves thread/turns/list with whatever newest turn the
// test stores.
func codexTurnServer(t *testing.T, turn *atomic.Value) string {
	t.Helper()
	socket := filepath.Join(socketFixtureDir(t), "native.sock")
	listener, err := net.Listen("unix", socket)
	if err != nil {
		t.Fatal(err)
	}
	server := &http.Server{Handler: websocket.Handler(func(ws *websocket.Conn) {
		defer ws.Close()
		for {
			var req struct {
				ID     int    `json:"id"`
				Method string `json:"method"`
			}
			if websocket.JSON.Receive(ws, &req) != nil {
				return
			}
			if req.Method == "initialized" {
				continue
			}
			result := map[string]any{}
			if req.Method == "thread/turns/list" {
				result["data"] = []any{turn.Load()}
			}
			if websocket.JSON.Send(ws, map[string]any{"id": req.ID, "result": result}) != nil {
				return
			}
		}
	})}
	go server.Serve(listener)
	t.Cleanup(func() { server.Close() })
	return socket
}

func usageLimitTurn(id string, completed time.Time) map[string]any {
	return map[string]any{"id": id, "status": "failed", "completedAt": completed.Unix(),
		"error": map[string]any{"message": "You’ve hit your usage limit. Upgrade or try again later.", "codexErrorInfo": "usageLimitExceeded"}}
}

func TestCodexQueueMarksOnlyAFreshUsageLimitAsQuota(t *testing.T) {
	var turn atomic.Value
	// The newest turn failed on the usage limit before this receiver started:
	// a receiver started again after a backend restart finds it, while the
	// scope is already bound to the next account.
	turn.Store(usageLimitTurn("before", time.Now().Add(-time.Minute)))
	socket := codexTurnServer(t, &turn)
	q, err := openNativeQueue(context.Background(), socket)
	if err != nil {
		t.Fatal(err)
	}
	defer q.close()
	q.thread = "native"
	failure, _, transient, _, err := q.observeLatestFailure()
	if err != nil || failure != "capacity" || transient || q.quotaLimitFailure() {
		t.Fatalf("historical limit: failure=%q transient=%v quota=%v err=%v", failure, transient, q.quotaLimitFailure(), err)
	}
	turn.Store(usageLimitTurn("now", time.Now()))
	failure, _, transient, _, err = q.observeLatestFailure()
	if err != nil || failure != "capacity" || transient || !q.quotaLimitFailure() {
		t.Fatalf("fresh limit: failure=%q transient=%v quota=%v err=%v", failure, transient, q.quotaLimitFailure(), err)
	}
	// A later capacity failure of another kind clears the flag.
	turn.Store(map[string]any{"id": "overload", "status": "failed", "completedAt": time.Now().Unix(),
		"error": map[string]any{"message": "Codex is at capacity", "codexErrorInfo": "serverOverloaded"}})
	failure, _, _, _, err = q.observeLatestFailure()
	if err != nil || failure != "capacity" || q.quotaLimitFailure() {
		t.Fatalf("overload: failure=%q quota=%v err=%v", failure, q.quotaLimitFailure(), err)
	}
	// No completion time: never claimed as fresh.
	turn.Store(map[string]any{"id": "untimed", "status": "failed",
		"error": map[string]any{"message": "limit", "codexErrorInfo": "usageLimitExceeded"}})
	if _, _, _, _, err = q.observeLatestFailure(); err != nil || q.quotaLimitFailure() {
		t.Fatalf("untimed limit claimed as fresh: %v", err)
	}
}

type quotaFailureQueue struct {
	nativeDelivery
	quota bool
}

func (q quotaFailureQueue) watchdogFailure() (string, string, error) { return "capacity", "", nil }
func (q quotaFailureQueue) quotaLimitFailure() bool                  { return q.quota }

func TestReceiverReportsCodexQuotaLimit(t *testing.T) {
	for _, quota := range []bool{true, false} {
		var activity map[string]any
		client := &sessionClient{id: "session", http: &http.Client{Transport: roundTripFunc(func(req *http.Request) (*http.Response, error) {
			if strings.HasSuffix(req.URL.Path, "/watchdog/activity") {
				_ = json.NewDecoder(req.Body).Decode(&activity)
			}
			return &http.Response{StatusCode: 200, Header: make(http.Header), Body: io.NopCloser(strings.NewReader(`{}`))}, nil
		})}}
		receiver := &autoReceiver{client: client, tracker: newChannelTracker(client), queue: quotaFailureQueue{quota: quota}}
		if err := receiver.observeFailure(context.Background(), "native"); err != nil {
			t.Fatal(err)
		}
		if activity["failure"] != "capacity" || (activity["quota_limit"] == true) != quota {
			t.Fatalf("quota=%v: activity %v", quota, activity)
		}
	}
}

// The structured codexErrorInfo decides before any text match (codex 0.172
// changed its limit and spend texts); text only classifies errors without a
// known variant.
func TestCodexFailureClassificationPrefersTheStructuredError(t *testing.T) {
	var turn atomic.Value
	turn.Store(map[string]any{"id": "seed", "status": "completed"})
	socket := codexTurnServer(t, &turn)
	q, err := openNativeQueue(context.Background(), socket)
	if err != nil {
		t.Fatal(err)
	}
	defer q.close()
	q.thread = "native"
	for i, tc := range []struct {
		err       map[string]any
		failure   string
		transient bool
	}{
		{map[string]any{"message": "You've hit your usage limit. Upgrade to Plus to continue using Codex", "codexErrorInfo": "usageLimitExceeded"}, "capacity", false},
		{map[string]any{"message": "Rate limit reached", "codexErrorInfo": "rateLimitExceeded"}, "capacity", false},
		{map[string]any{"message": "Codex is currently experiencing high load.", "codexErrorInfo": "serverOverloaded"}, "capacity", true},
		{map[string]any{"message": "Flex capacity unavailable.", "codexErrorInfo": "flexUnavailable"}, "capacity", true},
		{map[string]any{"message": "You hit your spend cap set in your workspace. Increase your spend cap to continue.", "codexErrorInfo": "organizationSpendLimitExceeded"}, "blocked", false},
		{map[string]any{"message": "Your workspace is out of credits. Add credits to continue.", "codexErrorInfo": "projectSpendLimitExceeded"}, "blocked", false},
		{map[string]any{"message": "key has reached its spend limit.", "codexErrorInfo": "apiKeySpendLimitExceeded"}, "blocked", false},
		{map[string]any{"message": "session budget exceeded", "codexErrorInfo": "sessionBudgetExceeded"}, "blocked", false},
		// A structured variant the table does not name falls back to the text.
		{map[string]any{"message": "stream error: 429 usage limit", "codexErrorInfo": map[string]any{"httpConnectionFailed": map[string]any{"httpStatusCode": 429}}}, "capacity", false},
		// Older releases without the structured field.
		{map[string]any{"message": "Your workspace is out of credits. Ask your workspace owner to refill in order to continue."}, "blocked", false},
		{map[string]any{"message": "Selected model is at capacity. Please try a different model."}, "capacity", true},
		{map[string]any{"message": "something else broke", "codexErrorInfo": "other"}, "crash", false},
	} {
		turn.Store(map[string]any{"id": fmt.Sprintf("turn-%d", i), "status": "failed", "completedAt": time.Now().Unix(), "error": tc.err})
		failure, _, transient, _, err := q.observeLatestFailure()
		if err != nil || failure != tc.failure || transient != tc.transient {
			t.Errorf("%v: failure=%q transient=%v err=%v, want %q transient=%v", tc.err, failure, transient, err, tc.failure, tc.transient)
		}
		if quota := q.quotaLimitFailure(); quota != (tc.err["codexErrorInfo"] == "usageLimitExceeded") {
			t.Errorf("%v: quota_limit=%v", tc.err, quota)
		}
	}
}

// cxx 0.9.223: Codex's structured `unauthorized` (the provider rejected the
// login, 401) is `auth` when this connection saw the turn fail; a receiver
// started again after a switch finds the old account's failed turn first
// and keeps the `blocked` of before for it.
func TestCodexQueueReportsAFreshRejectedLoginAsAuth(t *testing.T) {
	unauthorized := func(id string, completed time.Time) map[string]any {
		return map[string]any{"id": id, "status": "failed", "completedAt": completed.Unix(),
			"error": map[string]any{"message": "Your access token could not be refreshed. Please log out and sign in again.", "codexErrorInfo": "unauthorized"}}
	}
	var turn atomic.Value
	turn.Store(unauthorized("before", time.Now().Add(-time.Minute)))
	socket := codexTurnServer(t, &turn)
	q, err := openNativeQueue(context.Background(), socket)
	if err != nil {
		t.Fatal(err)
	}
	defer q.close()
	q.thread = "native"
	if failure, _, _, _, err := q.observeLatestFailure(); err != nil || failure != "blocked" {
		t.Fatalf("historical rejection: failure=%q err=%v", failure, err)
	}
	turn.Store(unauthorized("now", time.Now()))
	if failure, _, _, _, err := q.observeLatestFailure(); err != nil || failure != "auth" {
		t.Fatalf("fresh rejection: failure=%q err=%v", failure, err)
	}
	// A spend cap still waits for a person.
	turn.Store(map[string]any{"id": "cap", "status": "failed", "completedAt": time.Now().Unix(),
		"error": map[string]any{"message": "You hit your spend cap", "codexErrorInfo": "projectSpendLimitExceeded"}})
	if failure, _, _, _, err := q.observeLatestFailure(); err != nil || failure != "blocked" {
		t.Fatalf("spend cap: failure=%q err=%v", failure, err)
	}
}

type authFailureQueue struct{ nativeDelivery }

func (authFailureQueue) watchdogFailure() (string, string, error) { return "auth", "", nil }

// An `auth` failure is reported even without a watchdog protecting the
// session: the server uses it to move the scope off the rejected login.
func TestReceiverReportsARejectedLoginUnprotected(t *testing.T) {
	var activity map[string]any
	client := &sessionClient{id: "session", http: &http.Client{Transport: roundTripFunc(func(req *http.Request) (*http.Response, error) {
		answer := `{}`
		if strings.HasSuffix(req.URL.Path, "/watchdog/activity") {
			_ = json.NewDecoder(req.Body).Decode(&activity)
		}
		if strings.HasSuffix(req.URL.Path, "/watchdog/get") {
			answer = `{"watchdog":null}`
		}
		return &http.Response{StatusCode: 200, Header: make(http.Header), Body: io.NopCloser(strings.NewReader(answer))}, nil
	})}}
	receiver := &autoReceiver{client: client, tracker: newChannelTracker(client), queue: authFailureQueue{}}
	if err := receiver.observeFailure(context.Background(), "native"); err != nil {
		t.Fatal(err)
	}
	if activity["failure"] != "auth" || activity["native_session_id"] != "native" {
		t.Fatalf("rejected login not reported: %v", activity)
	}
}
