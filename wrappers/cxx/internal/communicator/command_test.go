package communicator

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"strings"
	"testing"
)

// An operator who sees {"running":false,"socket":""} cannot tell a stopped owner from a
// runtime directory the wrapper refused to use. The refusal is the answer.
func TestStatusExplainsAnUnusableSocket(t *testing.T) {
	base := "https://status-refusal.example"
	registry.Store(base, &endpoint{base: base, setupErr: errors.New("runtime directory /run/user/0 is not private to uid 1000")})
	t.Cleanup(func() { registry.Delete(base) })
	for _, arg := range []string{"status", "doctor"} {
		var out, errOut bytes.Buffer
		code := Command([]string{arg}, strings.NewReader(""), &out, &errOut, "test")
		var line map[string]any
		found := false
		for _, l := range strings.Split(strings.TrimSpace(out.String()), "\n") {
			if json.Unmarshal([]byte(l), &line) == nil && line["server"] == base {
				found = true
				break
			}
		}
		if !found {
			t.Fatalf("%s: no line for the refused endpoint in %q", arg, out.String())
		}
		if line["running"] != false || !strings.Contains(line["error"].(string), "not private to uid 1000") {
			t.Fatalf("%s: the refusal reason is missing: %v", arg, line)
		}
		if arg == "doctor" && code != 1 {
			t.Fatalf("doctor must fail for an unusable socket, exit %d", code)
		}
		if arg == "status" && code != 0 {
			t.Fatalf("status reports, it does not fail: exit %d", code)
		}
	}
}

func TestMCPFailuresPreserveUnknownWriteOutcomes(t *testing.T) {
	for _, test := range []struct {
		name      string
		status    int
		body      string
		code      string
		unknown   bool
		retryable bool
		read      bool
	}{
		{"lost write reply", 409, `{"error":{"code":"communicator_outcome_unknown","message":"secret upstream body"}}`, "communicator_outcome_unknown", true, false, false},
		{"local transport loss", 0, "", "communicator_outcome_unknown", true, false, false},
		{"incomplete successful reply", 200, "partial secret", "communicator_outcome_unknown", true, false, false},
		{"oversized completed reply", 502, `{"code":"communicator_response_too_large"}`, "communicator_response_too_large", true, false, false},
		{"known unavailable", 503, `{"error":{"code":"communicator_unavailable"}}`, "communicator_unavailable", false, true, false},
		{"unavailable code on an upstream 500", 500, `{"error":{"code":"communicator_unavailable"}}`, "communicator_unavailable", false, false, false},
		{"host mismatch", 401, `{"code":"communicator_mcp_host_mismatch"}`, "communicator_mcp_host_mismatch", false, false, false},
		{"untrusted message", 403, `{"code":"secret upstream body"}`, "communicator_request_failed", false, false, false},
		// Refused by the server's in-flight cap before dispatch: never executed.
		{"busy", 429, `{"code":"communicator_busy"}`, "communicator_busy", false, true, false},
		{"busy code on another status", 503, `{"code":"communicator_busy"}`, "communicator_busy", false, false, false},
		{"bare 429", 429, ``, "communicator_request_failed", false, false, false},
		// The broker renews an expired bridge for the next call (feedback 1d99901b).
		{"expired bridge on a read", 401, `{"error":{"code":"agent_bridge_expired","message":"secret"}}`, "agent_bridge_expired", false, true, true},
		{"expired bridge on a write", 401, `{"error":{"code":"agent_bridge_expired"}}`, "agent_bridge_expired", false, false, false},
		{"gateway failure on a read", 502, ``, "communicator_request_failed", false, true, true},
		{"gateway failure on a write", 502, ``, "communicator_request_failed", false, false, false},
	} {
		t.Run(test.name, func(t *testing.T) {
			request := mcpRequest{id: json.RawMessage(`"original-request"`), raw: json.RawMessage(`{"jsonrpc":"2.0","id":"original-request","method":"tools/call","params":{"name":"skill_store"}}`)}
			if test.read {
				request.raw = json.RawMessage(`{"jsonrpc":"2.0","id":"original-request","method":"resources/read","params":{"uri":"skill://fleet-reflect"}}`)
			}
			raw := mcpFailure(request, test.status, nil, []byte(test.body))
			var result struct {
				ID    string
				Error struct {
					Code    int
					Message string
					Data    struct {
						Code      string
						Status    int  `json:"http_status"`
						Unknown   bool `json:"outcome_unknown"`
						Retryable bool `json:"retryable"`
					}
				}
			}
			if err := json.Unmarshal(raw, &result); err != nil {
				t.Fatal(err)
			}
			if result.ID != "original-request" || result.Error.Code != -32000 || result.Error.Data.Code != test.code || result.Error.Data.Status != test.status || result.Error.Data.Unknown != test.unknown || result.Error.Data.Retryable != test.retryable {
				t.Fatalf("lost failure contract: %s", raw)
			}
			if test.unknown && !strings.Contains(result.Error.Message, "before retrying") {
				t.Fatal("ambiguous write invited replay")
			}
			// Only a definitive refusal says "not sent"; a read may be
			// retried without that claim, and nothing else invites a retry.
			if strings.Contains(result.Error.Message, "not sent") != (test.retryable && !test.read) ||
				strings.Contains(result.Error.Message, "retry this read") != (test.retryable && test.read) {
				t.Fatalf("retry hint does not match the case: %s", raw)
			}
			// The reconnecting sentence names its cause instead.
			if !test.unknown && test.code != "communicator_unavailable" && !strings.Contains(result.Error.Message, fmt.Sprintf("HTTP %d, %s", test.status, test.code)) {
				t.Fatalf("message hides the validated status and code: %s", raw)
			}
			if strings.Contains(string(raw), "secret") {
				t.Fatalf("upstream body exposed: %s", raw)
			}
		})
	}
}

