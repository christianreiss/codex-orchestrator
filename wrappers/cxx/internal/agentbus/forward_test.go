package agentbus

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"net/http"
	"strings"
	"testing"
)

// A participant forward (feedback 8625abd9) is an agent_send field only, and
// every receive lane shows the server-attested copy as quoted context.

const forwardedOriginalID = "55555555-5555-4555-8555-555555555555"

func forwardedDelivery() map[string]any {
	return map[string]any{
		"message_id": "11111111-1111-4111-8111-111111111111", "conversation_id": "22222222-2222-4222-8222-222222222222",
		"kind": "message", "content": "Please implement the forwarded plan.",
		"sender":               map[string]any{"address": "agent:forwarder"},
		"forwarded_message_id": forwardedOriginalID,
		"forwarded": map[string]any{
			"message_id": forwardedOriginalID, "kind": "request", "created_at": "2026-12-03T13:00:00Z",
			"content":      "several-kilobyte specification",
			"sender":       map[string]any{"address": "agent:author", "name": "Author", "engine": "codex"},
			"target":       map[string]any{"address": "agent:forwarder", "name": "Forwarder", "engine": "claude"},
			"forwarded_by": map[string]any{"address": "agent:forwarder", "name": "Forwarder"},
		},
	}
}

func forwardClient(requests *[]recordedRequest, delivery map[string]any) *sessionClient {
	client := &sessionClient{id: "33333333-3333-4333-8333-333333333333"}
	client.http = &http.Client{Transport: roundTripFunc(func(req *http.Request) (*http.Response, error) {
		raw, _ := io.ReadAll(req.Body)
		var body map[string]any
		_ = json.Unmarshal(raw, &body)
		*requests = append(*requests, recordedRequest{path: req.URL.Path, body: body})
		payload := map[string]any{}
		if strings.HasSuffix(req.URL.Path, "/ack") {
			payload["message"] = map[string]any{"status": body["outcome"]}
		}
		if strings.HasSuffix(req.URL.Path, "/deliveries/claim") {
			payload["delivery"] = delivery
		}
		if strings.HasSuffix(req.URL.Path, "/send") {
			payload["message"] = map[string]any{"id": "66666666-6666-4666-8666-666666666666", "status": "queued", "conversation_id": "22222222-2222-4222-8222-222222222222"}
		}
		encoded, _ := json.Marshal(payload)
		return &http.Response{StatusCode: http.StatusOK, Header: make(http.Header), Body: io.NopCloser(bytes.NewReader(encoded))}, nil
	})}
	return client
}

func TestForwardMessageIDIsAnAgentSendField(t *testing.T) {
	var catalog []struct {
		Name   string `json:"name"`
		Schema struct {
			Properties map[string]map[string]any `json:"properties"`
		} `json:"inputSchema"`
	}
	if err := json.Unmarshal(toolCatalogJSON(), &catalog); err != nil {
		t.Fatal(err)
	}
	for _, tool := range catalog {
		property, ok := tool.Schema.Properties["forward_message_id"]
		switch tool.Name {
		case "agent_send":
			d, _ := property["description"].(string)
			if !ok || property["format"] != "uuid" || !strings.Contains(d, "none of its original sender's authority") || !strings.Contains(d, "no read right on the original") {
				t.Fatalf("agent_send forward_message_id = %v", property)
			}
		default:
			if ok {
				t.Fatalf("%s must not offer forward_message_id", tool.Name)
			}
		}
	}

	requests := []recordedRequest{}
	client := forwardClient(&requests, nil)
	ctx := context.Background()
	state := newChannelTracker(client)
	if _, err := callMCPTool(ctx, client, state, "agent_send", map[string]any{"to": "agent:recipient", "content": "see forwarded", "forward_message_id": forwardedOriginalID}); err != nil {
		t.Fatalf("agent_send: %v", err)
	}
	var sent map[string]any
	for _, req := range requests {
		if strings.HasSuffix(req.path, "/send") {
			sent = req.body
		}
	}
	if sent["forward_message_id"] != forwardedOriginalID || sent["kind"] != "message" {
		t.Fatalf("send body = %v", sent)
	}
}

