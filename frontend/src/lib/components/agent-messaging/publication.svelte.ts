/** Messages to the followers of something, while they are written and sent. They outlive the sheet and the view: closing either loses neither the text nor the identity of a retry. */
import { SvelteMap } from "svelte/reactivity";
import type { AgentPublication, AgentPublishInput } from "#lib/api/agentGroups.ts";

export class Publication {
  readonly topic: string;
  content = $state("");
  timing = $state<"after_turn" | "immediate">("after_turn");
  sending = $state(false);
  receipt = $state.raw<AgentPublication | null>(null);
  /** Why the last attempt did not go through. */
  error = $state.raw<unknown>(null);
  /** The last request the server has not confirmed. */
  #attempt = $state.raw<AgentPublishInput | null>(null);

  constructor(topic: string) { this.topic = topic; }

  get text() { return this.content.trim(); }
  get bytes() { return new TextEncoder().encode(this.text).byteLength; }
  /** The unchanged message again. It keeps its id, so the server never publishes it twice. */
  get isRetry() { return this.#attempt !== null && this.#attempt.content === this.text && this.#attempt.delivery_timing === this.timing; }

  /** Publishes the message as it stands. The answer comes back into it, whatever is open by then. */
  async send(publish: (request: AgentPublishInput) => Promise<AgentPublication>): Promise<AgentPublication | null> {
    if (this.sending) return null;
    const request = this.isRetry ? this.#attempt! : { topic: this.topic, content: this.text, delivery_timing: this.timing, client_message_id: crypto.randomUUID() };
    this.#attempt = request;
    this.sending = true;
    this.error = null;
    try {
      this.receipt = await publish(request);
      // An edit made while the request was under way belongs to the next message.
      if (this.text === request.content) this.content = "";
      this.#attempt = null;
      return this.receipt;
    } catch (error) {
      this.error = error;
      return null;
    } finally {
      this.sending = false;
    }
  }
}

export class Publications {
  readonly #byTopic = new SvelteMap<string, Publication>();
  /** Call it from an effect or a handler, not while deriving. */
  open(topic: string) { if (!this.#byTopic.has(topic)) this.#byTopic.set(topic, new Publication(topic)); }
  of(topic: string) { return this.#byTopic.get(topic); }
  get unsent() { return [...this.#byTopic.values()].some((item) => item.text !== ""); }
}
