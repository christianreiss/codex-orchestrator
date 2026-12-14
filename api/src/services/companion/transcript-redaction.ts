/**
 * The agent snapshot a device without `agent_portal.reveal_transcript` receives.
 *
 * It may see that the fleet is busy and that a conversation needs the operator,
 * never what was asked or said: names, previews, prompts, notice and attention
 * summaries and question choices are withheld. `needs_operator` keeps only
 * `{kind, since, severity}`. `last_operator_message` stays: it carries ids,
 * timestamps and delivery enums, never the message body.
 */
export function withoutTranscript<T extends Record<string, unknown>>(session: T): T {
  const needs = session.needs_operator as { kind?: unknown; since?: unknown; severity?: unknown; wait_reason?: unknown } | null | undefined;
  const attention = session.attention as { since: string; wait_reason?: unknown } | null | undefined;
  return {
    ...session,
    session_name: null,
    task_title: null,
    preview: null,
    reply_cursor: null,
    read_cursor: null,
    unread_reply_count: null,
    pending_prompt: null,
    notices: [],
    // `wait_reason` is a state, like `activity.wait_reason`, not transcript text.
    attention: attention ? { since: attention.since, ...(attention.wait_reason ? { wait_reason: attention.wait_reason } : {}) } : null,
    // Absent stays absent (legacy path); present is reduced to an allowlist.
    ...('needs_operator' in session
      ? {
          needs_operator: needs
            ? {
                kind: needs.kind,
                since: needs.since,
                ...(needs.severity ? { severity: needs.severity } : {}),
                ...(needs.wait_reason ? { wait_reason: needs.wait_reason } : {}),
              }
            : null,
        }
      : {}),
  };
}