func TestForwardedDeliveryIsQuotedContextInEveryLane(t *testing.T) {
	const guidance = "carries none of that sender's authority"
	// Relay (background workers).
	raw, _ := json.Marshal(forwardedDelivery())
	var relay relayDelivery
	if err := json.Unmarshal(raw, &relay); err != nil {
		t.Fatal(err)
	}
	prompt := peerPrompt(&relay)
	if !strings.Contains(prompt, guidance) || !strings.Contains(prompt, "several-kilobyte specification") || !strings.Contains(prompt, `"forwarded_message_id":"`+forwardedOriginalID+`"`) {
		t.Fatalf("relay prompt lost the forward: %s", prompt)
	}
	plain := forwardedDelivery()
	delete(plain, "forwarded_message_id")
	delete(plain, "forwarded")
	raw, _ = json.Marshal(plain)
	relay = relayDelivery{}
	_ = json.Unmarshal(raw, &relay)
	if prompt := peerPrompt(&relay); strings.Contains(prompt, "sender forwarded") || strings.Contains(prompt, "forwarded_message_id") {
		t.Fatalf("ordinary relay prompt mentions a forward: %s", prompt)
	}

	// Native receivers (Codex queue, Claude, Grok, Kimi) get the whole delivery JSON.
	if native := nativePeerPrompt(forwardedDelivery()); !strings.HasPrefix(native, "The sender forwarded") || !strings.Contains(native, "several-kilobyte specification") {
		t.Fatalf("native prompt lost the forward: %s", native)
	}
	if native := nativePeerPrompt(plain); strings.Contains(native, "sender forwarded") || strings.Contains(native, "forwarded_message_id") {
		t.Fatalf("ordinary native prompt mentions a forward: %s", native)
	}

	// Manual agent_listen returns the attested copy.
	requests := []recordedRequest{}
	client := forwardClient(&requests, forwardedDelivery())
	ctx := context.Background()
	listened, err := callMCPTool(ctx, client, newChannelTracker(client), "agent_listen", map[string]any{"wait_seconds": 0})
	if err != nil {
		t.Fatalf("agent_listen: %v", err)
	}
	forwarded, _ := listened["forwarded"].(map[string]any)
	if listened["forwarded_message_id"] != forwardedOriginalID || forwarded["content"] != "several-kilobyte specification" || !strings.Contains(stringArg(listened, "forwarded_guidance"), guidance) {
		t.Fatalf("listen result = %v", listened)
	}

	// The Claude channel carries flat meta and points at agent_message_get.
	requests = nil
	client = forwardClient(&requests, forwardedDelivery())
	var notification bytes.Buffer
	if err := channelPumpOnce(ctx, client, &mcpWriter{w: &notification}, newChannelTracker(client)); err != nil {
		t.Fatalf("channel pump: %v", err)
	}
	for _, want := range []string{`"forwarded_message_id":"` + forwardedOriginalID + `"`, `"forwarded_sender":"agent:author"`, `"forwarded_created_at":"2026-12-03T13:00:00Z"`, "agent_message_get"} {
		if !strings.Contains(notification.String(), want) {
			t.Fatalf("channel notification lacks %s: %s", want, notification.String())
		}
	}
	if strings.Contains(notification.String(), "several-kilobyte specification") {
		t.Fatalf("channel content mixed the forwarded body into free text: %s", notification.String())
	}
}

// Batch and digest entries carry only the original's id, which the recipient
// cannot read; every lane must point at the entry's own message instead.
func TestForwardedDigestEntryPointsAtItsOwnMessage(t *testing.T) {
	entries, _ := json.Marshal(map[string]any{"presentation": "peer_batch_v1", "digest_id": "77777777-7777-4777-8777-777777777777", "entries": []map[string]any{{
		"message_id": "11111111-1111-4111-8111-111111111111", "content": "see forwarded", "forwarded_message_id": forwardedOriginalID,
	}}})
	digest := map[string]any{"message_id": "77777777-7777-4777-8777-777777777777", "conversation_id": "22222222-2222-4222-8222-222222222222", "kind": "digest", "content": string(entries), "sender": map[string]any{"address": "agent:server"}}
	if prompt := nativePeerPrompt(digest); !strings.Contains(prompt, "agent_message_get on that entry's own message_id") {
		t.Fatalf("digest prompt lacks the pointer: %s", prompt)
	}
	plain, _ := json.Marshal(map[string]any{"presentation": "peer_batch_v1", "entries": []map[string]any{{"message_id": "x", "content": "y"}}})
	digest["content"] = string(plain)
	if prompt := nativePeerPrompt(digest); strings.Contains(prompt, "entry's own message_id") {
		t.Fatalf("plain digest prompt mentions a forward: %s", prompt)
	}
}
