package agentbus

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"

	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/agentportal"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/plannotice"
)

func runReceiverDoctor(stdout io.Writer) error {
	client, err := sessionClientFromEnv(10 * time.Second)
	if err != nil {
		receivers, err := agentportal.LocalReceivers()
		if err != nil {
			return err
		}
		sessions := []map[string]any{}
		for _, entry := range receivers {
			c := sessionClientAt(entry.Socket, entry.SessionID, 2*time.Second)
			var status map[string]any
			if err := c.receiver(context.Background(), "status", map[string]any{}, &status); err != nil {
				status = map[string]any{"state": "unavailable", "reason": "broker or server unavailable"}
			}
			if policy := channelPolicyFor(entry.Socket); policy != "" {
				status["channel_policy"] = policy
			}
			sessions = append(sessions, map[string]any{"session_id": entry.SessionID, "engine": entry.Engine, "evidence": status})
		}
		return writeJSON(stdout, map[string]any{"sessions": sessions})
	}
	var out map[string]any
	if err = client.receiver(context.Background(), "status", map[string]any{}, &out); err != nil {
		_ = writeJSON(stdout, map[string]any{"session_id": client.id, "receiver": map[string]any{"state": "unavailable", "failure": sanitizedError(err)}})
		return err
	}
	if policy := channelPolicyFor(os.Getenv(envSocket)); policy != "" {
		if receiverOut, ok := out["receiver"].(map[string]any); ok {
			receiverOut["channel_policy"] = policy
		}
	}
	return writeJSON(stdout, out)
}

// channelPolicyFor reads back the marker agentportal.recordChannelPolicy
// leaves beside a Claude launch's per-session plugin directory: "approved"
// when Claude Code's channel gate actually registered push delivery,
// "fallback" when it fell back to the interactive dev-channel confirmation
// and nothing is proven delivered. Empty (not present, not readable, not a
// Claude session) means no opinion -- callers must not treat that as failure.
func channelPolicyFor(socket string) string {
	socket = strings.TrimSpace(socket)
	if socket == "" {
		return ""
	}
	plugin := filepath.Join(filepath.Dir(socket), agentportal.PluginName)
	data, err := os.ReadFile(filepath.Join(plugin, agentportal.ChannelPolicyMarker))
	if err != nil {
		return ""
	}
	return strings.TrimSpace(string(data))
}

// SessionStart hook. Stdout stays empty — native prompts unchanged — except
// for Claude when the session holds an open plan role: then it carries the
// server-rendered plan brief as additionalContext (card #2, L3). Kimi and Grok
// record the brief for their next prompt or cxx-agent tool result instead:
// whether their SessionStart output enters the model context is unverified.
func reportNativeSession(stdin io.Reader, stdout io.Writer) error {
	var input struct {
		SessionID string `json:"session_id"`
		GrokID    string `json:"sessionId"`
		Source    string `json:"source"`
	}
	if err := json.NewDecoder(io.LimitReader(stdin, 1<<20)).Decode(&input); err != nil {
		return err
	}
	claude := input.SessionID != "" && os.Getenv("CXX_AGENT_PORTAL_ENGINE") != "kimi"
	if input.SessionID == "" {
		input.SessionID = input.GrokID
	}
	if input.SessionID == "" {
		return errors.New("native session identity missing")
	}
	client, err := sessionClientFromEnv(3 * time.Second)
	if err != nil {
		return err
	}
	var native nativeReport
	if err := client.receiver(context.Background(), "native", map[string]any{"native_session_id": input.SessionID, "plan": true}, &native); err != nil {
		if claude && nativeSessionBusy(err) {
			return writeJSON(stdout, map[string]string{"systemMessage": claudeWriterBusyMessage})
		}
		return err
	}
	if claude || os.Getenv("CXX_AGENT_PORTAL_ENGINE") == "kimi" {
		// Parallel SessionStart hooks race: the activity hook is refused until
		// this identity is bound, so report the idle prompt from here, after it.
		ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
		_ = client.receiver(ctx, "activity-hook", agentportal.ActivityHook{NativeID: input.SessionID, Event: "SessionStart", Source: input.Source}, nil)
		cancel()
	}
	return reinjectPlan(stdout, input.SessionID, input.Source, native)
}

// nativeReport is the broker's answer to a SessionStart report. A broker
// without plan support answers only native_session_id.
type nativeReport struct {
	NativeID   string `json:"native_session_id"`
	PlanBrief  string `json:"plan_brief"`
	PlanDigest string `json:"plan_brief_digest"`
}

// planContextLost reports whether a SessionStart source means the model lost
// what it knew: compaction, resume or clear. A startup is a new conversation.
// Grok sends no source; every Grok SessionStart counts as a resume (§5.3).
func planContextLost(engine, source string) bool {
	switch source {
	case "compact", "resume", "clear":
		return true
	case "startup":
		return false
	}
	return engine == "grok"
}

// reinjectPlan delivers the plan brief a SessionStart report returned.
//
//   - Claude: printed as SessionStart additionalContext and acknowledged, so
//     the next prompt or tool result does not repeat it.
//   - Kimi and Grok: recorded for this session; it rides the next prompt hook
//     (Kimi) or cxx-agent tool result (both).
func reinjectPlan(stdout io.Writer, nativeID, source string, native nativeReport) error {
	if native.PlanDigest == "" || native.PlanBrief == "" {
		return nil
	}
	// Decided by the managed engine, never by the payload's spelling: a Grok
	// payload may carry session_id too, and Grok must not print.
	engine := os.Getenv("CXX_AGENT_PORTAL_ENGINE")
	claude := engine == "claude"
	session := os.Getenv(envSessionID)
	epoch := nativeID + ":" + source + ":" + strconv.FormatInt(time.Now().UnixNano(), 10)
	var err error
	if claude || planContextLost(engine, source) {
		err = plannotice.ContextLost(engine, session, native.PlanDigest, native.PlanBrief, epoch)
	} else {
		err = plannotice.Observe(engine, session, native.PlanDigest, native.PlanBrief)
	}
	if err != nil || !claude {
		return nil
	}
	delivery, err := plannotice.Prepare(engine, session)
	if err != nil || delivery == nil {
		return nil
	}
	defer delivery.Abort()
	if err := writeJSON(stdout, map[string]any{
		"hookSpecificOutput": map[string]any{"hookEventName": "SessionStart", "additionalContext": delivery.Notice.Message()},
	}); err != nil {
		return err
	}
	return delivery.Commit()
}

const claudeWriterBusyMessage = "Another managed session is using this conversation. Continue there, choose a different conversation, or retry after the other session releases it."

func nativeSessionBusy(err error) bool {
	var apiErr *APIError
	return errors.As(err, &apiErr) && apiErr.Status == http.StatusConflict && apiErr.Code == "native_session_busy"
}

func (r *autoReceiver) claudeIdentity(ctx context.Context) (string, error) {
	var out struct {
		NativeID string `json:"native_session_id"`
	}
	err := r.client.receiver(ctx, "native", map[string]any{}, &out)
	return out.NativeID, err
}
