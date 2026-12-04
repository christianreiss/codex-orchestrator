package communicator

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/config"
)

const notSentSentence = "CoCo communicator is reconnecting to the orchestrator; the request was not sent and may be retried shortly."

type notSentReply struct {
	Error struct {
		Message string
		Data    struct {
			Code            string
			Status          int    `json:"http_status"`
			Unknown         bool   `json:"outcome_unknown"`
			Retryable       bool   `json:"retryable"`
			Cause           string `json:"cause"`
			HandshakeStatus int    `json:"handshake_http_status"`
			Since           string `json:"disconnected_since"`
			LastAttempt     string `json:"last_attempt_at"`
			FailedAttempts  int    `json:"failed_attempts"`
		}
	}
}

func decodeNotSent(t *testing.T, status int, body string) (notSentReply, string) {
	t.Helper()
	raw := mcpFailure(mcpRequest{id: json.RawMessage(`7`)}, status, nil, []byte(body))
	var reply notSentReply
	if err := json.Unmarshal(raw, &reply); err != nil {
		t.Fatal(err)
	}
	return reply, string(raw)
}

// Feedback 34e0c74b: three git_join calls answered only "reconnecting, retry
// shortly" while the server refused the handshake with HTTP 502 for minutes.
// The body below is what an owner sent before it reported structured outage
// fields (the reporter's owner was a stale 0.9.215): the cause is in the
// message text, next to bytes of the proxy's answer that must not travel on.
func TestNotSentFailureNamesTheHandshakeStatusOfALegacyOwner(t *testing.T) {
	body := `{"error":{"code":"communicator_unavailable","message":"communicator_unavailable: communicator handshake rejected: HTTP 502 <html><head><title>502 Bad Gateway</title></head> secret https://user:pw@orchestrator.example/host"}}`
	reply, raw := decodeNotSent(t, http.StatusServiceUnavailable, body)
	data := reply.Error.Data
	if data.Code != "communicator_unavailable" || data.Status != 503 || data.Unknown || !data.Retryable {
		t.Fatalf("the not-sent contract changed: %s", raw)
	}
	if !strings.Contains(reply.Error.Message, notSentSentence) {
		t.Fatalf("the established sentence is gone: %s", reply.Error.Message)
	}
	if data.Cause != "handshake_rejected" || data.HandshakeStatus != 502 || !strings.Contains(reply.Error.Message, "HTTP 502") {
		t.Fatalf("the 502 behind the outage stays hidden: %s", raw)
	}
	if data.Since != "" || data.LastAttempt != "" || data.FailedAttempts != 0 {
		t.Fatalf("timing was invented for an owner that reports none: %s", raw)
	}
	for _, leak := range []string{"secret", "html", "Bad Gateway", "https://", "user:pw", "orchestrator.example"} {
		if strings.Contains(raw, leak) {
			t.Fatalf("owner error text %q reached the model: %s", leak, raw)
		}
	}
}

// A current owner says since when and how often it failed. Only typed,
// validated values travel on: a field that is not what it claims is dropped.
func TestNotSentFailureForwardsOnlyValidatedOutageFields(t *testing.T) {
	body := `{"error":{"code":"communicator_unavailable","message":"communicator_unavailable: secret"},
		"connection":{"cause":"handshake_rejected","handshake_http_status":502,"disconnected_since":"2026-11-28T16:06:02Z","last_attempt_at":"2026-11-28T17:09:58+01:00","failed_attempts":14}}`
	reply, raw := decodeNotSent(t, http.StatusServiceUnavailable, body)
	data := reply.Error.Data
	if data.Cause != "handshake_rejected" || data.HandshakeStatus != 502 || data.Since != "2026-11-28T16:06:02Z" || data.LastAttempt != "2026-11-28T16:09:58Z" || data.FailedAttempts != 14 {
		t.Fatalf("outage fields lost or not normalized to UTC: %s", raw)
	}
	for _, want := range []string{notSentSentence, "HTTP 502", "since 2026-11-28T16:06:02Z", "last attempt 2026-11-28T16:09:58Z", "14 failed attempts"} {
		if !strings.Contains(reply.Error.Message, want) {
			t.Fatalf("message lacks %q: %s", want, reply.Error.Message)
		}
	}
	if strings.Contains(raw, "secret") {
		t.Fatalf("owner error text reached the model: %s", raw)
	}

	hostile := `{"error":{"code":"communicator_unavailable"},
		"connection":{"cause":"secret https://user:pw@x","handshake_http_status":99999,"disconnected_since":"secret","last_attempt_at":{"secret":1},"failed_attempts":-3}}`
	reply, raw = decodeNotSent(t, http.StatusServiceUnavailable, hostile)
	data = reply.Error.Data
	if data.Cause != "" || data.HandshakeStatus != 0 || data.Since != "" || data.LastAttempt != "" || data.FailedAttempts != 0 || strings.Contains(raw, "secret") {
		t.Fatalf("unvalidated outage fields were forwarded: %s", raw)
	}
	if reply.Error.Message != notSentSentence || !data.Retryable || data.Code != "communicator_unavailable" {
		t.Fatalf("an unexplained outage must keep the plain not-sent answer: %s", raw)
	}
}

