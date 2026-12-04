package agentbus

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/testhome"
)

func TestMessagingSendRetryAdvice(t *testing.T) {
	for _, tool := range []string{"agent_send", "agent_request"} {
		for _, status := range []int{400, 403, 404, 409, 422, 408, 429, 500, 503, 0} {
			t.Run(tool+"/"+http.StatusText(status), func(t *testing.T) {
				client := &sessionClient{id: "private-session", http: &http.Client{Transport: roundTripFunc(func(req *http.Request) (*http.Response, error) {
					if status == 0 {
						return nil, errors.New("network down")
					}
					return &http.Response{StatusCode: status, Header: make(http.Header), Body: io.NopCloser(strings.NewReader(`{"message":"fixture rejection","code":"fixture_error"}`))}, nil
				})}}
				id := "fa240a0c-6bf4-4b1d-9a81-71746dbbda25"
				_, err := callMCPTool(context.Background(), client, nil, tool, map[string]any{"to": "Rita", "pin": "0123", "content": "fixture", "client_message_id": id})
				if err == nil {
					t.Fatal("expected error")
				}
				retry := status == 0 || status == 408 || status == 429 || status >= 500
				if strings.Contains(err.Error(), "retry the same") != retry {
					t.Fatal(err)
				}
				if retry && !strings.Contains(err.Error(), id) {
					t.Fatal("lost retry UUID", err)
				}
				if strings.Contains(err.Error(), "private-session") || strings.Contains(err.Error(), "/host/agent-sessions/") {
					t.Fatal("exposed internal session path", err)
				}
			})
		}
	}
}

func TestMCPDiscoveryPassesPageAndName(t *testing.T) {
	for _, scope := range []string{"project", "checkout"} {
		t.Run(scope, func(t *testing.T) {
			var body map[string]any
			client := &sessionClient{id: "fixture", http: &http.Client{Transport: roundTripFunc(func(req *http.Request) (*http.Response, error) {
				if !strings.HasSuffix(req.URL.Path, "/list") {
					t.Fatal(req.URL.Path)
				}
				if err := json.NewDecoder(req.Body).Decode(&body); err != nil {
					t.Fatal(err)
				}
				return &http.Response{StatusCode: 200, Header: make(http.Header), Body: io.NopCloser(strings.NewReader(`{"addresses":[],"total":51,"truncated":true,"next_offset":50}`))}, nil
			})}}
			result, err := callMCPTool(context.Background(), client, nil, "agent_list", map[string]any{"scope": scope, "online": true, "engine": "grok", "name": "Amelie", "limit": 25, "offset": 25})
			if err != nil {
				t.Fatal(err)
			}
			if body["scope"] != scope || body["include_offline"] != false || body["name"] != "Amelie" || body["engine"] != "grok" || body["limit"] != float64(25) || body["offset"] != float64(25) || result["next_offset"] != float64(50) {
				t.Fatal(body, result)
			}
		})
	}
}

func TestCheckoutScopeRejectsRemovedOrNonRepositoryRoots(t *testing.T) {
	repo, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	if out, err := exec.Command("git", "-C", repo, "init", "--quiet").CombinedOutput(); err != nil {
		t.Fatalf("git init: %s: %v", out, err)
	}
	for _, root := range []string{repo, filepath.Join(t.TempDir(), "removed"), t.TempDir()} {
		raw, err := json.Marshal(map[string]any{"checkout_root": root, "effective_scope": "checkout", "total": 0, "coverage": map[string]any{"limited": false}})
		if err != nil {
			t.Fatal(err)
		}
		client := &sessionClient{id: "session", http: &http.Client{Transport: roundTripFunc(func(*http.Request) (*http.Response, error) {
			return &http.Response{StatusCode: 200, Body: io.NopCloser(strings.NewReader(string(raw)))}, nil
		})}}
		_, err = callMCPTool(context.Background(), client, nil, "agent_list", map[string]any{"scope": "checkout"})
		if root == repo && err != nil {
			t.Fatal(err)
		}
		if root != repo && (err == nil || !strings.Contains(err.Error(), "agent_context_update")) {
			t.Fatalf("stale checkout reported as free or lost its remedy: %v", err)
		}
	}
}

