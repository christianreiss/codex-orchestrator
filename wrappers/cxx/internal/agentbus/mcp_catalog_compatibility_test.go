package agentbus

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// Every locally exposed tool is dispatched against a fake broker. No real
// peer, portal, schedule or fleet state is touched by this catalogue sweep.
func TestMCPCatalogCompatibility(t *testing.T) {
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
			Properties map[string]map[string]any `json:"properties"`
			Required   []string                  `json:"required"`
		} `json:"inputSchema"`
	}
	if err := json.Unmarshal(toolCatalogJSON(), &catalog); err != nil {
		t.Fatal(err)
	}
	if len(catalog) != 81 {
		t.Fatalf("review new tools: got %d", len(catalog))
	}
	// Optional export lets the real Grok MCP doctor load exactly this catalogue
	// from a disposable local server without provider credentials.
	if path := os.Getenv("CXX_MCP_CATALOG_EXPORT"); path != "" {
		if err := os.WriteFile(path, toolCatalogJSON(), 0600); err != nil {
			t.Fatal(err)
		}
	}
	for _, tool := range catalog {
		t.Run(tool.Name, func(t *testing.T) {
			args := map[string]any{}
			for _, key := range tool.Schema.Required {
				args[key] = "fixture"
			}
			switch tool.Name {
			case "agent_subscribe", "agent_unsubscribe", "agent_publish":
				args["topic"] = "group:fixture"
			case "agent_conf_join":
				args["conference_id"] = "fixture"
			case "agent_conf_invite":
				args["to"] = []any{"agent:fixture"}
			case "agent_receiver_status":
				args["status"] = "working"
			case "account_switch":
				args["target"] = "auto"
			case "agent_attachment_upload":
				path := t.TempDir() + "/fixture.txt"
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
			}
			for _, fail := range []bool{false, true} {
				ctx, cancel := context.WithCancel(context.Background())
				defer cancel()
				requests := 0
				client := &sessionClient{id: "fixture", http: &http.Client{Transport: roundTripFunc(func(req *http.Request) (*http.Response, error) {
					requests++
					code, body := 200, `{}`
					if tool.Name == "agent_accept" {
						if strings.HasSuffix(req.URL.Path, "/claim") {
							body = `{"delivery":{"message_id":"` + explicitMessage + `","work_kind":"request"}}`
						} else {
							body = `{"message":{"status":"accepted"}}`
						}
					}
					if tool.Name == "agent_attachment_get" {
						body = `{"done":true,"content_b64":"Zml4dHVyZQ=="}`
					}
					if fail {
						code, body = 400, `{"error":"fixture service failure"}`
					}
					return &http.Response{StatusCode: code, Header: make(http.Header), Body: io.NopCloser(strings.NewReader(body))}, nil
				})}}
				tracker := newChannelTracker(client)
				if tool.Name == "agent_accept" {
					tracker.receiver = &autoReceiver{client: client, tracker: tracker, connected: true, lastBeatOK: time.Now(), sources: []string{"peer"}, generation: "fixture", connectionOwned: true}
				}
				if tool.Name == "agent_task_result" {
					tracker.track(ctx, "fixture", "fixture-claim")
				}
				if tool.Name == "agent_receiver_reply" || tool.Name == "agent_receiver_status" {
					tracker.receiver = &autoReceiver{client: client, pendingPortal: map[string]any{"message_id": "fixture"}}
				}
				params, _ := json.Marshal(map[string]any{"name": tool.Name, "arguments": args})
				result := handleMCPRequest(ctx, client, mcpRequest{JSONRPC: "2.0", ID: json.RawMessage(`1`), Method: "tools/call", Params: params}, false, tracker)
				raw, err := json.Marshal(result)
				if err != nil {
					t.Fatal(err)
				}
				var wire struct {
					Error  any `json:"error"`
					Result struct {
						IsError bool `json:"isError"`
						Content []struct {
							Type string `json:"type"`
							Text string `json:"text"`
						} `json:"content"`
					} `json:"result"`
				}
				if err := json.Unmarshal(raw, &wire); err != nil {
					t.Fatal(err)
				}
				if wire.Error != nil || wire.Result.IsError != fail {
					t.Fatalf("fail=%v response=%s", fail, raw)
				}
				if len(wire.Result.Content) != 1 || wire.Result.Content[0].Type != "text" {
					t.Fatalf("invalid content: %s", raw)
				}
				if tool.Name == "agent_attachment_get" && !fail {
					var downloaded struct {
						Result struct {
							StructuredContent struct {
								Path string `json:"local_path"`
							} `json:"structuredContent"`
						} `json:"result"`
					}
					_ = json.Unmarshal(raw, &downloaded)
					if downloaded.Result.StructuredContent.Path != "" {
						t.Cleanup(func() { _ = os.RemoveAll(filepath.Dir(downloaded.Result.StructuredContent.Path)) })
					}
				}
				if requests == 0 {
					t.Fatalf("handler never reached fake broker: %s", raw)
				}
				cancel()
			}
		})
	}
}

// Claude Code's plan mode asks before every MCP tool without readOnlyHint, so a
// read must carry it and a write must not.
func TestMCPCatalogMarksReadOnlyTools(t *testing.T) {
	var catalog []struct {
		Name        string `json:"name"`
		Annotations struct {
			ReadOnlyHint bool `json:"readOnlyHint"`
		} `json:"annotations"`
	}
	if err := json.Unmarshal(toolCatalogJSON(), &catalog); err != nil {
		t.Fatal(err)
	}
	marked := 0
	for _, tool := range catalog {
		if tool.Annotations.ReadOnlyHint != readOnlyTools[tool.Name] {
			t.Errorf("%s: readOnlyHint %v", tool.Name, tool.Annotations.ReadOnlyHint)
		}
		if tool.Annotations.ReadOnlyHint {
			marked++
		}
		if mcpTools[tool.Name].notSentSafe && !tool.Annotations.ReadOnlyHint {
			t.Errorf("%s is declared read-only in mcpTools but not marked", tool.Name)
		}
	}
	if marked != len(readOnlyTools) {
		t.Errorf("readOnlyTools names %d tools, %d are served", len(readOnlyTools), marked)
	}
}
