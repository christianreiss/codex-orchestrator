package agentportal

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/plannotice"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/testhome"
)

func planDigest(value string) string {
	sum := sha256.Sum256([]byte(value))
	return hex.EncodeToString(sum[:])
}

// Card #2 P3: the broker reads the plan brief for a SessionStart report (one
// round trip inside the hook's budget) and records the brief of every self
// response it relays, for every engine.
func TestBrokerServesAndRecordsThePlanBrief(t *testing.T) {
	for _, engine := range []string{"codex", "claude", "grok", "kimi"} {
		t.Run(engine, func(t *testing.T) {
			testhome.Isolate(t)
			digest := planDigest("plan " + engine)
			var reads atomic.Int32
			var bound atomic.Value
			bound.Store("")
			remote := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if r.URL.Path != "/host/agent-sessions/ours/agent-messaging/self" {
					w.WriteHeader(http.StatusNotFound)
					return
				}
				reads.Add(1)
				w.Header().Set("Content-Type", "application/json")
				_ = json.NewEncoder(w).Encode(map[string]any{"uuid": "x", "native_session_id": bound.Load(), "plan": map[string]any{"slug": "p", "brief": "PLAN/1 p rev 3"}, "plan_brief_digest": digest})
			}))
			defer remote.Close()
			b := &Broker{ctx: context.Background(), requests: make(map[uint64]context.CancelFunc), session: &Session{ID: "ours", Engine: engine, BridgeToken: "fixture", BaseURL: remote.URL, http: remote.Client(), receiverAllowed: true}}
			post := func(path, body string) map[string]any {
				w := httptest.NewRecorder()
				b.ServeHTTP(w, httptest.NewRequest(http.MethodPost, "/host/agent-sessions/ours/"+path, strings.NewReader(body)))
				if w.Code != http.StatusOK {
					t.Fatalf("%s: %d %s", path, w.Code, w.Body.String())
				}
				var out map[string]any
				_ = json.Unmarshal(w.Body.Bytes(), &out)
				return out
			}
			native := "33333333-3333-4333-8333-333333333333"
			if engine == "kimi" {
				native = "session_" + native
			}
			// An identity poll never reads the plan.
			if out := post("receiver/native", `{}`); out["plan_brief"] != nil || reads.Load() != 0 {
				t.Fatalf("identity poll read the plan: %v %d", out, reads.Load())
			}
			if out := post("receiver/native", `{"native_session_id":"`+native+`"}`); out["plan_brief"] != nil || reads.Load() != 0 {
				t.Fatalf("a report without plan read it: %v", out)
			}
			// The server still binds the previous transcript (the receiver has
			// not registered the new one yet): its brief is not this
			// conversation's and is dropped (feedback e132e1d8).
			for _, previous := range []string{"", "44444444-4444-4444-8444-444444444444"} {
				bound.Store(previous)
				out := post("receiver/native", `{"native_session_id":"`+native+`","plan":true}`)
				if out["native_session_id"] != native || out["plan_brief"] != nil || out["plan_brief_digest"] != nil {
					t.Fatalf("SessionStart report served the brief of transcript %q: %v", previous, out)
				}
			}
			reads.Store(0)
			bound.Store(native)
			out := post("receiver/native", `{"native_session_id":"`+native+`","plan":true}`)
			if out["native_session_id"] != native || out["plan_brief"] != "PLAN/1 p rev 3" || out["plan_brief_digest"] != digest || reads.Load() != 1 {
				t.Fatalf("SessionStart report: %v %d", out, reads.Load())
			}
			// Nothing recorded by the report itself: the hook decides.
			if delivery, _ := plannotice.Prepare(engine, "ours"); delivery != nil {
				t.Fatal("the native report published a notice")
			}
			// A relayed self response records the brief for this session.
			post("agent-messaging/self", `{}`)
			delivery, err := plannotice.Prepare(engine, "ours")
			if err != nil || delivery == nil || delivery.Notice.Brief != "PLAN/1 p rev 3" || delivery.Notice.Digest != digest {
				t.Fatalf("self not recorded: %+v %v", delivery, err)
			}
			delivery.Abort()
		})
	}
}

func TestPlanBriefNeedsTheDigestTheServerSendsToAnnouncedSessions(t *testing.T) {
	for _, raw := range []string{
		`{}`,
		`{"plan":null}`,
		`{"plan":{"brief":"PLAN/1 p"}}`,
		`{"plan":{"brief":""},"plan_brief_digest":"` + planDigest("x") + `"}`,
		`not json`,
	} {
		if _, _, ok := planBriefFrom([]byte(raw)); ok {
			t.Errorf("accepted %s", raw)
		}
	}
	if digest, brief, ok := planBriefFrom([]byte(`{"plan":{"brief":"PLAN/1 p"},"plan_brief_digest":"` + planDigest("x") + `"}`)); !ok || brief != "PLAN/1 p" || digest != planDigest("x") {
		t.Fatal("rejected a complete self response")
	}
}
