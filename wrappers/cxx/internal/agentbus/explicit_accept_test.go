package agentbus

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"strings"
	"testing"
	"time"
)

const explicitMessage = "11111111-1111-4111-8111-111111111111"
const explicitClaim = "22222222-2222-4222-8222-222222222222"

func explicitFixture(t *testing.T, handle func(*http.Request) (*http.Response, error)) (*sessionClient, *channelTracker, context.Context) {
	t.Helper()
	client := &sessionClient{id: "session", http: &http.Client{Transport: roundTripFunc(handle)}}
	tracker := newChannelTracker(client)
	tracker.receiver = &autoReceiver{client: client, tracker: tracker, connected: true, lastBeatOK: time.Now(), sources: []string{"peer"}, generation: "generation", connectionOwned: true}
	ctx, cancel := context.WithCancel(context.Background())
	t.Cleanup(cancel)
	return client, tracker, ctx
}
func explicitResponse(body string) (*http.Response, error) {
	return &http.Response{StatusCode: 200, Header: make(http.Header), Body: io.NopCloser(strings.NewReader(body))}, nil
}
func explicitArgs() map[string]any {
	return map[string]any{"message_id": explicitMessage, "claim_id": explicitClaim}
}

func TestExplicitAcceptRetainsLostAcceptanceWithoutNativeSubmission(t *testing.T) {
	claims, acks := 0, 0
	client, state, ctx := explicitFixture(t, func(req *http.Request) (*http.Response, error) {
		var body map[string]any
		_ = json.NewDecoder(req.Body).Decode(&body)
		if strings.HasSuffix(req.URL.Path, "/deliveries/claim") {
			claims++
			if body["message_id"] != explicitMessage || body["claim_id"] != explicitClaim || body["receiver_generation"] != "generation" || body["wait_seconds"] != float64(0) {
				t.Fatalf("wrong targeted claim: %v", body)
			}
			return explicitResponse(`{"delivery":{"message_id":"` + explicitMessage + `","work_kind":"request","content":"authorized work"}}`)
		}
		acks++
		if body["claim_id"] != explicitClaim || body["outcome"] != "accepted" {
			t.Fatalf("wrong acknowledgement: %v", body)
		}
		if acks <= 2 {
			return nil, io.ErrUnexpectedEOF
		}
		return explicitResponse(`{"message":{"status":"accepted"}}`)
	})
	unrelated := state.track(ctx, "information", "info-claim", map[string]any{"kind": "message"})
	out, err := agentAccept(ctx, client, state, explicitArgs())
	if err == nil || out != nil {
		t.Fatal("lost acceptance exposed work")
	}
	pending := state.get(explicitMessage)
	if pending == nil || !pending.admissionPending() {
		t.Fatal("lost original acceptance ownership")
	}
	if len(state.admissionIDs()) != 0 {
		t.Fatal("explicit acceptance entered background native admissions")
	}
	if err := state.receiver.reconcileAdmission(ctx, explicitMessage, pending); err != nil {
		t.Fatal(err)
	}
	if acks != 2 {
		t.Fatal("background admission retried explicit work")
	}
	out, err = agentAccept(ctx, client, state, explicitArgs())
	if err != nil || out["status"] != "accepted" || claims != 1 || acks != 3 || pending.admissionPending() {
		t.Fatalf("failed same-claim retry: %v %v claims=%d acks=%d", out, err, claims, acks)
	}
	if state.get("information") != unrelated {
		t.Fatal("completed unrelated information")
	}
	if _, err = agentAccept(ctx, client, state, explicitArgs()); err != nil || claims != 1 || acks != 4 {
		t.Fatal("lost tool response cannot retry accepted receipt", err)
	}
}

func TestExplicitAcceptLostClaimRefusesNewIdentity(t *testing.T) {
	calls := 0
	client, state, ctx := explicitFixture(t, func(req *http.Request) (*http.Response, error) { calls++; return nil, io.ErrUnexpectedEOF })
	if _, err := agentAccept(ctx, client, state, explicitArgs()); err == nil {
		t.Fatal("expected lost response")
	}
	args := explicitArgs()
	args["claim_id"] = "33333333-3333-4333-8333-333333333333"
	if _, err := agentAccept(ctx, client, state, args); err == nil || calls != 1 {
		t.Fatal("replaced uncertain claim")
	}
}

func TestExplicitAcceptRejectsWrongDeliveryAndRequiresReceiver(t *testing.T) {
	for _, body := range []string{`{"delivery":null}`, `{"delivery":{"message_id":"wrong","work_kind":"request"}}`, `{"delivery":{"message_id":"` + explicitMessage + `","work_kind":"schedule"}}`} {
		t.Run(body, func(t *testing.T) {
			calls := 0
			client, state, ctx := explicitFixture(t, func(req *http.Request) (*http.Response, error) { calls++; return explicitResponse(body) })
			if out, err := agentAccept(ctx, client, state, explicitArgs()); err == nil || out != nil || calls != 1 {
				t.Fatalf("unexpected acceptance %v %v", out, err)
			}
		})
	}
	client, state, ctx := explicitFixture(t, func(req *http.Request) (*http.Response, error) {
		t.Fatal("unready receiver dispatched")
		return nil, nil
	})
	state.receiver.connected = false
	if _, err := agentAccept(ctx, client, state, explicitArgs()); err == nil {
		t.Fatal("accepted without receiver")
	}
}

