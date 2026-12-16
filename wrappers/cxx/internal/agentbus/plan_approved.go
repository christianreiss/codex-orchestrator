package agentbus

import (
	"context"
	"encoding/json"
	"io"
	"time"
)

// reportPlanApproved answers Claude's PostToolUse hook on ExitPlanMode: the
// requester just approved a native plan. The broker returns the server's
// sentence about recording it as an orchestrator plan; without one (Plans off,
// older server, any failure) stdout stays empty.
func reportPlanApproved(stdin io.Reader, stdout io.Writer) error {
	var h struct {
		AgentID string `json:"agent_id"`
	}
	// The payload carries the whole plan; only the subagent marker matters.
	if err := json.NewDecoder(io.LimitReader(stdin, 4<<20)).Decode(&h); err != nil {
		return err
	}
	if subagentHook(h.AgentID) {
		return nil
	}
	const budget = 3 * time.Second
	client, err := sessionClientFromEnv(budget)
	if err != nil {
		return err
	}
	ctx, cancel := context.WithTimeout(context.Background(), budget)
	defer cancel()
	var out struct {
		Note string `json:"note"`
	}
	if err := client.receiver(ctx, "plan-approval", map[string]any{}, &out); err != nil || out.Note == "" {
		return err
	}
	return writeJSON(stdout, map[string]any{
		"hookSpecificOutput": map[string]any{"hookEventName": "PostToolUse", "additionalContext": out.Note},
	})
}
