package agentbus

import (
	"errors"

	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/authnotice"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/contentnotice"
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

// sessionNotices holds every local notice reserved for one output, so each is
// acknowledged only once that output was actually written.
type sessionNotices struct {
	auth    *authnotice.Delivery
	content *contentnotice.Delivery
}

func prepareSessionNotices(response map[string]any, engine, session string) sessionNotices {
	return sessionNotices{auth: prepareAuthNotice(response, engine, session), content: prepareContentNotice(response, engine, session)}
}

func (n sessionNotices) Abort() { n.auth.Abort(); n.content.Abort() }

func (n sessionNotices) Commit() error { return errors.Join(n.auth.Commit(), n.content.Commit()) }
