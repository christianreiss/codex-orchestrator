package agentbus

import (
	"context"
	"encoding/json"
	"flag"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

var updateMCPGolden = flag.Bool("update-mcp-golden", false, "rewrite testdata/mcp_*.golden")

// The MCP tool surface is a wire contract with four engines. These goldens pin
// the exact bytes of tools/list and of every tool's answer to an upstream
// refusal, so a restructuring of the tool dispatch cannot change either.
func compareMCPGolden(t *testing.T, name string, got []byte) {
	t.Helper()
	path := filepath.Join("testdata", name)
	if *updateMCPGolden {
		if err := os.WriteFile(path, got, 0o644); err != nil {
			t.Fatal(err)
		}
		return
	}
	want, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	if string(want) != string(got) {
		gl, wl := strings.Split(string(got), "\n"), strings.Split(string(want), "\n")
		for i := 0; i < len(gl) && i < len(wl); i++ {
			if gl[i] != wl[i] {
				t.Fatalf("%s differs at line %d:\n got %q\nwant %q", path, i+1, gl[i], wl[i])
			}
		}
		t.Fatalf("%s differs in length: got %d lines, want %d", path, len(gl), len(wl))
	}
}

func TestMCPToolsListGolden(t *testing.T) {
	t.Setenv("CXX_AGENT_PORTAL_ENGINE", "")
	var out strings.Builder
	for _, channel := range []bool{false, true} {
		resp := handleMCPRequest(context.Background(), nil, mcpRequest{JSONRPC: "2.0", ID: json.RawMessage(`7`), Method: "tools/list"}, channel, nil)
		raw, err := json.MarshalIndent(resp, "", " ")
		if err != nil {
			t.Fatal(err)
		}
		fmt.Fprintf(&out, "# channel=%v\n%s\n", channel, raw)
	}
	t.Setenv("CXX_AGENT_PORTAL_ENGINE", "unsupported-engine")
	resp := handleMCPRequest(context.Background(), nil, mcpRequest{JSONRPC: "2.0", ID: json.RawMessage(`7`), Method: "tools/list"}, false, nil)
	raw, _ := json.MarshalIndent(resp, "", " ")
	fmt.Fprintf(&out, "# engine=unsupported-engine\n%s\n", raw)
	compareMCPGolden(t, "mcp_tools_list.golden", []byte(out.String()))
}

func TestMCPErrorAnswersGolden(t *testing.T) {
	compareMCPGolden(t, "mcp_error_answers.golden", []byte(mcpErrorAnswers(t)))
}

// The read-only tools classify a refusal before dispatch like quota_get and
// agent_list do: fixed "Not sent ... Retry shortly" wording plus the typed
// retryable fields (GOBUS-06). Their rows are pinned apart from the rest.
func TestMCPReadToolRefusalsGolden(t *testing.T) {
	var out strings.Builder
	for _, line := range strings.SplitAfter(mcpErrorAnswers(t), "\n") {
		parts := strings.SplitN(line, "\t", 3)
		if len(parts) == 3 && (parts[1] == "upstream-429-busy" || parts[1] == "upstream-503-unavailable") && mcpTools[parts[0]].notSentSafe {
			out.WriteString(line)
		}
	}
	compareMCPGolden(t, "mcp_error_answers_unified.golden", []byte(out.String()))
}

func mcpErrorAnswers(t *testing.T) string {
	t.Setenv("CXX_AGENT_PORTAL_ENGINE", "")
	previous := requestRebootAdapter
	requestRebootAdapter = func(ctx context.Context, client *sessionClient, args map[string]any, _ io.Writer) (map[string]any, error) {
		var out map[string]any
		err := client.post(ctx, "reboot/prepare", args, &out)
		return out, err
	}
	t.Cleanup(func() { requestRebootAdapter = previous })
	var catalog []struct {
		Name   string `json:"name"`
		Schema struct {
			Required []string `json:"required"`
		} `json:"inputSchema"`
	}
	if err := json.Unmarshal(toolCatalogJSON(), &catalog); err != nil {
		t.Fatal(err)
	}
	var out strings.Builder
	call := func(label string, client *sessionClient, tracker *channelTracker, params []byte) {
		ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		resp := handleMCPRequest(ctx, client, mcpRequest{JSONRPC: "2.0", ID: json.RawMessage(`1`), Method: "tools/call", Params: params}, false, tracker)
		raw, err := json.Marshal(resp)
		if err != nil {
			t.Fatal(err)
		}
		fmt.Fprintf(&out, "%s\t%s\n", label, raw)
	}
	refusals := []struct {
		label  string
		status int
		body   string
	}{
		{"upstream-400", 400, `{"error":"fixture service failure"}`},
		{"upstream-401", 401, `{"error":"unauthorized"}`},
		{"upstream-404", 404, `{"error":"not found"}`},
		{"upstream-409", 409, `{"error":"conflict","code":"fixture_conflict"}`},
		{"upstream-429-busy", 429, `{"error":"busy","code":"communicator_busy"}`},
		{"upstream-503-unavailable", 503, `{"error":"down","code":"communicator_unavailable"}`},
		{"upstream-503-plain", 503, `{"error":"deploying"}`},
	}
	plain := &sessionClient{id: "fixture", http: &http.Client{Transport: roundTripFunc(func(*http.Request) (*http.Response, error) {
		return nil, fmt.Errorf("unused")
	})}}
	call("unknown-tool", plain, newChannelTracker(plain), []byte(`{"name":"no_such_tool","arguments":{}}`))
	call("bad-arguments", plain, newChannelTracker(plain), []byte(`[1,2]`))
	for _, tool := range catalog {
		args := map[string]any{}
		for _, key := range tool.Schema.Required {
			args[key] = "fixture"
		}
		switch tool.Name {
		case "agent_subscribe", "agent_unsubscribe", "agent_publish":
			args["topic"] = "group:fixture"
			if tool.Name == "agent_publish" {
				args["client_message_id"] = "11111111-1111-4111-8111-111111111111"
			}
		case "agent_conf_join":
			args["conference_id"] = "fixture"
		case "agent_conf_invite":
			args["to"] = []any{"agent:fixture"}
		case "agent_receiver_status":
			args["status"] = "working"
		case "account_switch":
			args["target"] = "auto"
		case "agent_attachment_upload":
			path := filepath.Join(t.TempDir(), "fixture.txt")
			if err := os.WriteFile(path, []byte("fixture"), 0600); err != nil {
				t.Fatal(err)
			}
			args["path"] = path
			args["upload_id"] = "11111111-1111-4111-8111-111111111111"
			args["mime_type"] = "text/plain"
		case "agent_attachment_get":
			args["attachment_id"] = "11111111-1111-4111-8111-111111111111"
			args["variant"] = "transcript.json"
		case "agent_accept":
			args["message_id"], args["claim_id"] = explicitMessage, explicitClaim
		case "agent_task_result":
			args["task_result"] = map[string]any{"status": "succeeded", "summary": "fixture"}
		case "agent_send", "agent_request":
			args["client_message_id"] = "11111111-1111-4111-8111-111111111111"
		}
		params, _ := json.Marshal(map[string]any{"name": tool.Name, "arguments": args})
		for _, refusal := range refusals {
			client := &sessionClient{id: "fixture", http: &http.Client{Transport: roundTripFunc(func(req *http.Request) (*http.Response, error) {
				return &http.Response{StatusCode: refusal.status, Header: make(http.Header), Body: io.NopCloser(strings.NewReader(refusal.body))}, nil
			})}}
			tracker := newChannelTracker(client)
			switch tool.Name {
			case "agent_accept":
				tracker.receiver = &autoReceiver{client: client, tracker: tracker, connected: true, lastBeatOK: time.Now(), sources: []string{"peer"}, generation: "fixture", connectionOwned: true}
			case "agent_task_result":
				tracker.track(context.Background(), "fixture", "fixture-claim")
			case "agent_receiver_reply", "agent_receiver_status":
				tracker.receiver = &autoReceiver{client: client, pendingPortal: map[string]any{"message_id": "fixture"}}
			}
			call(tool.Name+"\t"+refusal.label, client, tracker, params)
		}
	}
	return out.String()
}