func TestExplicitAcceptCannotReplaceTrackedDelivery(t *testing.T) {
	client, state, ctx := explicitFixture(t, func(req *http.Request) (*http.Response, error) {
		t.Fatal("existing ownership dispatched another claim")
		return nil, nil
	})
	held := state.track(ctx, explicitMessage, "original-claim", map[string]any{"work_kind": "request"})
	if _, err := agentAccept(ctx, client, state, explicitArgs()); err == nil {
		t.Fatal("replaced existing delivery")
	}
	if state.get(explicitMessage) != held {
		t.Fatal("lost original tracked delivery")
	}
}

func TestExplicitAcceptNamesServerBlocker(t *testing.T) {
	for _, tc := range []struct{ name, body, want, absent string }{
		{"old server", `{"delivery":null}`, notClaimable, ""},
		{"unknown code", `{"delivery":null,"blocked":{"code":"future_reason"}}`, notClaimable, ""},
		{"held information", `{"delivery":null,"blocked":{"code":"held_delivery","blocking":{"message_id":"digest-1","kind":"digest","work":false,"status":"leased","delivery_class":"information","held_by_this_session":true}}}`,
			"delivery digest-1 (digest, information) is still held by this receiver; call agent_listen once to release it, then retry the same message_id and claim_id", ""},
		{"held work", `{"delivery":null,"blocked":{"code":"held_delivery","blocking":{"message_id":"work-1","kind":"request","work":true,"status":"accepted","delivery_class":"information","held_by_this_session":true}}}`,
			"work work-1 (request, accepted) is still held by this session and only one work item runs at a time; finish it with agent_task_result", "agent_listen"},
		{"held elsewhere", `{"delivery":null,"blocked":{"code":"held_delivery","blocking":{"message_id":"x","kind":"message","work":false,"status":"leased","delivery_class":"information","held_by_this_session":false}}}`,
			"held by another session of this agent", "agent_listen"},
		{"fifo", `{"delivery":null,"blocked":{"code":"earlier_work","blocking":{"message_id":"work-0","kind":"request","work":true,"status":"queued","delivery_class":"information","held_by_this_session":false}}}`,
			"earlier queued work work-0 (request) comes first", ""},
		{"backoff", `{"delivery":null,"blocked":{"code":"retry_backoff","until":"2026-12-04T14:00:00Z"}}`, "backoff until 2026-12-04T14:00:00Z; retry the same message_id and claim_id", ""},
		{"quota", `{"delivery":null,"blocked":{"code":"quota_wait","until":"2026-12-04T15:00:00Z"}}`, "holds this work until 2026-12-04T15:00:00Z; it then resumes as the quota policy allows", "retry the same"},
		{"accepted", `{"delivery":null,"blocked":{"code":"already_accepted"}}`, "already accepted by this session", "retry"},
		{"expired", `{"delivery":null,"blocked":{"code":"expired"}}`, "expired before acceptance", "retry"},
		{"fresh start", `{"delivery":null,"blocked":{"code":"fresh_start_waiting_idle"}}`, "cannot be adopted by a running session", "retry"},
		{"kind", `{"delivery":null,"blocked":{"code":"ineligible_kind","kind":"schedule"}}`, "this is schedule", "retry"},
		{"server envelope", `{"status":"ok","data":{"delivery":null,"blocked":{"code":"retry_backoff","until":"T1"}},"delivery":null,"blocked":{"code":"retry_backoff","until":"T1"}}`, "backoff until T1", ""},
		{"adapter", `{"delivery":null,"blocked":{"code":"adapter_upgrade_required"}}`, "update cxx and restart this session", "retry"},
		{"incomplete blocker", `{"delivery":null,"blocked":{"code":"held_delivery"}}`, notClaimable, ""},
	} {
		t.Run(tc.name, func(t *testing.T) {
			client, state, ctx := explicitFixture(t, func(req *http.Request) (*http.Response, error) { return explicitResponse(tc.body) })
			out, err := agentAccept(ctx, client, state, explicitArgs())
			if err == nil || out != nil {
				t.Fatalf("unexpected acceptance %v", out)
			}
			if !strings.Contains(err.Error(), tc.want) || (tc.absent != "" && strings.Contains(err.Error(), tc.absent)) {
				t.Fatalf("message %q, want %q without %q", err, tc.want, tc.absent)
			}
			if state.get(explicitMessage) != nil {
				t.Fatal("a refused claim was tracked")
			}
		})
	}
}

// A refusal leaves the claim identity reusable: once the server re-evaluates,
// the same message_id and claim_id accept without minting a replacement claim.
func TestExplicitAcceptRetriesSamePairAfterBlocker(t *testing.T) {
	claims := 0
	client, state, ctx := explicitFixture(t, func(req *http.Request) (*http.Response, error) {
		var body map[string]any
		_ = json.NewDecoder(req.Body).Decode(&body)
		if !strings.HasSuffix(req.URL.Path, "/deliveries/claim") {
			return explicitResponse(`{"message":{"status":"accepted"}}`)
		}
		claims++
		if body["message_id"] != explicitMessage || body["claim_id"] != explicitClaim {
			t.Fatalf("retry changed the claim identity: %v", body)
		}
		if claims == 1 {
			return explicitResponse(`{"delivery":null,"blocked":{"code":"adapter_upgrade_required"}}`)
		}
		return explicitResponse(`{"delivery":{"message_id":"` + explicitMessage + `","work_kind":"request","content":"authorized work"}}`)
	})
	if out, err := agentAccept(ctx, client, state, explicitArgs()); err == nil || out != nil {
		t.Fatalf("blocked claim accepted: %v", out)
	}
	out, err := agentAccept(ctx, client, state, explicitArgs())
	if err != nil || out["status"] != "accepted" || claims != 2 {
		t.Fatalf("same-pair retry failed: %v %v claims=%d", out, err, claims)
	}
}
