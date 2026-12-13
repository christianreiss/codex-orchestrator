package agentbus

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

func TestClaimStatusRetriesOnlyTransientSafeReads(t *testing.T) {
	for _, tc := range []struct {
		suffix, code string
		status       int
		response     bool
		want         int
	}{
		{"claims/status", "communicator_unavailable", 502, false, 3},
		{"claims/status", "communicator_unavailable", 503, false, 3},
		{"claims/status", "api_disabled", 503, false, 1},
		{"claims/status", "communicator_busy", 429, false, 3},
		{"claims/status", "rate_limited", 429, false, 1},
		{"claims/status", "forbidden", 403, false, 1},
		{"claims/status", "communicator_unavailable", 502, true, 1},
		{"claims/acquire", "communicator_unavailable", 502, false, 1},
		{"claims/acquire", "native_attachment_unavailable", 502, false, 1},
		{"claims/acquire", "communicator_outcome_unknown", 409, false, 1},
		{"claims/acquire", "forbidden", 403, false, 1},
		{"claims/release", "broker_upstream_unavailable", 502, false, 1},
		{"rooms/send", "native_attachment_unavailable", 503, false, 1},
	} {
		t.Run(tc.suffix+tc.code, func(t *testing.T) {
			t.Parallel()
			calls := 0
			client := &sessionClient{id: "session", http: &http.Client{Transport: roundTripFunc(func(req *http.Request) (*http.Response, error) {
				calls++
				if calls == 3 {
					return &http.Response{StatusCode: 200, Body: io.NopCloser(strings.NewReader(`{"state":"active"}`)), Header: http.Header{}}, nil
				}
				return &http.Response{StatusCode: tc.status, Body: io.NopCloser(strings.NewReader(`{"code":"` + tc.code + `","message":"temporary"}`)), Header: http.Header{}}, nil
			})}}
			args := map[string]any{"claim_id": "claim", "renew": true}
			if tc.response {
				args["response"] = "wait"
			}
			var out map[string]any
			err := client.post(context.Background(), tc.suffix, args, &out)
			if calls != tc.want {
				t.Fatalf("calls=%d, want=%d", calls, tc.want)
			}
			if tc.want == 3 && (err != nil || out["state"] != "active") {
				t.Fatalf("renewal recovery: %v %v", out, err)
			}
		})
	}
}

// The broker rejects claims before dispatch while its exact native attachment
// reconnects. The same explicit operation should survive that temporary gap.
func TestClaimAttachmentReconnectPreservesOperation(t *testing.T) {
	for _, suffix := range []string{"claims/acquire", "claims/status", "claims/release"} {
		t.Run(suffix, func(t *testing.T) {
			calls := 0
			body := map[string]any{"client_request_id": "stable-request", "claim_id": "same-claim", "response": "wait"}
			remote := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				calls++
				var got map[string]any
				if err := json.NewDecoder(r.Body).Decode(&got); err != nil {
					t.Error(err)
				}
				if got["client_request_id"] != body["client_request_id"] || got["claim_id"] != body["claim_id"] || got["response"] != body["response"] {
					t.Errorf("operation changed: %v", got)
				}
				if calls == 1 {
					w.WriteHeader(503)
					io.WriteString(w, `{"code":"native_attachment_unavailable","message":"Native process attachment is reconnecting"}`)
					return
				}
				io.WriteString(w, `{"state":"active"}`)
			}))
			defer remote.Close()
			client := &sessionClient{id: "session", http: &http.Client{Transport: roundTripFunc(func(r *http.Request) (*http.Response, error) {
				r.URL.Scheme = "http"
				r.URL.Host = strings.TrimPrefix(remote.URL, "http://")
				return http.DefaultTransport.RoundTrip(r)
			})}}
			var out map[string]any
			ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
			defer cancel()
			if err := client.post(ctx, suffix, body, &out); err != nil || out["state"] != "active" || calls != 2 {
				t.Fatalf("reconnect abandoned operation: calls=%d out=%v err=%v", calls, out, err)
			}
		})
	}
}

func TestClaimAttachmentReconnectHonorsCancellation(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	calls := 0
	client := &sessionClient{id: "session", http: &http.Client{Transport: roundTripFunc(func(r *http.Request) (*http.Response, error) {
		calls++
		cancel()
		return &http.Response{StatusCode: 503, Body: io.NopCloser(strings.NewReader(`{"code":"native_attachment_unavailable"}`)), Header: http.Header{}}, nil
	})}}
	err := client.post(ctx, "claims/acquire", map[string]any{"client_request_id": "same"}, nil)
	if !errors.Is(err, context.Canceled) || calls != 1 {
		t.Fatalf("cancellation ignored: calls=%d err=%v", calls, err)
	}
}

