package agentbus

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"reflect"
	"strings"
	"testing"
)

// Explicit contract table: adding a dispatcher entry requires reviewing its
// route, payload preservation and refusal semantics, not just a generic 200.
func TestCoordinationAndRoleToolsPreserveSessionRequestsAndFences(t *testing.T) {
	routes := map[string]string{
		"agent_chat_list": "chats/list", "agent_chat_read": "chats/read", "agent_chat_send": "chats/send",
		"agent_context_get": "context/get", "agent_context_update": "context/update",
		"agent_room_list": "rooms/list", "agent_room_read": "rooms/read", "agent_room_send": "rooms/send",
		"agent_git_remote": "git/remote", "resource_claim_acquire": "claims/acquire",
		"resource_claim_status": "claims/status", "resource_claim_release": "claims/release",
		"agent_role_activate": "roles/activate", "agent_role_current": "roles/current",
		"agent_role_release": "roles/release", "agent_role_propose": "roles/propose",
		"agent_role_proposals": "roles/proposals", "agent_role_review": "roles/review",
	}
	if len(routes) != len(coordinationPaths)+len(rolePaths) {
		t.Fatal("review new coordination/role dispatchers")
	}
	for name, route := range routes {
		t.Run(name, func(t *testing.T) {
			args := map[string]any{
				"client_request_id": "a9ba60e7-e2ad-4416-a682-88d25d588189",
				"args":              map[string]any{"worktree_path": "/fixture/repo", "branch": "main"},
			}
			for _, status := range []int{200, 409} {
				requests := 0
				client := &sessionClient{id: "fixture-session", http: &http.Client{Transport: roundTripFunc(func(req *http.Request) (*http.Response, error) {
					requests++
					if req.Method != http.MethodPost || req.URL.Path != "/host/agent-sessions/fixture-session/agent-messaging/"+route {
						t.Fatalf("wrong session route: %s %s", req.Method, req.URL.Path)
					}
					var sent map[string]any
					if err := json.NewDecoder(req.Body).Decode(&sent); err != nil || !reflect.DeepEqual(sent, args) {
						t.Fatalf("request changed: %#v, %v", sent, err)
					}
					body := `{"marker":"fixture-response"}`
					if status == 409 {
						body = `{"error":{"code":"fixture_fenced","message":"Original owner required"}}`
					}
					return &http.Response{StatusCode: status, Header: make(http.Header), Body: io.NopCloser(strings.NewReader(body))}, nil
				})}}
				out, err := callMCPTool(context.Background(), client, newChannelTracker(client), name, args)
				if status == 200 {
					if err != nil || out["marker"] != "fixture-response" {
						t.Fatalf("lost response: %#v %v", out, err)
					}
				} else {
					var fenced *APIError
					if !errors.As(err, &fenced) || fenced.Status != 409 || fenced.Code != "fixture_fenced" {
						t.Fatalf("lost owner fence: %v", err)
					}
				}
				if requests != 1 {
					t.Fatalf("ambiguous operation replayed: %d requests", requests)
				}
			}
		})
	}
}

// Native clients see one flattened resource object; the per-kind host selector
// must stay visible in the catalog because the server rejects fqdn on
// path/git/service and host_id on remote.
func TestResourceClaimSchemaNamesPerKindHostSelector(t *testing.T) {
	var catalog []struct {
		Name        string `json:"name"`
		Description string `json:"description"`
		Schema      struct {
			Properties map[string]struct {
				Items struct {
					Properties map[string]map[string]any `json:"properties"`
				} `json:"items"`
			} `json:"properties"`
		} `json:"inputSchema"`
	}
	if err := json.Unmarshal(toolCatalogJSON(), &catalog); err != nil {
		t.Fatal(err)
	}
	for _, tool := range catalog {
		if tool.Name != "resource_claim_acquire" {
			continue
		}
		for _, want := range []string{"service {host_id, service}", "remote {fqdn, service}", "fqdn with path, git or service is rejected"} {
			if !strings.Contains(tool.Description, want) {
				t.Fatalf("description lost %q", want)
			}
		}
		props := tool.Schema.Properties["resources"].Items.Properties
		if d, _ := props["host_id"]["description"].(string); !strings.Contains(d, "path, git or service only") {
			t.Fatalf("host_id description=%q", d)
		}
		if d, _ := props["fqdn"]["description"].(string); !strings.Contains(d, "kind remote only") {
			t.Fatalf("fqdn description=%q", d)
		}
		return
	}
	t.Fatal("resource_claim_acquire missing")
}

// related_work_id is checked against the recipient of the send or reply; the
// schema must say so, and how to name third-party work instead (feedback
// 66d31f39).
func TestRelatedWorkIDSchemaNamesRecipientScope(t *testing.T) {
	var catalog []struct {
		Name   string `json:"name"`
		Schema struct {
			Properties map[string]map[string]any `json:"properties"`
		} `json:"inputSchema"`
	}
	if err := json.Unmarshal(toolCatalogJSON(), &catalog); err != nil {
		t.Fatal(err)
	}
	seen := map[string]bool{}
	for _, tool := range catalog {
		if tool.Name != "agent_send" && tool.Name != "agent_reply" {
			continue
		}
		seen[tool.Name] = true
		d, _ := tool.Schema.Properties["related_work_id"]["description"].(string)
		for _, want := range []string{"Optional", "TO THE RECIPIENT of this message", "agent_messaging_message_not_found", "omit this field"} {
			if !strings.Contains(d, want) {
				t.Fatalf("%s related_work_id description lost %q: %q", tool.Name, want, d)
			}
		}
	}
	if !seen["agent_send"] || !seen["agent_reply"] {
		t.Fatalf("tools missing: %v", seen)
	}
}

// A message id is readable only by its two participants; the tool must say so
// before an agent hands a bare id to a third peer (feedback 8625abd9).
func TestMessageGetDescriptionNamesParticipantScope(t *testing.T) {
	var catalog []struct {
		Name        string `json:"name"`
		Description string `json:"description"`
	}
	if err := json.Unmarshal(toolCatalogJSON(), &catalog); err != nil {
		t.Fatal(err)
	}
	for _, tool := range catalog {
		if tool.Name != "agent_message_get" {
			continue
		}
		for _, want := range []string{"two participants", "agent_messaging_message_not_found", "full text"} {
			if !strings.Contains(tool.Description, want) {
				t.Fatalf("agent_message_get description lost %q: %q", want, tool.Description)
			}
		}
		return
	}
	t.Fatal("agent_message_get missing")
}