// Every cause has fixed wording; none of them may read as another one.
func TestNotSentFailureDistinguishesCauses(t *testing.T) {
	for name, tc := range map[string]struct {
		message, cause, want string
		status               int
	}{
		"owner stopping":       {"communicator_unavailable: communicator is stopping at the server's request", "owner_stopping", "local communicator owner is stopping", 0},
		"handshake timeout":    {"communicator_unavailable: communicator handshake timeout", "handshake_timeout", "does not answer the communicator handshake", 0},
		"refused, no status":   {"communicator_unavailable: communicator handshake rejected", "handshake_rejected", "refuses the communicator handshake", 0},
		"connection lost":      {"communicator_unavailable: control connection disconnected", "connection_lost", "control connection was lost", 0},
		"key refused":          {"communicator_unavailable: communicator handshake rejected: HTTP 403 communicator_disabled (off)", "handshake_rejected", "HTTP 403", 403},
		"unclassified network": {"communicator_unavailable: dial tcp 10.0.0.1:443: connect: no route to host", "", "", 0},
		"plain":                {"communicator_unavailable", "", "", 0},
	} {
		t.Run(name, func(t *testing.T) {
			body, _ := json.Marshal(map[string]any{"error": map[string]string{"code": "communicator_unavailable", "message": tc.message}})
			reply, raw := decodeNotSent(t, http.StatusServiceUnavailable, string(body))
			data := reply.Error.Data
			if data.Cause != tc.cause || data.HandshakeStatus != tc.status || !data.Retryable || !strings.Contains(reply.Error.Message, notSentSentence) {
				t.Fatalf("cause %q status %d: %s", data.Cause, data.HandshakeStatus, raw)
			}
			if tc.want != "" && !strings.Contains(reply.Error.Message, tc.want) {
				t.Fatalf("message lacks %q: %s", tc.want, reply.Error.Message)
			}
			if tc.cause != "handshake_rejected" && strings.Contains(reply.Error.Message, "HTTP ") {
				t.Fatalf("a %q outage reads as a refused handshake: %s", tc.cause, reply.Error.Message)
			}
			if strings.Contains(raw, "10.0.0.1") || strings.Contains(raw, "(off)") {
				t.Fatalf("owner error text reached the model: %s", raw)
			}
		})
	}
}

// Only the definitive not-sent answer explains itself. A 503 that came back
// through the control channel, or an unknown outcome, says nothing new.
func TestOutageDetailStaysWithTheNotSentAnswer(t *testing.T) {
	connection := `"connection":{"cause":"handshake_rejected","handshake_http_status":502,"failed_attempts":3}`
	for name, tc := range map[string]struct {
		status int
		body   string
	}{
		"upstream 500":    {500, `{"error":{"code":"communicator_unavailable","message":"communicator_unavailable: communicator handshake rejected: HTTP 502"},` + connection + `}`},
		"unknown outcome": {409, `{"error":{"code":"communicator_outcome_unknown","message":"communicator handshake rejected: HTTP 502"},` + connection + `}`},
	} {
		t.Run(name, func(t *testing.T) {
			reply, raw := decodeNotSent(t, tc.status, tc.body)
			if reply.Error.Data.Retryable || reply.Error.Data.Cause != "" || reply.Error.Data.HandshakeStatus != 0 || strings.Contains(reply.Error.Message, "502") {
				t.Fatalf("outage detail attached to an answer that is not a definitive not-sent: %s", raw)
			}
		})
	}
}