func TestClaimAttachmentReconnectNeverReplaysDispatchedFailure(t *testing.T) {
	calls := 0
	client := &sessionClient{id: "session", http: &http.Client{Transport: roundTripFunc(func(r *http.Request) (*http.Response, error) {
		calls++
		status, body := 503, `{"code":"native_attachment_unavailable"}`
		if calls > 1 {
			status, body = 409, `{"code":"communicator_outcome_unknown"}`
		}
		return &http.Response{StatusCode: status, Body: io.NopCloser(strings.NewReader(body)), Header: http.Header{}}, nil
	})}}
	err := client.post(context.Background(), "claims/acquire", map[string]any{"client_request_id": "same"}, nil)
	var api *APIError
	if calls != 2 || !errors.As(err, &api) || api.Code != "communicator_outcome_unknown" {
		t.Fatalf("unknown outcome replayed or hidden: calls=%d err=%v", calls, err)
	}
}

func TestClaimAttachmentReconnectDeadline(t *testing.T) {
	calls := 0
	client := &sessionClient{id: "session", http: &http.Client{Transport: roundTripFunc(func(r *http.Request) (*http.Response, error) {
		calls++
		return &http.Response{StatusCode: 503, Body: io.NopCloser(strings.NewReader(`{"code":"native_attachment_unavailable"}`)), Header: http.Header{}}, nil
	})}}
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Millisecond)
	defer cancel()
	started := time.Now()
	err := client.post(ctx, "claims/acquire", nil, nil)
	if !errors.Is(err, context.DeadlineExceeded) || calls != 1 || time.Since(started) > time.Second {
		t.Fatalf("deadline ignored: calls=%d err=%v", calls, err)
	}
}

// A recovered attachment may accept the write and then lose its response. The
// earlier rejection must never make that later unknown outcome look retry-safe.
func TestClaimAttachmentReconnectPreservesLostWriteResponse(t *testing.T) {
	for _, lost := range []error{io.ErrUnexpectedEOF, context.DeadlineExceeded} {
		t.Run(lost.Error(), func(t *testing.T) {
			calls, writes := 0, 0
			client := &sessionClient{id: "session", http: &http.Client{Transport: roundTripFunc(func(r *http.Request) (*http.Response, error) {
				calls++
				if calls == 1 {
					return &http.Response{StatusCode: 503, Body: io.NopCloser(strings.NewReader(`{"code":"native_attachment_unavailable"}`)), Header: http.Header{}}, nil
				}
				writes++
				return nil, lost
			})}}
			err := client.post(context.Background(), "claims/acquire", map[string]any{"client_request_id": "same"}, nil)
			var api *APIError
			if calls != 2 || writes != 1 || !errors.Is(err, lost) || errors.As(err, &api) {
				t.Fatalf("lost write replayed or stale rejection retained: calls=%d writes=%d err=%v", calls, writes, err)
			}
		})
	}
}

func TestAcquireToolReturnsReconciliationIDBeforeMCPTimeout(t *testing.T) {
	const id = "741bb44b-aa4c-4c36-866c-25dbc27d36d9"
	calls := 0
	var budget time.Duration
	client := &sessionClient{id: "session", http: &http.Client{Transport: roundTripFunc(func(r *http.Request) (*http.Response, error) {
		calls++
		if deadline, ok := r.Context().Deadline(); ok {
			budget = time.Until(deadline)
		}
		return nil, context.DeadlineExceeded // broker accepted the write but returned no receipt
	})}}
	_, err := callMCPTool(context.Background(), client, nil, "resource_claim_acquire", map[string]any{"client_request_id": id})
	var failure *APIError
	if !errors.As(err, &failure) || failure.Code != "claim_outcome_unknown" || failure.Details["client_request_id"] != id || !strings.Contains(err.Error(), id) {
		t.Fatalf("lost reconciliation details: %v", err)
	}
	if calls != 1 || budget <= 0 || budget >= 35*time.Second {
		t.Fatalf("unexpected replay or timeout budget: calls=%d, budget=%s", calls, budget)
	}
}

