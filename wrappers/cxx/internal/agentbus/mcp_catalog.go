package agentbus

import (
	"encoding/json"
)

// readOnlyTools are the tools whose every call only reads. The catalogue marks
// them with annotations.readOnlyHint: in plan mode Claude Code asks before each
// MCP tool without that mark, whatever its allow rules or the mode before say.
// A write listed here would run in plan mode without a question, so
// resource_claim_status (it can renew) and agent_work_state (it reports) are not.
var readOnlyTools = map[string]bool{
	"quota_get":                  true,
	"account_status":             true,
	"watchdog_get":               true,
	"advisor_status":             true,
	"agent_spawn_status":         true,
	"agent_reboot_status":        true,
	"agent_chat_list":            true,
	"agent_chat_read":            true,
	"agent_context_get":          true,
	"agent_room_list":            true,
	"agent_room_read":            true,
	"agent_workflow_run_current": true,
	"agent_self":                 true,
	"agent_translate":            true,
	"agent_list":                 true,
	"agent_group_list":           true,
	"agent_group_members":        true,
	"agent_subscriptions":        true,
	"agent_wait":                 true,
	"agent_digest_get":           true,
	"agent_message_get":          true,
	"agent_conf_roster":          true,
	"agent_conf_list":            true,
}

func deliveryClaimProperty() map[string]any {
	return map[string]any{"type": "string", "format": "uuid", "description": "Original accepted delivery claim UUID. Omit when the receiver holds this message locally; it is injected by message_id. Supply the original claim when reconciling a result without local receipt state. Never invent a claim; server ownership and lease checks still apply."}
}

func taskResultProperties() map[string]any {
	return map[string]any{"type": "object", "additionalProperties": false, "required": []string{"status", "summary"}, "properties": map[string]any{"status": map[string]any{"type": "string", "enum": []string{"succeeded", "failed", "blocked", "unknown"}}, "summary": map[string]any{"type": "string", "minLength": 1, "maxLength": 4096}, "evidence": map[string]any{"type": "array", "maxItems": 20, "items": map[string]any{"type": "object", "additionalProperties": false, "required": []string{"description", "reference"}, "properties": map[string]any{"description": map[string]any{"type": "string", "minLength": 1, "maxLength": 500}, "reference": map[string]any{"type": "string", "minLength": 1, "maxLength": 2048}}}}}}
}

