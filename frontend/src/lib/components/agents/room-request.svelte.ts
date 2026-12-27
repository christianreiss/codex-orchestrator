/**
 * A request to the rooms API that must not happen twice: a message, a change of the members, a new room. The
 * server keeps each under its `client_request_id`, so the same thing asked again after a lost answer keeps its
 * id, and whatever says something else gets one of its own (INT-8). Nothing here locks what was typed.
 */
import { api } from "#lib/api/client.ts";
import { roomRoot } from "#lib/api/roomChats.ts";
import { refusedReason } from "./conversation-gate";

/** A request that did not go through: refused, with the reason, or null when its answer was lost. */
export type FailedRequest<Body> = { request: Body & { client_request_id: string }; refused: string | null };

/** What a request says, whatever its id and the order of its fields. */
const said = (body: object) =>
  JSON.stringify(Object.entries(body).filter(([key, value]) => key !== "client_request_id" && value !== undefined).sort(([a], [b]) => (a < b ? -1 : 1)));

export class RoomRequest<Body extends object, Answer extends object = object> {
  readonly #path: string;
  busy = $state(false);
  #failed = $state.raw<FailedRequest<Body> | null>(null);

  constructor(path: "send" | "manage" | "create") { this.#path = `${roomRoot}/${path}`; }

  /** The last request, if it did not go through. */
  get failed() { return this.busy ? null : this.#failed; }
  /** The same, as long as `body` still says what failed. */
  failedAs(body: Body) { return this.failed && said(this.failed.request) === said(body) ? this.failed : null; }
  /** A refusal that was read goes; a lost answer stays until it is asked again. */
  settle() { if (typeof this.#failed?.refused === "string") this.#failed = null; }

  /** The server's answer, or null when it did not go through. */
  async send(body: Body): Promise<Answer | null> {
    if (this.busy) return null;
    const request = this.failedAs(body)?.request ?? { ...body, client_request_id: crypto.randomUUID() };
    this.busy = true;
    try {
      const answer = await api.post<Answer>(this.#path, request);
      this.#failed = null;
      return answer;
    } catch (error) {
      this.#failed = { request, refused: refusedReason(error) };
      return null;
    } finally {
      this.busy = false;
    }
  }
}