func TestMCPDiscoveryForwardsFqdnFilter(t *testing.T) {
	for name, fqdn := range map[string]any{"single": "Web01.Example.org.", "list": []any{"web01.example.org", "db01.example.org"}} {
		t.Run(name, func(t *testing.T) {
			var body map[string]any
			client := &sessionClient{id: "fixture", http: &http.Client{Transport: roundTripFunc(func(req *http.Request) (*http.Response, error) {
				if err := json.NewDecoder(req.Body).Decode(&body); err != nil {
					t.Fatal(err)
				}
				return &http.Response{StatusCode: 200, Header: make(http.Header), Body: io.NopCloser(strings.NewReader(`{"addresses":[],"total":0}`))}, nil
			})}}
			if _, err := callMCPTool(context.Background(), client, nil, "agent_list", map[string]any{"scope": "fleet", "online": true, "fqdn": fqdn}); err != nil {
				t.Fatal(err)
			}
			// The wrapper forwards the value untouched; normalization is the server's.
			got, _ := json.Marshal(body["fqdn"])
			want, _ := json.Marshal(fqdn)
			if string(got) != string(want) || body["scope"] != "fleet" || body["include_offline"] != false {
				t.Fatal(body)
			}
		})
	}
	var body map[string]any
	client := &sessionClient{id: "fixture", http: &http.Client{Transport: roundTripFunc(func(req *http.Request) (*http.Response, error) {
		_ = json.NewDecoder(req.Body).Decode(&body)
		return &http.Response{StatusCode: 200, Header: make(http.Header), Body: io.NopCloser(strings.NewReader(`{}`))}, nil
	})}}
	if _, err := callMCPTool(context.Background(), client, nil, "agent_list", map[string]any{}); err != nil {
		t.Fatal(err)
	}
	if _, present := body["fqdn"]; present {
		t.Fatal("absent fqdn must not be sent", body)
	}
}

// The server's list route accepts a role slug and keeps only its active
// holders; the managed roles Skill tells agents to call agent_list {role}.
func TestMCPDiscoveryForwardsRoleFilter(t *testing.T) {
	var body map[string]any
	client := &sessionClient{id: "fixture", http: &http.Client{Transport: roundTripFunc(func(req *http.Request) (*http.Response, error) {
		body = nil
		if err := json.NewDecoder(req.Body).Decode(&body); err != nil {
			t.Fatal(err)
		}
		return &http.Response{StatusCode: 200, Header: make(http.Header), Body: io.NopCloser(strings.NewReader(`{"addresses":[],"total":0}`))}, nil
	})}}
	if _, err := callMCPTool(context.Background(), client, nil, "agent_list", map[string]any{"scope": "project", "online": true, "role": "Reviewer"}); err != nil {
		t.Fatal(err)
	}
	// Forwarded untouched; trimming and lowercasing are the server's.
	if body["role"] != "Reviewer" || body["scope"] != "project" || body["include_offline"] != false {
		t.Fatal(body)
	}
	if _, err := callMCPTool(context.Background(), client, nil, "agent_list", map[string]any{"scope": "fleet"}); err != nil {
		t.Fatal(err)
	}
	if _, present := body["role"]; present {
		t.Fatal("absent role must not be sent", body)
	}

	var catalog []struct {
		Name   string `json:"name"`
		Schema struct {
			Properties map[string]json.RawMessage `json:"properties"`
		} `json:"inputSchema"`
	}
	if err := json.Unmarshal(toolCatalogJSON(), &catalog); err != nil {
		t.Fatal(err)
	}
	for _, tool := range catalog {
		if tool.Name != "agent_list" {
			continue
		}
		var role struct {
			Type      string `json:"type"`
			MinLength int    `json:"minLength"`
			MaxLength int    `json:"maxLength"`
		}
		raw, ok := tool.Schema.Properties["role"]
		if ok {
			if err := json.Unmarshal(raw, &role); err != nil {
				t.Fatal(err)
			}
		}
		// Same bounds as the server's zod schema: 1..64 characters.
		if !ok || role.Type != "string" || role.MinLength != 1 || role.MaxLength != 64 {
			t.Fatalf("agent_list must advertise role as a 1..64 character string: %s", raw)
		}
		return
	}
	t.Fatal("agent_list missing")
}

func TestAgentListCatalogAdvertisesFqdnStringOrList(t *testing.T) {
	var catalog []struct {
		Name   string `json:"name"`
		Schema struct {
			Properties map[string]struct {
				AnyOf []struct {
					Type     string `json:"type"`
					MaxItems int    `json:"maxItems"`
					Items    *struct {
						Type string `json:"type"`
					} `json:"items"`
				} `json:"anyOf"`
			} `json:"properties"`
		} `json:"inputSchema"`
	}
	if err := json.Unmarshal(toolCatalogJSON(), &catalog); err != nil {
		t.Fatal(err)
	}
	for _, tool := range catalog {
		if tool.Name != "agent_list" {
			continue
		}
		forms := tool.Schema.Properties["fqdn"].AnyOf
		if len(forms) != 2 || forms[0].Type != "string" || forms[1].Type != "array" || forms[1].Items == nil || forms[1].Items.Type != "string" || forms[1].MaxItems != 50 {
			t.Fatalf("fqdn must accept one name or a list of up to 50: %+v", forms)
		}
		return
	}
	t.Fatal("agent_list missing")
}