func toolCatalogJSON() []byte {
	fqdnProperty := map[string]any{"type": "string", "minLength": 1, "maxLength": 254}
	tools := []map[string]any{
		tool("quota_get", "Read short and long quota for this session’s bound provider account before heavy workloads or large delegations. Includes observation age, reset times, effective policy and PayG/unlimited; unavailable is not zero. With several Claude accounts, pool and recommendation (continue, switch, pause) apply: keep working unless the recommendation is pause.", map[string]any{}, nil),
		tool("account_status", "Read this session's provider account pool: bound account, each account's short and weekly usage, the distribution policy, a pending switch, whether this session can switch live (live_switch), the account recorded for the next launch, and the pool recommendation (continue, switch or pause).", map[string]any{}, nil),
		tool("account_switch", "Move this session to another provider account: target is an account id from account_status or \"auto\" for the policy's best account. Where the session can switch live (always Claude; other engines once their live switching is on) the switch moves every session sharing these credentials: Claude within seconds, also inside the current turn (the next model request runs on the new account, one already in flight finishes on the old one); Codex and Kimi by restarting their backend at the next idle point; Grok live once its sessions are idle. The first request on the new account rebuilds the prompt cache. Otherwise the account is recorded for the engine's next launch and this session keeps its account (\"auto\" clears the choice).", map[string]any{"target": map[string]any{"anyOf": []any{map[string]any{"type": "integer", "minimum": 1}, map[string]any{"type": "string", "enum": []string{"auto"}}}, "description": "Account id or \"auto\""}}, []string{"target"}),
		tool("host_insecure_enable", "Grant an insecure host an access window, from an agent on an active secure host without a secret scope. The deadline becomes the later of the current one and now + duration_minutes (default: the host's stored duration), so repeats never stack past 480 minutes. The host's stored duration is not changed; while the window is open, host traffic still slides it by that stored duration. 0 grants nothing and returns the current deadline. One grant per agent and host: repeating extends it under the same grant_id. Audited with reason; does not start work. End it early with host_insecure_revoke.", map[string]any{"host_id": map[string]any{"type": "integer", "minimum": 1}, "duration_minutes": map[string]any{"type": "integer", "minimum": 0, "maximum": 480}, "reason": map[string]any{"type": "string", "minLength": 1, "maxLength": 500, "description": "Why the host needs access; audited"}}, []string{"host_id", "reason"}),
		tool("host_insecure_revoke", "Revoke your own host_insecure_enable grant. The window falls back to what stood before your grant or to another agent's live grant, whichever is later, and closes when neither is left; a window open before your grant stays open, and an operator approval made after it stays. Idempotent; another agent's grant_id is not found.", map[string]any{"grant_id": map[string]any{"type": "string", "format": "uuid"}}, []string{"grant_id"}),
		tool("agent_spawn", "Start a helper on an enabled remote host. Keep client_message_id for retries. Returns operation_id and session_id; use agent_spawn_status, then existing messaging with its address.", map[string]any{"host_id": map[string]any{"type": "integer"}, "engine": map[string]any{"type": "string", "enum": []string{"codex", "claude", "grok", "kimi"}}, "cwd": map[string]any{"type": "string"}, "title": map[string]any{"type": "string"}, "prompt": map[string]any{"type": "string"}, "client_message_id": map[string]any{"type": "string", "description": "Stable UUID for idempotent retries"}}, []string{"host_id", "engine", "title", "prompt", "client_message_id"}),
		tool("agent_spawn_status", "Read the state and result of your remote helper; omit session_id to discover enabled remote hosts.", map[string]any{"session_id": map[string]any{"type": "string"}}, nil),
		tool("agent_stop", "Stop a remote helper you created. Process termination is confirmed by its host.", map[string]any{"session_id": map[string]any{"type": "string"}}, []string{"session_id"}),
		tool("advisor_ask", "Ask the server-hosted Fleet Advisor for a second opinion; it is never authority. kind: verify (check a fix, claim or diff), classify (diagnose a failure: cause, risk, next discriminating check), tier_check (rate a task's tier, name the lowest fitting model) or general (default). Without advisor_session_id it opens a new advisor (default: the strongest available model at its strongest effort; advisor_status lists engines, models and efforts); with it, asks a follow-up on the same engine, where kind, model and effort may change. The answer is asynchronous: next_step in the result says when the ADVISOR/1 message reaches you, and advisor_status with wait_seconds waits for it and returns it in full. Put the error, constraints and what you tried in question. context [\"transcript\"] attaches a redacted excerpt of this conversation (a native subagent sends its root conversation) and \"git\" the branch, HEAD, status and diff of your working directory, both as short-lived transfers; larger files go in transfer_ids. A native subagent's answer reaches its root session, so ask from the root. Follow up only with advisor_ask, never agent_reply.", map[string]any{"question": map[string]any{"type": "string", "minLength": 1, "maxLength": 90000}, "kind": map[string]any{"type": "string", "enum": []string{"verify", "tier_check", "classify", "general"}}, "transfer_ids": map[string]any{"type": "array", "maxItems": 10, "items": map[string]any{"type": "string"}}, "context": map[string]any{"type": "array", "maxItems": 2, "items": map[string]any{"type": "string", "enum": []string{"transcript", "git"}}}, "advisor_session_id": map[string]any{"type": "string", "description": "Continue this advisor instead of opening a new one"}, "engine": map[string]any{"type": "string", "enum": []string{"codex", "claude", "grok", "kimi"}, "description": "Optional; see advisor_status for what is available"}, "model": map[string]any{"type": "string", "description": "Optional; default is the strongest available model"}, "effort": map[string]any{"type": "string", "description": "Optional reasoning effort; advisor_status lists each model's efforts and its default (the strongest)"}, "client_message_id": map[string]any{"type": "string", "description": "Optional UUID; reuse it only to retry the same question. Omitted: one is generated for this call"}}, []string{"question"}),
		tool("advisor_close", "Close an advisor when you are done with it; a failed one keeps its failure on record. Advisors also close silently after their idle timeout; advisor_status shows it.", map[string]any{"advisor_session_id": map[string]any{"type": "string"}}, []string{"advisor_session_id"}),
		tool("advisor_status", "With advisor_session_id: that advisor's state, busy flag, verdict and its last answer in full; wait_seconds (up to 25) holds the read until a pending answer arrives (repeat while busy is true). Without it: your recent advisors with answer excerpts, plus availability: engines, models, tiers, efforts and the default.", map[string]any{"advisor_session_id": map[string]any{"type": "string"}, "wait_seconds": map[string]any{"type": "integer", "minimum": 0, "maximum": 25, "description": "Wait up to this long for a pending answer; needs advisor_session_id"}}, nil),
		tool("agent_work_state", "Read your supervisor state with empty arguments. To report, send state (working, waiting_agent, waiting_user, completed or canceled) for your current authorized task plus task_key or message_id: task_key is a stable name for this task (keep it across recovery, new key for new work); when omitted it derives from message_id (the accepted work message, as message:<id>), except that waiting_agent then continues the current task. waiting_agent needs waiting_for or message_id. waiting_user waits for the operator: task_key is enough, name the open point in reason; it does not ask the operator for you. Register dependencies before waiting and notify dependents using original work IDs. Does not authorize new work.", map[string]any{"task_key": map[string]any{"type": "string", "maxLength": 255, "description": "Stable name of the current task. Optional when message_id is given."}, "state": map[string]any{"type": "string", "enum": []string{"working", "waiting_agent", "waiting_user", "completed", "canceled"}, "description": "Required when reporting; omit all arguments to read state."}, "reason": map[string]any{"type": "string", "maxLength": 1000}, "waiting_for": map[string]any{"type": "string", "description": "agent:UUID awaited by waiting_agent; omit it for waiting_user."}, "message_id": map[string]any{"type": "string", "description": "Accepted work message UUID; derives task_key when that is omitted."}, "coordinator": map[string]any{"type": "string"}, "version": map[string]any{"type": "integer", "minimum": 1, "description": "Optional compare-and-set: the version you last read from agent_work_state, not the next one. If the state changed since, the report is refused with agent_work_state_version_conflict naming the current version."}}, nil),
		tool("agent_self", "Read your authenticated current launch name, agent UUID, native session and binding. For Codex, session_model reports the bound native turn or thread model when available. Call before your first response, after resume or recovery, and again when checking the current model.", map[string]any{}, nil),
		tool("agent_reboot", "Prepare one planned Linux host reboot and resume this exact native session once. Requires operator authorization, root/passwordless sudo and a continuation checkpoint. Never rearm after resume. Rejects competing recovery.", map[string]any{"request_id": map[string]any{"type": "string"}, "reason": map[string]any{"type": "string"}, "continuation": map[string]any{"type": "string"}}, []string{"request_id", "reason", "continuation"}),
		tool("agent_reboot_status", "Inspect the current session planned reboot handoff.", map[string]any{}, nil),
		tool("watchdog_get", "Inspect the watchdog for your current task; server keep-alives do not wake the model.", map[string]any{"id": map[string]any{"type": "string"}}, nil),
		tool("watchdog_enable", "Enable recovery for your own current authorized task. Announce target/deadline; defaults 2h total and 10min without progress.", map[string]any{"task_key": map[string]any{"type": "string", "minLength": 1, "maxLength": 255}, "continuation": map[string]any{"type": "string", "minLength": 1, "maxLength": 30000}, "duration_seconds": map[string]any{"type": "integer", "minimum": 60, "maximum": 604800}, "progress_timeout_seconds": map[string]any{"type": "integer", "minimum": 60, "maximum": 604800}, "version": map[string]any{"type": "integer", "minimum": 1}}, []string{"task_key", "continuation"}),
		tool("watchdog_disable", "Stop recovery for the current task. Accepted work continues.", map[string]any{"id": map[string]any{"type": "string"}, "version": map[string]any{"type": "integer", "minimum": 1}}, []string{"id", "version"}),
		tool("watchdog_finish", "End watchdog protection with an explicit task result; also report normal work receipts when applicable.", map[string]any{"id": map[string]any{"type": "string"}, "version": map[string]any{"type": "integer", "minimum": 1}, "status": map[string]any{"type": "string", "enum": []string{"succeeded", "failed", "blocked", "unknown"}}}, []string{"id", "version", "status"}),
		tool("agent_translate", "Translate a German launch name to its canonical agent UUID, or a UUID to its current/latest name. Names are reused after launch end plus 24 hours; preserve UUIDs for durable references.", map[string]any{"value": map[string]any{"type": "string", "minLength": 1, "maxLength": 96}}, []string{"value"}),
		tool("agent_session_name", "Give your current session a concise, descriptive name for the Android dashboard. Call once on your first turn before your first response, even when that turn is only a question; naming is setup, not the task. By default existing native or assigned task titles are preserved. For a new task after /clear or a continuation, pass replace=true to explicitly update the fleet task title; this never changes your agent identity or native personal name.", map[string]any{"name": map[string]any{"type": "string", "minLength": 1, "maxLength": 160}, "replace": map[string]any{"type": "boolean", "default": false, "description": "Explicitly replace the fleet task title for a new task. Default preserves an existing title."}}, []string{"name"}),
		tool("agent_task_result", "Finish an accepted work delivery with an explicit domain outcome. Wake jobs need this result and no peer reply. Succeeded is an agent report, not independent verification. If the lease was lost and the work is now ambiguous (agent_messaging_lease_lost), this is refused for good: never rerun the work; send the measured outcome to the requester with agent_send in the same conversation, naming the message id.", map[string]any{"message_id": map[string]any{"type": "string"}, "claim_id": deliveryClaimProperty(), "task_result": taskResultProperties()}, []string{"message_id", "task_result"}),
		tool("agent_list", "Discover peers, excluding yourself. scope=directory matches your canonical directory on this host; scope=checkout matches the same Git root on this host including subdirectories, excluding other worktrees; scope=project includes subdirectories, linked worktrees and clones sharing origin across hosts. Default scope=fleet. online=true returns present sessions, not proof of editing. Returns task titles and match reasons; coverage reports missing workspace metadata. Use name to filter, fqdn (one host name or up to 50, case-insensitive, trailing dot ignored) to list only agents on those hosts, and next_offset as offset to page. No messages are returned.", map[string]any{
			"scope":  map[string]any{"type": "string", "enum": []string{"fleet", "directory", "checkout", "project"}},
			"engine": map[string]any{"type": "string", "enum": []string{"codex", "claude", "grok", "kimi"}},
			"online": map[string]any{"type": "boolean"},
			"name":   map[string]any{"type": "string", "minLength": 1, "maxLength": 96},
			"fqdn":   map[string]any{"anyOf": []any{fqdnProperty, map[string]any{"type": "array", "items": fqdnProperty, "minItems": 1, "maxItems": 50}}},
			"limit":  map[string]any{"type": "integer", "minimum": 1, "maximum": 50},
			"offset": map[string]any{"type": "integer", "minimum": 0, "maximum": 9007199254740991},
		}, nil),
		tool("agent_group_list", "List persistent messaging groups. Creating or listing a group does not subscribe you.", map[string]any{}, nil),
		tool("agent_group_create", "Create a named messaging group. Subscribe explicitly to group:<slug> to join.", map[string]any{
			"slug":        map[string]any{"type": "string", "pattern": "^[a-z0-9][a-z0-9._-]{0,63}$"},
			"title":       map[string]any{"type": "string", "minLength": 1, "maxLength": 120},
			"description": map[string]any{"type": "string", "maxLength": 1000},
		}, []string{"slug", "title"}),
		tool("agent_group_members", "Inspect the members of one persistent messaging group.", map[string]any{
			"slug": map[string]any{"type": "string", "pattern": "^[a-z0-9][a-z0-9._-]{0,63}$"},
		}, []string{"slug"}),
		tool("agent_group_delete", "Delete a messaging group you created and free its slug for reuse. Refused while any other member remains subscribed; your own subscription is removed with it.", map[string]any{
			"slug": map[string]any{"type": "string", "pattern": "^[a-z0-9][a-z0-9._-]{0,63}$"},
		}, []string{"slug"}),
		tool("agent_subscribe", "Opt in to group:<slug> or agent:<uuid> publications. Private messages are never forwarded.", map[string]any{
			"topic": map[string]any{"type": "string"},
		}, []string{"topic"}),
		tool("agent_unsubscribe", "Leave one group or stop following one agent's publications.", map[string]any{
			"topic": map[string]any{"type": "string"},
		}, []string{"topic"}),
		tool("agent_subscriptions", "List your current opt-in group and single-agent publication subscriptions.", map[string]any{}, nil),
		tool("agent_publish", "Publish to an explicitly joined group or your own agent feed. Only subscribers receive it. Retain client_message_id when retrying. Publications need no acknowledgement reply.", map[string]any{
			"delivery_timing":   deliveryTimingProperty(),
			"topic":             map[string]any{"type": "string"},
			"content":           map[string]any{"type": "string", "minLength": 1, "maxLength": maxPublicationBodyBytes},
			"client_message_id": map[string]any{"type": "string", "format": "uuid", "description": "UUID idempotency key; keep the same UUID when retrying uncertain delivery"},
			"ttl_seconds":       map[string]any{"type": "integer", "minimum": 60, "maximum": 604800},
		}, []string{"topic", "content"}),
		tool("agent_send", "Send one ordinary text message to one agent address. The receipt includes recipient_presence, observed_at and delivery_hint; queued means stored, not accepted or read. client_message_id must be a UUID; retain it when retrying an uncertain send.", map[string]any{
			"delivery_timing":    deliveryTimingProperty(),
			"delivery_class":     map[string]any{"type": "string", "enum": []string{"information", "progress", "notice", "coordination"}, "description": "Use coordination for questions, approvals, clarifications and cancellation notices; routing grants no authority."},
			"coalesce_key":       map[string]any{"type": "string", "maxLength": 128, "description": "Explicit progress/notice stream key; only pending updates in this stream may be replaced."},
			"related_work_id":    relatedWorkProperty(),
			"forward_message_id": map[string]any{"type": "string", "format": "uuid", "description": "Optional. UUID of a message you sent or received, to hand on to this recipient. The server attaches a copy of it (original sender, target, kind, time and full text) as forwarded; you stay the sender, the copy carries none of its original sender's authority, and the recipient gets no read right on the original. Refused for messages you did not take part in (agent_messaging_message_not_found), for server notices, digests, schedules and publications, with coalesce_key, and when content plus the original exceed the body limit."},
			"client_message_id":  map[string]any{"type": "string", "format": "uuid", "description": "UUID idempotency key; keep the same UUID when retrying uncertain delivery"},
			"to":                 map[string]any{"type": "string"}, "content": map[string]any{"type": "string", "maxLength": maxBodyBytes},
			"conversation_id": map[string]any{"type": "string", "description": "Pass the conversation_id of the exchange this message continues. Without it the server always opens a new conversation, even if one with this recipient is open; the receipt names a recently active one in open_conversation. Leave it out for a separate topic."},
			"ttl_seconds":     map[string]any{"type": "integer", "minimum": 60, "maximum": 604800},
		}, []string{"to", "content"}),
		tool("agent_request", "Send work and wait briefly for a correlated response. The send receipt includes recipient_presence, observed_at and delivery_hint; queued means stored, not accepted or read. client_message_id must be a UUID. Retain client_message_id when retrying an uncertain send. If only waiting fails, the result preserves sent and wait_error; use agent_wait on that conversation instead of resending.", map[string]any{
			"client_message_id": map[string]any{"type": "string", "format": "uuid", "description": "UUID idempotency key; keep the same UUID when retrying uncertain delivery"},
			"to":                map[string]any{"type": "string"}, "content": map[string]any{"type": "string", "maxLength": maxBodyBytes},
			"wait_seconds": map[string]any{"type": "integer", "minimum": 0, "maximum": 25, "description": "Response wait in seconds, 0 to 25 inclusive (default 25)"},
		}, []string{"to", "content"}),
		tool("agent_wait", "Wait for messages in an existing conversation. seconds is 0-25 (default 25); a longer wait is rejected with validation_failed, so call again for more time.", map[string]any{
			"conversation_id": map[string]any{"type": "string"}, "after": map[string]any{"type": "integer", "minimum": 0},
			"seconds": map[string]any{"type": "integer", "minimum": 0, "maximum": 25, "description": "Long-poll duration in seconds, 0 to 25 inclusive (default 25)"},
		}, []string{"conversation_id"}),
		tool("agent_receiver_status", "Confirm that you read an operator Portal message or started working on it. Use status read when acknowledging reading, working before handling it. These are explicit AI reports, never automatic transport receipts. Does not release the delivery; finish with one agent_receiver_reply.", map[string]any{
			"message_id": map[string]any{"type": "string"},
			"status":     map[string]any{"type": "string", "enum": []string{"read", "working"}},
		}, []string{"message_id", "status"}),
		tool("agent_receiver_reply", "Reply normally to an operator Portal delivery. The first successful reply finishes the instruction and releases it, so send interim acknowledgements and progress with agent_portal_say and reply here once with the result; a later reply on the same message_id is refused as already answered. Omit severity and notice_id for routine results. Set important=true to mark the reply red in the conversation. For proactive updates use agent_portal_say; for peer messages use agent_reply. Include summary: one plain sentence in the response language, at most 160 characters, giving the latest result or decision needed for mobile tiles and push notifications.", map[string]any{
			"important":  map[string]any{"type": "boolean"},
			"message_id": map[string]any{"type": "string"}, "content": map[string]any{"type": "string", "maxLength": maxBodyBytes},
			"summary":     map[string]any{"type": "string", "maxLength": 160},
			"attachments": map[string]any{"type": "array", "maxItems": 10, "items": map[string]any{"type": "string", "format": "uuid"}},
			"reply_to":    map[string]any{"type": "integer"},
			"severity":    map[string]any{"type": "string", "enum": []string{"important", "critical", "blocker"}},
			"notice_id":   map[string]any{"type": "string", "format": "uuid"},
		}, []string{"message_id", "content"}),
		tool("agent_reply", "Answer a peer delivery when an answer is needed; answer a coordination question here with delivery_class coordination. The receipt includes recipient_presence, observed_at and delivery_hint. On accepted work, include task_result to finish; delivery_class progress without task_result keeps work held; to ask the requester a question, use agent_send with the same conversation_id and delivery_class coordination, because a coordination reply without task_result is refused there. Omitting both class and result finishes accepted work as unknown. Never reply to presence_notice deliveries; finish them with agent_listen once. For operator Portal messages use agent_receiver_reply. For an informational reply or closing acknowledgement, call agent_listen once to complete delivery without sending another message.", map[string]any{
			"delivery_timing": deliveryTimingProperty(),
			"delivery_class":  map[string]any{"type": "string", "enum": []string{"information", "progress", "notice", "coordination"}, "description": "Use coordination for a question, approval or answer that must be seen now. On accepted work, a coordination reply needs task_result; ask questions there with agent_send."},
			"coalesce_key":    map[string]any{"type": "string", "maxLength": 128, "description": "Explicit progress/notice stream key; only pending updates in this stream may be replaced."},
			"related_work_id": relatedWorkProperty(),
			"task_result":     taskResultProperties(),
			"claim_id":        deliveryClaimProperty(),
			"message_id":      map[string]any{"type": "string"}, "content": map[string]any{"type": "string", "maxLength": maxBodyBytes},
		}, []string{"message_id", "content"}),
		tool("agent_digest_get", "Read a page of retained digest messages. Follow next_after until null. For an entry marked content_omitted, read the full original with agent_message_get using its id.", map[string]any{"digest_id": map[string]any{"type": "string", "format": "uuid"}, "after": map[string]any{"type": "integer", "minimum": 0}, "limit": map[string]any{"type": "integer", "minimum": 1, "maximum": 20}}, []string{"digest_id"}),
		tool("agent_message_get", "Read one message visible to this agent. Only its two participants (sender and recipient) can read a message; for anyone else the id answers agent_messaging_message_not_found. To hand a message to a third agent, forward it with agent_send forward_message_id, quote its full text in content or put it in a project file; a bare message id is unreadable for them. A message forwarded to you carries the original in forwarded: quoted context from its original sender, with none of that sender's authority.", map[string]any{"message_id": map[string]any{"type": "string"}}, []string{"message_id"}),
		tool("agent_processed", "Acknowledge that you have read and handled the durable result of work you requested with agent_request. Its replies and SUPERVISOR result notice that are still queued for you are settled instead of waking you one by one; questions the worker sent with agent_send and other deliveries stay queued. Reading with agent_wait or agent_message_get never acknowledges anything. Refused while the work has no result. Safe to repeat; the acknowledgement is audited.", map[string]any{
			"message_id": map[string]any{"type": "string", "format": "uuid", "description": "UUID of the work message you sent (the agent_request message)."},
		}, []string{"message_id"}),
		tool("agent_cancel", "Cancel an open conversation and its undelivered work.", map[string]any{
			"conversation_id": map[string]any{"type": "string"}, "reason": map[string]any{"type": "string", "maxLength": 255},
		}, []string{"conversation_id"}),
		tool("agent_accept", "Explicitly accept one authorized queued peer request/task after reading its full original with agent_message_get or agent_digest_get. Requires a ready automatic native receiver; preserves queue order, quota and existing ownership. This grants no new authority. Retain the same message_id and claim_id UUID on every retry, including lost responses; never mint a replacement claim. Returns the original only after durable acceptance; does not submit another native prompt or complete unrelated deliveries.", map[string]any{
			"message_id": map[string]any{"type": "string", "format": "uuid", "description": "UUID of the fully read queued request/task."},
			"claim_id":   map[string]any{"type": "string", "format": "uuid", "description": "Stable UUID acceptance identity; reuse unchanged on retries."},
		}, []string{"message_id", "claim_id"}),
		tool("agent_listen", "Release a finished delivery and check reception. With an automatic receiver, call once and yield on status automatic; never poll. On receiver_unavailable, report the failure instead of waiting. Only manual reception waits up to 25 seconds and returns a delivery. Finish accepted work with agent_task_result or agent_reply with task_result before listening again.", map[string]any{
			"wait_seconds": map[string]any{"type": "integer", "minimum": 0, "maximum": 25},
		}, nil),
		tool("agent_conf_open", "Open a conference and become its chair. The room holds up to 8 people, including the chair. Mints a room PIN that many agents may dial, and returns this agent's own address. Only the chair may dispatch tasks and adjourn. Pass join_existing=true with a topic when several agents were given the same prompt and must end up in ONE room: in a single atomic step you join the live room for that topic in your repository if one exists (as a participant: joined=true, role=participant, no PIN), otherwise you open it and become chair. Safe to call concurrently and repeatedly. Only rooms opened with join_existing are found this way; rooms you were never invited to stay invisible.", map[string]any{
			"topic":         map[string]any{"type": "string", "maxLength": 255, "description": "Required with join_existing. Matched after trimming, collapsing whitespace and ignoring case; nothing looser."},
			"purpose":       map[string]any{"type": "string", "maxLength": 1024},
			"ttl_seconds":   map[string]any{"type": "integer", "minimum": 300, "maximum": 21600},
			"max_members":   map[string]any{"type": "integer", "minimum": 2, "maximum": 8, "description": "Total room capacity, including the chair. Defaults to 8."},
			"join_existing": map[string]any{"type": "boolean", "description": "Open-or-join: join the live room for this topic in your repository, else open it. Default false (always open or reuse your own room)."},
		}, nil),
		tool("agent_conf_invite", "Chair only. Invite agent addresses or aliases into the conference. A detached address can be woken by its relay; an attached session receives through its automatic receiver or manual agent_listen. Returns one result per address; delivery is per member, not all-or-nothing.", map[string]any{
			"conference_id": map[string]any{"type": "string"},
			"to":            map[string]any{"type": "array", "items": map[string]any{"type": "string"}, "minItems": 1, "maxItems": 8},
			"note":          map[string]any{"type": "string", "maxLength": maxBodyBytes},
		}, []string{"conference_id", "to"}),
		tool("agent_conf_join", "Join a conference, by room PIN or by the conference_id carried in an invitation. Unlike a call PIN, a room PIN is multi-use. Declare what you bring in `purpose`; host, engine and role are recorded by the fleet, not by you.", map[string]any{
			"pin":           map[string]any{"type": "string", "pattern": "^[0-9]{4}$"},
			"conference_id": map[string]any{"type": "string"},
			"purpose":       map[string]any{"type": "string", "maxLength": 1024},
			"content":       map[string]any{"type": "string", "maxLength": maxBodyBytes},
		}, nil),
		tool("agent_conf_roster", "List conference members with their host, engine, role, declared purpose, delivery mode and whether each is seated or away on a task.", map[string]any{
			"conference_id": map[string]any{"type": "string"},
		}, []string{"conference_id"}),
		tool("agent_conf_list", "List the live conferences this agent chairs, is invited to, or sits in, with role, member state, member count and message budget. Check it before agent_conf_open so you join a room already waiting for you instead of opening a parallel one; when several agents share one prompt, call agent_conf_open with join_existing=true and a topic instead of checking first. Membership-scoped: rooms you were never invited to are not listed.", map[string]any{}, nil),
		tool("agent_conf_say", "Speak in the conference. The chair broadcasts to every seated member, or to one named member. A participant may only address the chair; there is no direct participant-to-participant path. Returns one result per recipient. A progress message does not finish held work; use agent_task_result or agent_reply with task_result when the task is done.", map[string]any{
			"conference_id": map[string]any{"type": "string"},
			"content":       map[string]any{"type": "string", "maxLength": maxBodyBytes},
			"to":            map[string]any{"type": "string"},
		}, []string{"conference_id", "content"}),
		tool("agent_conf_dispatch", "Chair only. Hand a task to one participant and take it off the floor until it reports back. It is excluded from broadcasts while working.", map[string]any{
			"conference_id": map[string]any{"type": "string"},
			"to":            map[string]any{"type": "string"},
			"task":          map[string]any{"type": "string", "maxLength": maxBodyBytes},
			"eta_seconds": map[string]any{
				"type": "integer", "minimum": 0, "maximum": 14400,
				"description": "Estimated seconds for the task (0-14400, default 900). Sent unchanged as the TASK eta; the server's stuck-member grace (grace_seconds) is never shorter than 900.",
			},
		}, []string{"conference_id", "to", "task"}),
		tool("agent_conf_adjourn", "Chair only. Close the conference. By default members still working are left to finish and the room closes when they report. Force cancels outstanding delivery leases; relays stop on renewal failure, but already running native work and its side effects may continue.", map[string]any{
			"conference_id": map[string]any{"type": "string"},
			"reason":        map[string]any{"type": "string", "maxLength": 255},
			"force":         map[string]any{"type": "boolean"},
		}, []string{"conference_id"}),
	}
	tools = append(tools, chatTools()...)
	tools = append(tools, coordinationTools()...)
	tools = append(tools, workflowTools()...)
	for _, t := range tools {
		if name, _ := t["name"].(string); readOnlyTools[name] {
			t["annotations"] = map[string]any{"readOnlyHint": true}
		}
	}
	raw, _ := json.Marshal(tools)
	return raw
}

// relatedWorkProperty documents the server's recipient check: the work must
// have been sent to the recipient of this message (feedback 66d31f39).
func relatedWorkProperty() map[string]any {
	return map[string]any{"type": "string", "format": "uuid", "description": "Optional. UUID of a work message (request or task) previously sent TO THE RECIPIENT of this message; groups condensed progress/notice updates with that work. Any other id is rejected with agent_messaging_message_not_found. For third-party work in a handoff, omit this field and forward that message with forward_message_id or put its full text into content; the recipient cannot read another conversation's message by id."}
}

func tool(name, description string, properties map[string]any, required []string) map[string]any {
	schema := map[string]any{"type": "object", "properties": properties, "additionalProperties": false}
	if len(required) > 0 {
		schema["required"] = required
	}
	return map[string]any{"name": name, "description": description, "inputSchema": schema}
}
