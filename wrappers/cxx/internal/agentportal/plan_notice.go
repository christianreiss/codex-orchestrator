package agentportal

import (
	"context"
	"encoding/json"
	"net/http"
	"net/url"
	"time"

	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/plannotice"
)

// planNativeBudget bounds the self read a SessionStart report makes for the
// plan brief: the hook's whole client budget is three seconds.
const planNativeBudget = 1500 * time.Millisecond

// selfPlan is the part of an agent-messaging/self response that carries the
// plan brief (card #2, L2). The server sends plan_brief_digest only to a
// session that announced plan_notice_version 1; the text is in plan.brief.
type selfPlan struct {
	Plan *struct {
		Brief string `json:"brief"`
	} `json:"plan"`
	Digest string `json:"plan_brief_digest"`
}

// planBriefFrom reads the brief and its digest from a self response.
func planBriefFrom(raw []byte) (digest, brief string, ok bool) {
	var self selfPlan
	if json.Unmarshal(raw, &self) != nil || self.Plan == nil || self.Digest == "" || self.Plan.Brief == "" {
		return "", "", false
	}
	return self.Digest, self.Plan.Brief, true
}

// observePlan records the brief of an authenticated self response for this
// session. It is delivered once per plan change on the next prompt hook or
// cxx-agent tool result; agent_self itself already shows it.
func (s *Session) observePlan(raw []byte) {
	if digest, brief, ok := planBriefFrom(raw); ok {
		_ = plannotice.Observe(s.Engine, s.ID, digest, brief)
	}
}

// nativePlanBrief reads the session's current brief for a SessionStart report.
// Any failure means no brief: a hook must never wait on the plan.
//
// The brief belongs to the address bound to nativeID. A launch that starts a
// new conversation (startup, clear, resume of another transcript) reports the
// new transcript here before its receiver binds it on the server, so the self
// read may still answer for the previous transcript's address and its plan
// role. Such a brief is not this conversation's: it is dropped, and the next
// poll or self response delivers the right one once the binding moved.
func (b *Broker) nativePlanBrief(nativeID string) (digest, brief string) {
	ctx, cancel := context.WithTimeout(b.ctx, planNativeBudget)
	defer cancel()
	var raw json.RawMessage
	if err := b.session.bridgeJSON(ctx, http.MethodPost, "/host/agent-sessions/"+url.PathEscape(b.session.ID)+"/agent-messaging/self", map[string]any{}, &raw); err != nil {
		return "", ""
	}
	var bound struct {
		NativeID string `json:"native_session_id"`
	}
	if json.Unmarshal(raw, &bound) != nil || bound.NativeID == "" || bound.NativeID != nativeID {
		return "", ""
	}
	digest, brief, _ = planBriefFrom(raw)
	return digest, brief
}

// planApprovalNote reads the server's sentence about recording an approved
// native plan as an orchestrator plan (card #2). "" when the Plans module is
// off, the server predates the route, or anything fails: the hook never waits.
func (b *Broker) planApprovalNote() string {
	ctx, cancel := context.WithTimeout(b.ctx, planNativeBudget)
	defer cancel()
	var out struct {
		Note string `json:"note"`
	}
	if err := b.session.bridgeJSON(ctx, http.MethodPost, "/host/agent-sessions/"+url.PathEscape(b.session.ID)+"/agent-messaging/plan-approval-note", map[string]any{}, &out); err != nil {
		return ""
	}
	return out.Note
}
