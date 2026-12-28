/** Turns beside the conversation: a name, a search, a summary. Each has a throwaway native session. */
import { randomUUID } from 'node:crypto';
import type { Env } from '../../env.js';
import type { ChatSelection, TurnError, Usage } from './contracts.js';
import type { ChatEngines } from './engines.js';
import type { ChatRunner } from './runner.js';
import { linkKey, type ChatTools, type ToolSession } from './tools.js';

const MAX_ACCOUNTS = 4;
const NEXT_ACCOUNT = new Set(['usage_limit', 'auth_rejected']);

export class SideTurnError extends Error {
  constructor(readonly turn: TurnError) {
    super(turn.message || turn.code);
  }
}
export interface SideTurn {
  selection: ChatSelection;
  system: string;
  prompt: string;
  webSearch?: boolean;
  /** Gives the turn tools; what it finds and opens is kept there. */
  session?: ToolSession;
  prefer?: number | null;
  onText?(text: string): void;
}

export class SideTurns {
  constructor(
    private readonly env: Pick<Env, 'CHAT_TOOLS_URL'>,
    private readonly engines: ChatEngines,
    private readonly runner: ChatRunner,
    private readonly tools: ChatTools,
  ) {}

  /** The whole text of the answer. Before its first word another account may take over. */
  async run(turn: SideTurn, signal: AbortSignal): Promise<{ text: string; usage: Usage | null }> {
    const refused: number[] = [];
    for (;;) {
      signal.throwIfAborted();
      const lease = await this.engines.lease(turn.selection, turn.prefer ?? null, refused), conversation = randomUUID();
      const access = turn.session && this.tools.open(turn.session);
      let text = '', usage: Usage | null = null, failed: TurnError | null = { code: 'provider_error', message: 'The answer broke off.' };
      try {
        const events = this.runner.turn(
          {
            ...turn.selection, auth_json: lease.auth, system: turn.system, conversation, resume: null, history: '', history_attachments: [], prompt: turn.prompt, attachments: [],
            web_search: turn.webSearch ?? false, mcp: access ? { url: this.env.CHAT_TOOLS_URL, token: access.token, tools: access.names } : null,
          },
          signal,
        );
        for await (const event of events) {
          if (event.type === 'text') {
            text += event.text;
            turn.onText?.(event.text);
          } else if (event.type === 'search') for (const hit of event.results) turn.session?.links.add(linkKey(hit.url) ?? '');
          else if (event.type === 'usage') usage = { input_tokens: event.input_tokens, output_tokens: event.output_tokens, cache_read_tokens: event.cache_read_tokens, cache_write_tokens: event.cache_write_tokens };
          else if (event.type === 'done') failed = null;
          else if (event.type === 'error') failed = { code: event.code, message: event.message };
        }
      } finally {
        access?.close();
        await lease.release();
        await this.runner.forget(conversation).catch(() => {});
      }
      if (!failed) return { text, usage };
      if (!text && NEXT_ACCOUNT.has(failed.code) && lease.accountId !== null && refused.length + 1 < MAX_ACCOUNTS) {
        refused.push(lease.accountId);
        continue;
      }
      throw new SideTurnError(failed);
    }
  }
}