// The budget can run out while the broker still refuses the acquire before
// dispatch. That is a definitive "not sent", not an unknown outcome
// (feedback 8e2444b9): the caller gets the request ID and may retry at once.
func TestAcquireDeadlineDuringAttachmentWaitIsNotSent(t *testing.T) {
	const id = "0c2f5a43-5d6e-4f0b-9a57-7d1a3c0c6e11"
	calls := 0
	client := &sessionClient{id: "session", http: &http.Client{Transport: roundTripFunc(func(r *http.Request) (*http.Response, error) {
		calls++
		return &http.Response{StatusCode: 503, Body: io.NopCloser(strings.NewReader(`{"status":"error","code":"native_attachment_unavailable","message":"Native process attachment is reconnecting"}`)), Header: http.Header{}}, nil
	})}}
	ctx, cancel := context.WithTimeout(context.Background(), 400*time.Millisecond)
	defer cancel()
	_, err := callMCPTool(ctx, client, nil, "resource_claim_acquire", map[string]any{"client_request_id": id})
	var failure *APIError
	if !errors.As(err, &failure) || failure.Code != "native_attachment_unavailable" || failure.Details["not_sent"] != true || failure.Details["retryable"] != true || failure.Details["client_request_id"] != id {
		t.Fatalf("not-sent acquire lost its structure: %v %#v", err, failure)
	}
	if !strings.Contains(err.Error(), "Retry the identical acquire with client_request_id "+id) || errors.Is(err, context.DeadlineExceeded) || calls < 2 {
		t.Fatalf("not-sent acquire hint: calls=%d err=%v", calls, err)
	}
}

// Once the attachment is back, a retry that times out in flight may have been
// dispatched: it stays claim_outcome_unknown despite the earlier refusal.
func TestAcquireDeadlineAfterAttachmentRecoveryStaysUnknown(t *testing.T) {
	const id = "8d4e1a0b-2c3f-4a5b-8c6d-7e8f9a0b1c2d"
	calls := 0
	client := &sessionClient{id: "session", http: &http.Client{Transport: roundTripFunc(func(r *http.Request) (*http.Response, error) {
		calls++
		if calls == 1 {
			return &http.Response{StatusCode: 503, Body: io.NopCloser(strings.NewReader(`{"code":"native_attachment_unavailable"}`)), Header: http.Header{}}, nil
		}
		<-r.Context().Done()
		return nil, r.Context().Err()
	})}}
	ctx, cancel := context.WithTimeout(context.Background(), 600*time.Millisecond)
	defer cancel()
	_, err := callMCPTool(ctx, client, nil, "resource_claim_acquire", map[string]any{"client_request_id": id})
	var failure *APIError
	if !errors.As(err, &failure) || failure.Code != "claim_outcome_unknown" || failure.Details["not_sent"] != nil || calls != 2 {
		t.Fatalf("dispatched acquire reported as not sent: calls=%d err=%v", calls, err)
	}
}

// agent_list during an outage: the owner's typed outage reaches the model,
// validated, beside retryable and not_sent; the owner's free text does not.
func TestAgentListReportsNotSentOutage(t *testing.T) {
	body := `{"status":"error","code":"communicator_unavailable","message":"communicator_unavailable: communicator handshake rejected: HTTP 502","cause":"secret owner text","connection":{"cause":"handshake_rejected","handshake_http_status":502,"disconnected_since":"2026-12-03T14:52:20Z","failed_attempts":4,"extra":"secret"}}`
	client := &sessionClient{id: "session", http: &http.Client{Transport: roundTripFunc(func(r *http.Request) (*http.Response, error) {
		return &http.Response{StatusCode: 503, Body: io.NopCloser(strings.NewReader(body)), Header: http.Header{}}, nil
	})}}
	_, err := callMCPTool(context.Background(), client, nil, "agent_list", map[string]any{"scope": "checkout", "online": true})
	var failure *APIError
	if !errors.As(err, &failure) {
		t.Fatalf("untyped list failure: %v", err)
	}
	d := failure.Details
	if d["retryable"] != true || d["not_sent"] != true || d["code"] != "communicator_unavailable" || d["cause"] != "handshake_rejected" || d["handshake_http_status"] != 502 || d["disconnected_since"] != "2026-12-03T14:52:20Z" || d["failed_attempts"] != 4 || d["client_request_id"] != nil {
		t.Fatalf("outage details lost: %#v", d)
	}
	raw, _ := json.Marshal(mcpToolError(err))
	if strings.Contains(string(raw), "secret") || !strings.Contains(err.Error(), "Not sent") || !strings.Contains(err.Error(), "HTTP 502") {
		t.Fatalf("list failure text: %s", raw)
	}
	// Anything else keeps its plain meaning.
	for _, other := range []string{`{"code":"forbidden","message":"Forbidden"}`} {
		client.http.Transport = roundTripFunc(func(r *http.Request) (*http.Response, error) {
			return &http.Response{StatusCode: 403, Body: io.NopCloser(strings.NewReader(other)), Header: http.Header{}}, nil
		})
		_, err := callMCPTool(context.Background(), client, nil, "agent_list", map[string]any{})
		if !errors.As(err, &failure) || failure.Details != nil {
			t.Fatalf("rejection turned retryable: %v", err)
		}
	}
}