// The owner's own 503 for a request that never reached the control channel
// carries the outage as typed fields, and its status reports the same facts.
func TestOwnerReportsWhyAndSinceWhenTheControlConnectionIsDown(t *testing.T) {
	since := time.Date(2026, 11, 28, 16, 6, 2, 0, time.UTC)
	last := time.Now() // inside reconnectSpacing: the wait ends at once
	s := newTestServer(14, last)
	s.cfg = &config.Config{Orchestrator: config.Orchestrator{BaseURL: "http://127.0.0.1:1"}}
	s.mu.Lock()
	s.downSince = since
	s.noteFailureLocked(&handshakeRefusal{Status: 502, detail: "<html>502 Bad Gateway secret</html>"})
	s.mu.Unlock()

	w := httptest.NewRecorder()
	s.ServeHTTP(w, httptest.NewRequest("POST", "/mcp", strings.NewReader(`{"jsonrpc":"2.0","id":7,"method":"tools/call","params":{"name":"git_join"}}`)))
	if w.Code != http.StatusServiceUnavailable {
		t.Fatalf("answered %d %s", w.Code, w.Body.String())
	}
	var body struct {
		Error struct {
			Code, Message string
		}
		Connection connectionOutage
	}
	if err := json.Unmarshal(w.Body.Bytes(), &body); err != nil {
		t.Fatal(err)
	}
	if body.Error.Code != "communicator_unavailable" || !strings.HasPrefix(body.Error.Message, "communicator_unavailable: communicator handshake rejected: HTTP 502") {
		t.Fatalf("the established 503 body changed: %s", w.Body.String())
	}
	want := connectionOutage{Cause: "handshake_rejected", HandshakeStatus: 502, Since: "2026-11-28T16:06:02Z", LastAttempt: last.UTC().Format(time.RFC3339), FailedAttempts: 14}
	if body.Connection != want {
		t.Fatalf("outage %+v, want %+v", body.Connection, want)
	}

	reply, raw := decodeNotSent(t, w.Code, w.Body.String())
	if reply.Error.Data.HandshakeStatus != 502 || reply.Error.Data.Since != "2026-11-28T16:06:02Z" || reply.Error.Data.FailedAttempts != 14 || strings.Contains(raw, "secret") || strings.Contains(raw, "html") {
		t.Fatalf("the model-facing answer lost the outage or leaked the detail: %s", raw)
	}

	rec := httptest.NewRecorder()
	s.ServeHTTP(rec, httptest.NewRequest("GET", "http://communicator.local/_comm/status", nil))
	var status map[string]any
	if err := json.Unmarshal(rec.Body.Bytes(), &status); err != nil {
		t.Fatal(err)
	}
	if status["connected"] != false || status["disconnected_since"] != "2026-11-28T16:06:02Z" || status["failed_attempts"] != float64(14) {
		t.Fatalf("status hides since when the connection is down: %s", rec.Body.String())
	}
}

// The outage begins with the first failure and ends with the next connection.
func TestOutageClockStartsAtTheFirstFailureOnly(t *testing.T) {
	s := newTestServer(0, time.Time{})
	first := time.Now().Add(-10 * time.Minute)
	s.mu.Lock()
	s.noteAttemptFailedLocked(errorString("communicator handshake timeout"), first)
	s.noteAttemptFailedLocked(errorString("communicator handshake timeout"), first.Add(time.Minute))
	outage := s.outageLocked()
	s.mu.Unlock()
	if outage == nil || outage.Since != first.UTC().Format(time.RFC3339) || outage.FailedAttempts != 2 || outage.Cause != "handshake_timeout" {
		t.Fatalf("outage %+v", outage)
	}
	s.mu.Lock()
	s.noteConnectedLocked(time.Now())
	outage = s.outageLocked()
	s.mu.Unlock()
	if outage != nil || s.failures != 0 || s.lastError != "" {
		t.Fatalf("a connected owner still reports an outage: %+v", outage)
	}
}

type errorString string

func (e errorString) Error() string { return string(e) }
