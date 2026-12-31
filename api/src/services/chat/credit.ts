/**
 * The monthly API credit as the first source of chat answers (docs/chat.md, "Accounts").
 *
 * The CLI of such an answer talks to this API instead of the provider, with a
 * token that is good for that one answer; the provider key is added here and
 * never leaves the server. Only keys with credit left are used (`creditOnly`),
 * so nothing is billed, and the subscription takes over when there is none.
 */
import { randomBytes } from 'node:crypto';
import type { FastifyReply, FastifyRequest } from 'fastify';
import type { OwnerStateSnapshot } from '../../control-plane/state/store.js';
import type { Env } from '../../env.js';
import { ApiError, UnauthorizedError } from '../../http/errors.js';
import { sha256Hex } from '../../security/hash.js';
import type { Engine } from '../../util/engine.js';
import type { CreditState, GatewayUpstream } from '../gateway-upstream/index.js';
import { UpstreamNotSentError, type UpstreamNotSentReason } from '../gateway-upstream/not-sent.js';
import type { ServerAccountLease } from '../server-account-lease.js';
import { isTruthyFlagValue } from '../settings.js';
import type { TurnError } from './contracts.js';
import type { ChatRunner } from './runner.js';

export const CHAT_CREDIT_FLAG = 'chat_credit_first';
/** Below this path stand the two requests the CLI may send (`routes/admin/chat/index.ts`). */
export const PROVIDER_PATH = '/internal/chat/provider/anthropic';
/** Longer than the runner keeps a process waiting (`runner/chat_warm.py`), which was started with the token. */
const HOLD_MS = 90_000;

interface Access {
  token: string;
  /** The token opens the door only while its answer is written. */
  open: boolean;
  /** The provider answered at least one request of this answer. */
  answered: boolean;
  refused: UpstreamNotSentReason | null;
  expiry?: ReturnType<typeof setTimeout>;
}

/** Who answers one attempt: the API credit, or a leased subscription account. */
export interface AnswerSource {
  accountId: number | null;
  auth: Record<string, unknown>;
  /** Set for the API credit: what the CLI calls instead of the provider. */
  providerUrl: string | null;
  /** Why the credit did not answer a request; null while it did. */
  refused(): UpstreamNotSentReason | null;
  release(): Promise<void>;
}
export const accountSource = (lease: ServerAccountLease): AnswerSource => ({
  accountId: lease.accountId, auth: lease.auth, providerUrl: null, refused: () => null, release: () => lease.release(),
});

/** Accounts tried before the first word. */
const MAX_ACCOUNTS = 4;
/** What another account may still answer. */
const NEXT_ACCOUNT = new Set(['usage_limit', 'auth_rejected']);
/** What the subscription would fail at the same way. */
const SAME_AGAIN = new Set(['timeout', 'output_limit', 'busy']);

/** The sources of one answer that could not give it. */
export class Tried {
  credit = false;
  readonly accounts: number[] = [];

  /** Notes the failure. True when another source may still answer. */
  next(source: AnswerSource, error: TurnError): boolean {
    if (source.providerUrl) {
      if (SAME_AGAIN.has(error.code)) return false;
      return (this.credit = true);
    }
    if (!NEXT_ACCOUNT.has(error.code) || source.accountId === null || this.accounts.length + 1 >= MAX_ACCOUNTS) return false;
    this.accounts.push(source.accountId);
    return true;
  }
}

export class ChatCredit {
  private readonly accesses = new Map<string, Access>();
  /** The token of a spoken conversation outlives its answer, so the process that waits for the next one fits. */
  private readonly held = new Map<string, Access>();

  constructor(
    private readonly env: Pick<Env, 'CHAT_TOOLS_URL'>,
    private readonly upstream: GatewayUpstream,
    private readonly runner: Pick<ChatRunner, 'capabilities'>,
    private readonly state: () => OwnerStateSnapshot,
    private readonly chatEnabled: (snapshot: OwnerStateSnapshot) => boolean,
  ) {}

  /** Off by default: the credit may be meant for something else. */
  enabled(): boolean {
    return isTruthyFlagValue(this.state().setting(CHAT_CREDIT_FLAG), false);
  }
  credit(): Promise<CreditState> {
    return this.upstream.creditState('anthropic');
  }
  /** Claude only: Grok and Kimi have no tracked credit, and Codex is not verified with an API key (docs/engine-parity.md). */
  async ready(engine: Engine): Promise<boolean> {
    if (engine !== 'claude' || !this.enabled() || !(await this.runner.capabilities())?.claude?.provider_url) return false;
    return (await this.credit()).state === 'ready';
  }

  /** `hold` names the conversation whose next answer may use the same token. */
  open(hold?: string): AnswerSource {
    const kept = hold === undefined ? undefined : this.held.get(hold);
    clearTimeout(kept?.expiry);
    const access: Access = kept ?? { token: randomBytes(32).toString('base64url'), open: true, answered: false, refused: null };
    const key = sha256Hex(access.token);
    Object.assign(access, { open: true, answered: false, refused: null });
    this.accesses.set(key, access);
    if (hold !== undefined) this.held.set(hold, access);
    return {
      accountId: null,
      auth: { api_key: access.token },
      providerUrl: new URL(PROVIDER_PATH, this.env.CHAT_TOOLS_URL).href,
      refused: () => access.refused,
      release: async () => {
        access.open = false;
        this.accesses.delete(key);
        if (hold === undefined) return;
        clearTimeout(access.expiry);
        access.expiry = setTimeout(() => this.held.delete(hold), HOLD_MS);
        access.expiry.unref();
      },
    };
  }

  /** One request of a CLI, forwarded with the provider key whose credit lapses first. */
  async forward(req: FastifyRequest, reply: FastifyReply, signal: AbortSignal): Promise<void> {
    const token = req.headers['x-api-key'], access = typeof token === 'string' ? this.accesses.get(sha256Hex(token)) : undefined;
    if (!access?.open) throw new UnauthorizedError('Unknown chat token');
    try {
      await this.upstream.forward(req, reply, 'anthropic', signal, {
        creditOnly: true,
        // Before its first answer the subscription can still take over; later the CLI waits out a rate limit itself.
        exhaustible: !access.answered,
        door: {
          basePath: `${PROVIDER_PATH}/v1`,
          holds: (snapshot) => {
            if (!this.chatEnabled(snapshot)) throw new ApiError('The chat is switched off', { status: 503, code: 'chat_disabled', type: 'api_error' });
          },
        },
      });
      if (reply.raw.statusCode < 400) access.answered = true;
    } catch (error) {
      if (!(error instanceof UpstreamNotSentError)) throw error;
      access.refused = error.reason;
      // Always 402: a CLI repeats a 503 by itself, and the subscription is waiting.
      reply.header('x-should-retry', 'false');
      throw new ApiError(error.message, { status: 402, code: error.code, type: 'billing_error' });
    }
  }

  async close(): Promise<void> {
    for (const access of this.held.values()) clearTimeout(access.expiry);
    this.held.clear();
    this.accesses.clear();
    await this.upstream.close();
  }
}