// quota_get during an API restart: the outage is typed, retryable and
// not_sent, like agent_list, instead of a bare communicator_unavailable.
func TestQuotaGetReportsNotSentOutage(t *testing.T) {
	body := `{"status":"error","code":"communicator_unavailable","message":"communicator_unavailable: communicator handshake rejected: HTTP 502","connection":{"cause":"handshake_rejected","handshake_http_status":502,"disconnected_since":"2026-12-08T20:10:06Z","failed_attempts":50}}`
	calls := 0
	client := &sessionClient{id: "session", http: &http.Client{Transport: roundTripFunc(func(r *http.Request) (*http.Response, error) {
		calls++
		if !strings.HasSuffix(r.URL.Path, "/quota/get") {
			t.Errorf("path %s", r.URL.Path)
		}
		return &http.Response{StatusCode: 503, Body: io.NopCloser(strings.NewReader(body)), Header: http.Header{}}, nil
	})}}
	_, err := callMCPTool(context.Background(), client, nil, "quota_get", map[string]any{})
	var failure *APIError
	if !errors.As(err, &failure) || calls != 1 {
		t.Fatalf("untyped quota failure: calls=%d %v", calls, err)
	}
	d := failure.Details
	if d["retryable"] != true || d["not_sent"] != true || d["code"] != "communicator_unavailable" || d["handshake_http_status"] != 502 || d["disconnected_since"] != "2026-12-08T20:10:06Z" {
		t.Fatalf("outage details lost: %#v", d)
	}
	if !strings.Contains(err.Error(), "Not sent") || !strings.Contains(err.Error(), "Retry shortly") || !strings.Contains(err.Error(), "HTTP 502") {
		t.Fatalf("quota failure text: %v", err)
	}
	client.http.Transport = roundTripFunc(func(r *http.Request) (*http.Response, error) {
		return &http.Response{StatusCode: 403, Body: io.NopCloser(strings.NewReader(`{"code":"forbidden","message":"Forbidden"}`)), Header: http.Header{}}, nil
	})
	if _, err := callMCPTool(context.Background(), client, nil, "quota_get", map[string]any{}); !errors.As(err, &failure) || failure.Details != nil {
		t.Fatalf("rejection turned retryable: %v", err)
	}
}

// A broker that keeps refusing before dispatch must not hold status or
// release past the native client's 35-second tools/call timeout: the caller
// gets a typed not-sent answer instead of a silent hang (feedback c3d5679b).
func TestClaimAttachmentWaitEndsBeforeToolTimeout(t *testing.T) {
	if claimAttachmentWait <= 0 || claimAttachmentWait > 25*time.Second {
		t.Fatalf("attachment wait %s does not end well inside the 35 s tool timeout", claimAttachmentWait)
	}
	old := claimAttachmentWait
	claimAttachmentWait = 300 * time.Millisecond
	defer func() { claimAttachmentWait = old }()
	for _, tc := range []struct {
		name string
		args map[string]any
	}{
		{"resource_claim_status", map[string]any{"claim_id": "same-claim"}},
		{"resource_claim_release", map[string]any{"claim_id": "same-claim", "outcome": "completed", "reason": "done"}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			calls := 0
			client := &sessionClient{id: "session", http: &http.Client{Transport: roundTripFunc(func(r *http.Request) (*http.Response, error) {
				calls++
				return &http.Response{StatusCode: 503, Body: io.NopCloser(strings.NewReader(`{"status":"error","code":"native_attachment_unavailable","message":"Native process attachment is reconnecting"}`)), Header: http.Header{}}, nil
			})}}
			started := time.Now()
			_, err := callMCPTool(context.Background(), client, nil, tc.name, tc.args)
			if elapsed := time.Since(started); elapsed > 3*time.Second {
				t.Fatalf("wait not bounded: %s", elapsed)
			}
			var failure *APIError
			if !errors.As(err, &failure) || failure.Code != "native_attachment_unavailable" || failure.Details["not_sent"] != true || failure.Details["retryable"] != true || calls < 2 {
				t.Fatalf("untyped refusal: calls=%d err=%v", calls, err)
			}
			if errors.Is(err, context.DeadlineExceeded) || !strings.Contains(err.Error(), "Not sent") {
				t.Fatalf("refusal text: %v", err)
			}
		})
	}
}
