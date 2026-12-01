package agentbus

import (
	"bytes"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"sync/atomic"
	"testing"
)

func TestSelfCommandReadsCurrentBinding(t *testing.T) {
	t.Setenv("CXX_AGENT_NAME", "Launch")
	var calls atomic.Int32
	commandBroker(t, func(w http.ResponseWriter, r *http.Request) {
		if r.Method != "POST" || r.URL.Path != "/host/agent-sessions/fixture-session/agent-messaging/self" {
			t.Errorf("unexpected lookup: %s %s", r.Method, r.URL.Path)
		}
		name := "First"
		if calls.Add(1) > 1 {
			name = "Rebound"
		}
		fmt.Fprintf(w, `{"name":%q,"session_id":"fixture-session"}`, name)
	})
	for _, currentName := range []string{"First", "Rebound"} {
		var out, errs bytes.Buffer
		if code := RunCommand([]string{"self"}, nil, &out, &errs, "dev"); code != 0 {
			t.Fatalf("self: exit %d: %s", code, &errs)
		}
		var got map[string]any
		if json.Unmarshal(out.Bytes(), &got) != nil || got["name"] != currentName || got["session_id"] != "fixture-session" {
			t.Fatalf("wrong identity: %s", &out)
		}
	}
	t.Setenv(envSocket, "")
	if code := RunCommand([]string{"self"}, nil, io.Discard, io.Discard, "dev"); code == 0 {
		t.Fatal("returned an identity without a managed session")
	}
}