func TestMCPBusyRefusalCarriesBoundedRetryAfter(t *testing.T) {
	write := mcpRequest{id: json.RawMessage(`7`), raw: json.RawMessage(`{"jsonrpc":"2.0","id":7,"method":"tools/call","params":{"name":"skill_store"}}`)}
	for _, tt := range []struct {
		header string
		want   float64
	}{{"", 1}, {"3", 3}, {"0", 1}, {"600", 60}, {"soon", 1}, {"Wed, 21 Oct 2026 07:28:00 GMT", 1}} {
		header := http.Header{}
		if tt.header != "" {
			header.Set("Retry-After", tt.header)
		}
		var result struct {
			Error struct {
				Message string
				Data    map[string]any
			}
		}
		if err := json.Unmarshal(mcpFailure(write, 429, header, []byte(`{"code":"communicator_busy"}`)), &result); err != nil {
			t.Fatal(err)
		}
		data := result.Error.Data
		if data["retryable"] != true || data["outcome_unknown"] != false || data["retry_after_seconds"] != tt.want || !strings.Contains(result.Error.Message, "busy") {
			t.Fatalf("Retry-After %q: %+v", tt.header, result.Error)
		}
	}
}

func TestBusyFrameGainsBodyForEveryConsumer(t *testing.T) {
	old := busyReply(frame{Status: 429, Error: "communicator_busy", Headers: map[string]string{}})
	if upstreamErrorCode(old.Body) != "communicator_busy" || old.Headers["retry-after"] != "1" || old.Headers["content-type"] != "application/json" {
		t.Fatalf("pre-0.9.234 server busy frame not reconstructed: %+v", old)
	}
	current := frame{Status: 429, Error: "communicator_busy", Headers: map[string]string{"retry-after": "2"}, Body: []byte(`{"code":"communicator_busy"}`)}
	if got := busyReply(current); got.Headers["retry-after"] != "2" || string(got.Body) != string(current.Body) {
		t.Fatalf("server busy body or Retry-After replaced: %+v", got)
	}
	for _, other := range []frame{{Status: 429}, {Status: 500, Error: "communicator_busy"}} {
		if got := busyReply(other); len(got.Body) != 0 {
			t.Fatalf("non-busy frame changed: %+v", got)
		}
	}
}

func TestMCPResponsesRequireOriginalCorrelation(t *testing.T) {
	for _, body := range []string{`{}`, `{"jsonrpc":"2.0","id":2,"result":{}}`, `{"jsonrpc":"2.0","id":1}`, `not JSON`} {
		if mcpResponseValid(json.RawMessage(`1`), []byte(body)) {
			t.Fatalf("accepted incomplete/misrouted response: %s", body)
		}
	}
	for _, body := range []string{`{"jsonrpc":"2.0","id":1,"result":null}`, `{"jsonrpc":"2.0","id":1,"error":{"code":-32601,"message":"unknown method"}}`} {
		if !mcpResponseValid(json.RawMessage(`1`), []byte(body)) {
			t.Fatalf("rejected valid MCP response: %s", body)
		}
	}
}

func TestMCPResponsesCannotReportBothResultAndError(t *testing.T) {
	for _, body := range []string{
		`{"jsonrpc":"2.0","id":1,"result":{},"error":{"code":-32603,"message":"failed"}}`,
		`{"jsonrpc":"2.0","id":1,"result":null,"error":{"code":-32603,"message":"failed"}}`,
		`{"jsonrpc":"2.0","id":1,"result":{},"error":null}`,
	} {
		if mcpResponseValid(json.RawMessage(`1`), []byte(body)) {
			t.Fatalf("accepted contradictory MCP response: %s", body)
		}
	}
}

func TestMCPCorrelationUsesJSONIDValues(t *testing.T) {
	for _, test := range []struct {
		request, reply string
		equal          bool
	}{
		{`"\u0061"`, `"a"`, true},
		{`"\u003ctest\u003e"`, `"<test>"`, true},
		{`1.0`, `1`, true},
		{`1e1`, `10`, true},
		{`-0`, `0`, true},
		{`0.0030`, `3e-3`, true},
		{`9007199254740993`, `9007199254740992`, false},
		{`"1"`, `1`, false},
		{`"a"`, `"b"`, false},
	} {
		body := []byte(`{"jsonrpc":"2.0","id":` + test.reply + `,"result":null}`)
		if got := mcpResponseValid(json.RawMessage(test.request), body); got != test.equal {
			t.Errorf("request ID %s, reply ID %s: matched=%v, want %v", test.request, test.reply, got, test.equal)
		}
	}
}

func TestMCPErrorEnvelopeRequiresIntegerCodeAndStringMessage(t *testing.T) {
	for _, invalid := range []string{`null`, `[]`, `{}`, `{"code":-32603}`, `{"message":"failed"}`, `{"code":"-32603","message":"failed"}`, `{"code":1.5,"message":"failed"}`, `{"code":-32603,"message":null}`, `{"code":null,"message":"failed"}`} {
		body := []byte(`{"jsonrpc":"2.0","id":1,"error":` + invalid + `}`)
		if mcpResponseValid(json.RawMessage(`1`), body) {
			t.Errorf("accepted malformed error envelope: %s", body)
		}
	}
	for _, valid := range []string{`{"code":0,"message":""}`, `{"code":-32603,"message":"failed","data":null}`} {
		body := []byte(`{"jsonrpc":"2.0","id":1,"error":` + valid + `}`)
		if !mcpResponseValid(json.RawMessage(`1`), body) {
			t.Errorf("rejected valid error: %s", body)
		}
	}
}
