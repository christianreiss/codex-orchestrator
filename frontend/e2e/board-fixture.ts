/**
 * The board op routes as the e2e suite and the screenshot matrix answer them:
 * one synthetic board (api/test/fixtures/board-console.json, whose shapes an
 * API suite holds to the real service). Every project slug gets the same board.
 *
 * `boardFixture(pathname, body)` answers a board op or returns undefined for
 * any other path; writes answer the write outcome with the card they touched.
 * The board itself always says #3 waits for the signed-in user; only the
 * inbox (the Overview, the badges and the Questions page) is empty by default.
 */
import { readFileSync } from "node:fs";

type Json = Record<string, unknown>;
const RAW = JSON.parse(readFileSync(new URL("../../api/test/fixtures/board-console.json", import.meta.url), "utf8")) as Record<string, Json>;

/** A deep copy, so a spec may change its answer without touching the next one. */
export function boardData(): {
  board_get: Json;
  board_members_list: Json;
  board_cards_search: { cards: Json[]; next_cursor: string | null; total: number };
  card_detail: Json;
  questions_list: { questions: Json[]; next_cursor: string | null };
  inbox_get: Json & { open_for_me: Json[] };
} {
  const data = structuredClone(RAW) as ReturnType<typeof boardData>;
  // The inbox carries a question without its messages; the Questions page loads the thread.
  const { messages: _messages, ...question } = data.questions_list.questions[0]!;
  const card = data.board_cards_search.cards.find((entry) => entry.number === 3)!;
  data.inbox_get.open_for_me = [{ card: { id: card.id, number: card.number, title: card.title, column: card.column, archived: false }, question }];
  return data;
}

/** The detail of any card: the full fixture for #3, the summary plus empty parts for the others. */
export function cardDetail(data: ReturnType<typeof boardData>, ref: unknown): Json | null {
  const summary = data.board_cards_search.cards.find((entry) => entry.number === Number(ref) || entry.id === ref);
  if (!summary) return null;
  if (summary.number === 3) return data.card_detail;
  const base = data.card_detail;
  return {
    ...base,
    ...summary,
    description: null, goal: null, depends_on: summary.waits_on, created_at: summary.updated_at, entered_column_at: summary.updated_at,
    evidence: [], questions: [], comments: { comments: [], next_cursor: null }, history: { events: [], next_cursor: null }, original: null,
    lease_detail: summary.lease
      ? { ...(summary.lease as Json), card_id: summary.id, generation: 1, connected: false, acquired_at: "2026-12-15T08:00:00.000Z", renewed_at: null, server_time: "2026-12-15T10:00:00.000Z" }
      : null,
    allowed_actions: (base.allowed_actions as Json[]).filter((action) => action.to !== summary.column).concat(summary.column === "coding" ? [] : [{ to: "coding", rule: "move", label: "Move", allowed: true, missing: [], advisories: [], params: [] }]),
  };
}

const outcome = (result: unknown) => ({ result, replayed: false, dry_run: false, request_id: "fixture-request" });

/**
 * `inbox: "empty"` (the default of every other spec) keeps the Overview's Needs you and the
 * Projects badge as they were; the board spec and the screenshots ask for the full inbox.
 */
export function boardFixture(pathname: string, body: unknown, data = boardData(), options: { inbox?: "full" | "empty" } = {}): Json | undefined {
  const match = /^\/admin\/board\/op\/(read|participate|manage)\/([a-z_]+)$/.exec(pathname);
  if (!match) return undefined;
  const input = (body ?? {}) as Json;
  switch (match[2]) {
    case "board_get": return data.board_get;
    case "board_members_list": return data.board_members_list;
    case "board_cards_search": return data.board_cards_search;
    case "board_cards_get": {
      const refs = Array.isArray(input.cards) ? input.cards : [3];
      return { cards: refs.map((ref) => cardDetail(data, ref)).filter(Boolean) };
    }
    case "questions_list": {
      const questions = data.questions_list.questions.filter((question) =>
        input.question_id ? question.id === input.question_id : input.card === undefined || question.card_id === input.card || question.card_number === Number(input.card));
      return { questions, next_cursor: null };
    }
    case "inbox_get":
      return options.inbox === "full"
        ? data.inbox_get
        : { counts: { open_for_me: 0, decisions_for_me: 0, waiting_for_you: 0, new_answers: 0 }, open_for_me: [], decisions_for_me: [], new_answers: [], asked_by_me: [] };
    case "board_exports_list": return { exports: [] };
    case "board_card_create": return outcome({ ...cardDetail(data, 1), number: 6, title: String(input.title ?? "New card"), revision: 1 });
    case "board_card_update":
    case "board_card_transition": return outcome(cardDetail(data, input.card ?? 3));
    default: return outcome({});
  }
}
