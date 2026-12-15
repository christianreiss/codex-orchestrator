package agentbus

import (
	"encoding/json"
	"errors"

	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/authnotice"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/contentnotice"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/plannotice"
)

// Keep the native tool result intact and add a local credential-change notice
// at a boundary both engines support. The caller acknowledges successful output.
func prepareAuthNotice(response map[string]any, engine, session string) *authnotice.Delivery {
	result, ok := response["result"].(map[string]any)
	if !ok {
		return nil
	}
	content, ok := result["content"].([]map[string]any)
	if !ok {
		return nil
	}
	delivery, err := authnotice.Prepare(engine, session)
	if err != nil || delivery == nil {
		return nil
	}
	result["content"] = append(content, map[string]any{"type": "text", "text": delivery.Notice.Message()})
	return delivery
}

// prepareContentNotice appends a fleet content-change notice the same way.
func prepareContentNotice(response map[string]any, engine, session string) *contentnotice.Delivery {
	result, ok := response["result"].(map[string]any)
	if !ok {
		return nil
	}
	content, ok := result["content"].([]map[string]any)
	if !ok {
		return nil
	}
	delivery, err := contentnotice.Prepare(engine, session)
	if err != nil || delivery == nil {
		return nil
	}
	result["content"] = append(content, map[string]any{"type": "text", "text": delivery.Notice.Message()})
	return delivery
}

// preparePlanNotice appends this session's pending plan brief (card #2, L2).
// agent_self already carries the brief in its own result (`plan.brief`), so
// there the pending brief is reserved and acknowledged without a second copy.
func preparePlanNotice(response map[string]any, engine, session, tool string) *plannotice.Delivery {
	result, ok := response["result"].(map[string]any)
	if !ok {
		return nil
	}
	content, ok := result["content"].([]map[string]any)
	if !ok {
		return nil
	}
	delivery, err := plannotice.Prepare(engine, session)
	if err != nil || delivery == nil {
		return nil
	}
	if tool == "agent_self" {
		if failed, _ := result["isError"].(bool); failed {
			delivery.Abort()
			return nil
		}
		return delivery
	}
	result["content"] = append(content, map[string]any{"type": "text", "text": delivery.Notice.Message()})
	return delivery
}

// sessionNotices holds every local notice reserved for one output, so each is
// acknowledged only once that output was actually written.
type sessionNotices struct {
	auth    *authnotice.Delivery
	content *contentnotice.Delivery
	plan    *plannotice.Delivery
}

func prepareSessionNotices(response map[string]any, engine, session, tool string) sessionNotices {
	return sessionNotices{
		auth:    prepareAuthNotice(response, engine, session),
		content: prepareContentNotice(response, engine, session),
		plan:    preparePlanNotice(response, engine, session, tool),
	}
}

func (n sessionNotices) Abort() { n.auth.Abort(); n.content.Abort(); n.plan.Abort() }

func (n sessionNotices) Commit() error {
	return errors.Join(n.auth.Commit(), n.content.Commit(), n.plan.Commit())
}

// calledTool names the tool of a tools/call request, empty for anything else.
func calledTool(req mcpRequest) string {
	var params struct {
		Name string `json:"name"`
	}
	if req.Method != "tools/call" || json.Unmarshal(req.Params, &params) != nil {
		return ""
	}
	return params.Name
}