func TestCLIAgentListForwardsFqdn(t *testing.T) {
	var body map[string]any
	commandBroker(t, func(w http.ResponseWriter, r *http.Request) {
		_ = json.NewDecoder(r.Body).Decode(&body)
		_, _ = io.WriteString(w, `{"addresses":[],"total":0}`)
	})
	if err := runList([]string{"--fqdn", "web01.example.org, db01.example.org", "--fqdn", "app01.example.org", "--online"}, io.Discard, io.Discard); err != nil {
		t.Fatal(err)
	}
	got, _ := json.Marshal(body["fqdn"])
	if string(got) != `["web01.example.org","db01.example.org","app01.example.org"]` || body["include_offline"] != false {
		t.Fatal(body)
	}
	if err := runList([]string{"--fqdn", " , "}, io.Discard, io.Discard); err == nil {
		t.Fatal("an empty --fqdn must be refused, not widened to the fleet")
	}
}

func TestCheckoutScopeInToolCatalog(t *testing.T) {
	var catalog []struct {
		Name   string `json:"name"`
		Schema struct {
			Properties map[string]struct {
				Enum []string `json:"enum"`
			} `json:"properties"`
		} `json:"inputSchema"`
	}
	if err := json.Unmarshal(toolCatalogJSON(), &catalog); err != nil {
		t.Fatal(err)
	}
	for _, tool := range catalog {
		if tool.Name != "agent_list" {
			continue
		}
		for _, scope := range tool.Schema.Properties["scope"].Enum {
			if scope == "checkout" {
				return
			}
		}
		t.Fatal("agent_list does not advertise checkout scope")
	}
	t.Fatal("agent_list missing")
}

func TestMessagingUUIDRequirementVisibleWithoutFormat(t *testing.T) {
	var catalog []struct {
		Name        string `json:"name"`
		Description string `json:"description"`
		Schema      struct {
			Properties map[string]map[string]any `json:"properties"`
		} `json:"inputSchema"`
	}
	if err := json.Unmarshal(toolCatalogJSON(), &catalog); err != nil {
		t.Fatal(err)
	}
	for _, tool := range catalog {
		if property, ok := tool.Schema.Properties["client_message_id"]; ok {
			description, _ := property["description"].(string)
			if !strings.Contains(description, "UUID") {
				t.Fatal(tool.Name, "UUID requirement lost when format is omitted")
			}
		}
	}
}

func TestManagedGrokLegacyMCPDefinitionUsesAutomaticReceiver(t *testing.T) {
	testhome.Isolate(t)
	for _, tc := range []struct {
		engine, socket string
		automatic      bool
	}{
		{"grok", "/private/leader.sock", true},
		{"grok", "", false},
		{"codex", "/private/leader.sock", false},
	} {
		t.Run(tc.engine+"/"+tc.socket, func(t *testing.T) {
			t.Setenv("CXX_AGENT_PORTAL_ENGINE", tc.engine)
			t.Setenv("CXX_GROK_SOCKET", tc.socket)
			t.Setenv(envSocket, "/fixture/broker.sock")
			t.Setenv(envSessionID, "fixture")
			// A legacy project definition invokes `agent mcp` without --auto.
			// No initialize notification means no receiver/network thread is started.
			request := `{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"agent_receiver_reply","arguments":{"message_id":"fixture","content":"fixture"}}}`
			input, inputWriter := io.Pipe()
			output, outputWriter := io.Pipe()
			defer input.Close()
			defer inputWriter.Close()
			defer output.Close()
			defer outputWriter.Close()
			done := make(chan error, 1)
			go func() { done <- runMCPCommand(nil, input, outputWriter, io.Discard) }()
			response := make(chan string, 1)
			go func() { line, _ := bufio.NewReader(output).ReadString('\n'); response <- line }()
			if _, err := io.WriteString(inputWriter, request+"\n"); err != nil {
				t.Fatal(err)
			}
			var line string
			select {
			case line = <-response:
			case <-time.After(2 * time.Second):
				t.Fatal("MCP response did not arrive")
			}
			inputWriter.Close()
			if err := <-done; err != nil {
				t.Fatal(err)
			}
			expected := "automatic receiver unavailable"
			if tc.automatic {
				expected = "no pending Portal instruction fixture in this session"
			}
			if !strings.Contains(line, expected) {
				t.Fatal(line)
			}
		})
	}
}

func TestMessagingErrorsKeepOperationWithoutSessionPath(t *testing.T) {
	for _, path := range []string{"/host/agent-sessions/private-session/agent-messaging/send", "/host/agent-sessions/private-session/receiver/status"} {
		err := (&APIError{Status: 404, Path: path, Code: "fixture_not_found", Message: "fixture"}).Error()
		if strings.Contains(err, "private-session") || strings.Contains(err, "/host/") || !strings.Contains(err, "fixture_not_found") {
			t.Fatal(err)
		}
	}
}
