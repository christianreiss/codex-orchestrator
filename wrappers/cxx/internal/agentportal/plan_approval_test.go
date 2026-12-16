package agentportal

import (
	"context"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

// The plan-approved hook reads the server's sentence through this broker path.
// Every failure is silent by design, so a broken link would look like a
// working feature: prove the path is admitted and reaches the server route.
func TestBrokerPlanApprovalAsksTheServerForTheSentence(t *testing.T) {
	t.Setenv("HOME", t.TempDir())
	for name, c := range map[string]struct {
		status int
		body   string
		want   string
	}{
		"sentence":     {http.StatusOK, `{"note":"Plans are on."}`, "Plans are on."},
		"module off":   {http.StatusOK, `{"note":null}`, ""},
		"older server": {http.StatusNotFound, `{"code":"not_found"}`, ""},
	} {
		t.Run(name, func(t *testing.T) {
			var asked, token string
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				asked, token = r.Method+" "+r.URL.Path, r.Header.Get("X-Agent-Bridge-Token")
				w.Header().Set("Content-Type", "application/json")
				w.WriteHeader(c.status)
				_, _ = io.WriteString(w, c.body)
			}))
			defer server.Close()
			broker := &Broker{ctx: context.Background(), session: &Session{
				ID: "session", Engine: "claude", BaseURL: server.URL, BridgeToken: "bridge", http: server.Client(), receiverAllowed: true,
			}}
			response := httptest.NewRecorder()
			broker.ServeHTTP(response, httptest.NewRequest(http.MethodPost, "/host/agent-sessions/session/receiver/plan-approval", strings.NewReader(`{}`)))
			if response.Code != http.StatusOK || strings.TrimSpace(response.Body.String()) != `{"note":"`+c.want+`"}` {
				t.Fatalf("broker answered %d %s", response.Code, response.Body)
			}
			if asked != "POST /host/agent-sessions/session/agent-messaging/plan-approval-note" || token != "bridge" {
				t.Fatalf("server call %q token %q", asked, token)
			}
		})
	}
}
