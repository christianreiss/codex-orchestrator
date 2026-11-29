package agentportal

import (
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

// The Kimi restart confirms its successor by a SessionStart report of the
// exact native session after the restart began; an earlier report or another
// session proves nothing.
func TestNativeSessionReportedSinceNeedsALaterReportOfThatSession(t *testing.T) {
	t.Setenv("HOME", t.TempDir())
	t.Setenv("CXX_AGENT_MESSAGING_MESSAGE_ID", "")
	id := "session_22222222-2222-4222-8222-222222222222"
	broker := &Broker{session: &Session{ID: "session", Engine: "kimi", receiverAllowed: true}}
	runtime := &ConnectionRuntime{broker: broker}
	report := func(native string) {
		response := httptest.NewRecorder()
		broker.ServeHTTP(response, httptest.NewRequest(http.MethodPost, "/host/agent-sessions/session/receiver/native", strings.NewReader(`{"native_session_id":"`+native+`"}`)))
		if response.Code != 200 {
			t.Fatalf("report %s: %d %s", native, response.Code, response.Body)
		}
	}
	report(id)
	restart := time.Now().Add(time.Millisecond)
	time.Sleep(2 * time.Millisecond)
	if runtime.NativeSessionReportedSince(id, restart) {
		t.Fatal("a report from before the restart confirmed the successor")
	}
	report(id)
	if !runtime.NativeSessionReportedSince(id, restart) {
		t.Fatal("the successor's report was not seen")
	}
	if runtime.NativeSessionReportedSince("session_33333333-3333-4333-8333-333333333333", restart) || (*ConnectionRuntime)(nil).NativeSessionReportedSince(id, restart) {
		t.Fatal("another session or no portal confirmed the successor")
	}
}
