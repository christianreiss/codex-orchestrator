/**
 * The S5 fields the server adds to every `/admin/agent-sessions` row
 * (`liveness`, `needs_operator`), derived the way the owned portal derives
 * them (api/src/services/agent-portal/owned.ts `needsOperator` and the
 * snapshot's `liveness`). Spec fixtures describe a row by presence and
 * prompt; route handlers pass it through here at response time, so a test
 * that changes `presence` or `pending_prompt` mid-way stays consistent.
 * A row that already carries a value keeps it; a null `needs_operator` is
 * derived, since fixtures default it to null and set prompts later.
 */
type Row = Record<string, unknown> & {
  liveness?: string;
  needs_operator?: unknown;
  presence?: string;
  ended_at?: string | null;
  pending_prompt?: { id: string; question: string; options?: string[]; answer_mode?: string; choices?: Array<{ label: string }>; version: number; created_at: string } | null;
  notices?: Array<{ severity: string; since: string; summary?: string }>;
  attention?: { since: string; summary: string | null; severity?: string } | null;
};

const BLOCKING = ["blocker", "critical"];

export function serverNeeds(row: Row) {
  const prompt = row.pending_prompt;
  if (prompt) return {
    kind: "question", since: prompt.created_at, summary: prompt.question, prompt_id: prompt.id, prompt_version: prompt.version,
    answer_mode: prompt.answer_mode ?? "both",
    choices: prompt.choices?.length ? prompt.choices.map((c) => c.label) : prompt.options ?? [],
  };
  // A severity-only attention is a notice, like the server's notice list.
  const notices = [...(row.notices ?? []), ...(row.attention?.severity ? [{ severity: row.attention.severity, since: row.attention.since, summary: row.attention.summary ?? undefined }] : [])];
  const notice = notices.find((n) => BLOCKING.includes(n.severity)) ?? notices[0];
  if (notice) return { kind: BLOCKING.includes(notice.severity) ? "blocker" : "notice", since: notice.since, summary: notice.summary ?? null, severity: notice.severity };
  if (row.attention) return { kind: "attention", since: row.attention.since, summary: row.attention.summary };
  return null;
}

export function serverLiveness(row: Row) {
  if (row.ended_at || row.presence === "ended") return "ended";
  return row.presence === "listening" || row.presence === "working" || row.presence === "idle" ? "live" : "offline";
}

export function withServerFields<T extends object>(rows: readonly T[]): T[] {
  return rows.map((row) => {
    const r = row as Row;
    return { ...row, liveness: r.liveness ?? serverLiveness(r), needs_operator: r.needs_operator ?? serverNeeds(r) };
  });
}
