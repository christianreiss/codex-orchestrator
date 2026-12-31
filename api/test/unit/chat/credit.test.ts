import { afterEach, describe, expect, it, vi } from 'vitest';
import { ChatCredit, PROVIDER_PATH, Tried, type AnswerSource } from '../../../src/services/chat/credit.js';

const env = { CHAT_TOOLS_URL: 'http://api:8080/internal/chat/mcp' };
const build = (over: { flag?: string; state?: string; url?: boolean; enabled?: boolean } = {}) => {
  const forward = vi.fn(async (_req: unknown, reply: { raw: { statusCode: number } }) => void (reply.raw.statusCode = 200));
  const upstream = { forward, creditState: async () => ({ state: over.state ?? 'ready', renewsAt: null }), close: async () => {} };
  const runner = { capabilities: async () => ({ claude: { provider_url: over.url ?? true } }) };
  const credit = new ChatCredit(env as never, upstream as never, runner as never, () => ({ setting: () => over.flag ?? '1' }) as never, () => true);
  const ask = (source: AnswerSource, path = '/v1/messages') =>
    credit.forward({ method: 'POST', headers: { 'x-api-key': source.auth.api_key }, raw: { url: `${PROVIDER_PATH}${path}` } } as never, { raw: { statusCode: 200 } } as never, new AbortController().signal);
  return { credit, forward, ask };
};

describe('the API credit of the chat', () => {
  afterEach(() => vi.useRealTimers());

  it('is ready only for Claude, switched on, with credit and a runner that knows it', async () => {
    expect(await build().credit.ready('claude')).toBe(true);
    expect(await build().credit.ready('codex')).toBe(false);
    for (const over of [{ flag: '0' }, { state: 'used_up' }, { state: 'paused' }, { url: false }]) expect(await build(over).credit.ready('claude'), JSON.stringify(over)).toBe(false);
  });

  it('keeps the token of a spoken conversation for the next answer, but not open in between', async () => {
    vi.useFakeTimers();
    const { credit, ask } = build();
    const first = credit.open('talk');
    await ask(first);
    await first.release();
    await expect(ask(first)).rejects.toMatchObject({ status: 401 });
    const second = credit.open('talk');
    expect(second.auth).toEqual(first.auth);
    await ask(second);
    await second.release();
    vi.advanceTimersByTime(90_001);
    expect(credit.open('talk').auth).not.toEqual(first.auth);
    expect(credit.open().auth).not.toEqual(credit.open().auth);
    await credit.close();
  });

  it('lets a refusal hand over only until the provider answered once', async () => {
    const { credit, forward, ask } = build();
    const source = credit.open();
    await ask(source);
    await ask(source, '/v1/messages/count_tokens');
    expect(forward.mock.calls.map((call) => (call as unknown[])[4])).toMatchObject([{ creditOnly: true, exhaustible: true }, { creditOnly: true, exhaustible: false }]);
  });

  it('goes on with the subscription, and then from account to account', () => {
    const tried = new Tried(), error = (code: string) => ({ code, message: '' });
    const source = (accountId: number | null) => ({ accountId, providerUrl: accountId === null ? 'http://api' : null }) as AnswerSource;
    expect(tried.next(source(null), error('timeout'))).toBe(false);
    expect(tried.credit).toBe(false);
    expect(tried.next(source(null), error('provider_error'))).toBe(true);
    expect(tried.next(source(1), error('provider_error'))).toBe(false);
    expect([1, 2, 3, 4].map((id) => tried.next(source(id), error('usage_limit')))).toEqual([true, true, true, false]);
    expect(tried).toEqual({ credit: true, accounts: [1, 2, 3] });
  });
});
