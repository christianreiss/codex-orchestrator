import { runBoardWrite, type BoardOpName } from "#lib/api/board.ts";
import { fieldErrorMap, newRequestId } from "../board-model";

/** One write of the board settings and where it stands. One that got no answer is sent again under the same id, so it cannot act twice. */
export class BoardSave {
  busy = $state(false);
  saved = $state(false);
  /** The refusal as a whole. An editor that says it at a field leaves this out. */
  error = $state<string | null>(null);
  /** What the server says about single fields, by name. */
  fields = $state<Record<string, string>>({});
  #unanswered: { key: string; id: string } | null = null;

  /** The stored result, or null when it was refused or got no answer. */
  async run<T = unknown>(name: BoardOpName, input: Record<string, unknown>): Promise<T | null> {
    const key = JSON.stringify([name, input]);
    const id = this.#unanswered?.key === key ? this.#unanswered.id : newRequestId();
    this.busy = true;
    this.saved = false;
    const answer = await runBoardWrite<T>(name, input, id);
    this.busy = false;
    this.#unanswered = !answer.ok && answer.uncertain ? { key, id } : null;
    this.fields = answer.ok ? {} : fieldErrorMap(answer.error?.field_errors);
    this.error = answer.ok ? null : answer.message;
    this.saved = answer.ok;
    return answer.ok ? answer.value.result : null;
  }

  reset(): void { this.error = null; this.fields = {}; this.saved = false; }
}
