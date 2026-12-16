package agentbus

import (
	"bytes"
	"encoding/json"
	"io"
	"net"
	"net/http"
	"path/filepath"
	"strings"
	"testing"
)

func approvalBroker(t *testing.T, status int, body string) *int {
	t.Helper()
	socket := filepath.Join(socketFixtureDir(t), "broker.sock")
	listener, err := net.Listen("unix", socket)
	if err != nil {
		t.Fatal(err)
	}
	calls := new(int)
	server := &http.Server{Handler: http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
		if strings.HasSuffix(req.URL.Path, "/receiver/plan-approval") {
			*calls++
		}
		w.WriteHeader(status)
		_, _ = io.WriteString(w, body)
	})}
	t.Cleanup(func() { _ = server.Close() })
	go func() { _ = server.Serve(listener) }()
	t.Setenv(envSocket, socket)
	t.Setenv(envSessionID, "plan-session")
	return calls
}

func runPlanApproved(t *testing.T, input string) string {
	t.Helper()
	var out bytes.Buffer
	if code := RunCommand([]string{"plan-approved"}, strings.NewReader(input), &out, io.Discard, "test"); code != 0 {
		t.Fatalf("hook exit code %d", code)
	}
	return out.String()
}

const approvalInput = `{"hook_event_name":"PostToolUse","tool_name":"ExitPlanMode","session_id":"native-session","tool_response":{"plan":"Ship it."}}`

func TestPlanApprovedPrintsTheServerSentenceAsAdditionalContext(t *testing.T) {
	approvalBroker(t, http.StatusOK, `{"note":"Plans are on."}`)
	var hook struct {
		Output struct {
			Event   string `json:"hookEventName"`
			Context string `json:"additionalContext"`
		} `json:"hookSpecificOutput"`
	}
	out := runPlanApproved(t, approvalInput)
	if err := json.Unmarshal([]byte(out), &hook); err != nil || hook.Output.Event != "PostToolUse" || hook.Output.Context != "Plans are on." {
		t.Fatalf("hook output: %q %v", out, err)
	}
}

func TestPlanApprovedStaysSilentWithoutASentence(t *testing.T) {
	for name, c := range map[string]struct {
		status int
		body   string
	}{
		"plans off":    {http.StatusOK, `{"note":""}`},
		"broker error": {http.StatusForbidden, `{"code":"broker_operation_forbidden"}`},
	} {
		t.Run(name, func(t *testing.T) {
			approvalBroker(t, c.status, c.body)
			if out := runPlanApproved(t, approvalInput); out != "" {
				t.Fatalf("expected no output, got %q", out)
			}
		})
	}
}

func TestPlanApprovedIgnoresSubagents(t *testing.T) {
	calls := approvalBroker(t, http.StatusOK, `{"note":"Plans are on."}`)
	if out := runPlanApproved(t, `{"tool_name":"ExitPlanMode","agent_id":"sub-1"}`); out != "" || *calls != 0 {
		t.Fatalf("subagent was told: %q (%d calls)", out, *calls)
	}
}
