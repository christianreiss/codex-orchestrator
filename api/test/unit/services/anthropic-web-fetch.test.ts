import { describe, expect, it, vi } from 'vitest';
import { ApiError } from '../../../src/http/errors.js';
import { normalizeChatMessages } from '../../../src/services/anthropic-compat.js';
import { emulatedTools, rewriteToolHistory } from '../../../src/services/gateway-tools/anthropic.js';
import { isWebFetchTool, pagesOf, WEB_FETCH_TOOL_TYPES, WebFetcher, webFetchPolicy, type LoadPage } from '../../../src/services/gateway-tools/web-fetch.js';

const tool = (extra: Record<string, unknown> = {}) => ({ type: 'web_fetch_20260318', name: 'web_fetch', ...extra });
const page = (url: string, text = 'Hello') => ({ url, title: 'A page', text, truncated: false });
const user = (content: unknown) => ({ role: 'user', content });
const never = new AbortController().signal;
const code = (run: () => unknown): string => {
  try { run(); } catch (err) { return err instanceof ApiError ? `${err.code} ${err.param}` : String(err); }
  return 'accepted';
};

function fetcher(messages: unknown[], extra: Record<string, unknown> = {}, load: LoadPage = async (url) => page(url)) {
  return new WebFetcher(webFetchPolicy(tool(extra), 'tools.0'), messages, load);
}
const errorOf = async (fetch: WebFetcher, url: unknown) => {
  const result = await fetch.open({ url }, never);
  return result.type === 'web_fetch_tool_result_error' ? result.error_code : 'opened';
};

describe('the web_fetch tool definition', () => {
  it('takes every version and option of the API', () => {
    for (const type of WEB_FETCH_TOOL_TYPES) expect(isWebFetchTool({ type })).toBe(true);
    const { webFetch, protocol, webSearch } = emulatedTools({
      tools: [tool({ max_uses: 3, max_content_tokens: 10_000, citations: { enabled: true }, use_cache: false, allowed_callers: ['direct'], cache_control: { type: 'ephemeral' }, response_inclusion: 'full' })],
    }, 'grok');
    expect(webFetch).toMatchObject({ maxUses: 3, maxChars: 40_000 });
    expect(protocol?.tools.map((entry) => entry.name)).toEqual(['web_fetch']);
    expect(webSearch).toBeNull();
  });

  it('refuses what the API refuses', () => {
    expect(code(() => webFetchPolicy(tool({ name: 'fetch' }), 'tools.0'))).toBe('invalid_tool tools.0.name');
    expect(code(() => webFetchPolicy(tool({ max_uses: 0 }), 'tools.0'))).toBe('invalid_tool tools.0.max_uses');
    expect(code(() => webFetchPolicy(tool({ depth: 2 }), 'tools.0'))).toBe('invalid_tool tools.0.depth');
    expect(code(() => webFetchPolicy(tool({ allowed_domains: ['a.test'], blocked_domains: ['b.test'] }), 'tools.0'))).toBe('invalid_tool tools.0');
    expect(code(() => emulatedTools({ tools: [tool(), { name: 'web_fetch', input_schema: { type: 'object' } }] }, 'claude'))).toBe('invalid_request tools.1.name');
  });
});

describe('which pages may be opened', () => {
  it('opens only addresses the conversation holds, not those the model or the system prompt named', async () => {
    const fetch = fetcher([
      user('Read https://a.test/one and docs.b.test, please.'),
      { role: 'assistant', content: [{ type: 'text', text: 'What about https://evil.test/?q=secret' }, { type: 'tool_use', id: 't1', name: 'lookup', input: {} }] },
      user([{ type: 'tool_result', tool_use_id: 't1', content: [{ type: 'text', text: 'See https://c.test/two.' }] }]),
      { role: 'assistant', content: [{ type: 'web_search_tool_result', tool_use_id: 's1', content: [{ type: 'web_search_result', url: 'https://d.test/three', title: 'D' }] }] },
      user('go on'),
    ]);
    for (const url of ['https://a.test/one', 'https://docs.b.test/', 'https://c.test/two', 'https://d.test/three']) expect(await errorOf(fetch, url), url).toBe('opened');
    expect(await errorOf(fetch, 'https://evil.test/?q=secret')).toBe('url_not_in_prior_context');
    expect(await errorOf(fetch, 'https://a.test/one?leak=1')).toBe('url_not_in_prior_context');
    expect(await errorOf(fetch, 'file:///etc/passwd')).toBe('invalid_tool_input');
    expect(await errorOf(fetch, undefined)).toBe('invalid_tool_input');
    expect(fetch.requests).toBe(4);
  });

  it('follows links of an opened page and honors url_sources', async () => {
    const load: LoadPage = async (url) => page(url, 'More at https://a.test/next');
    const open = fetcher([user('https://a.test/')], {}, load);
    expect(await errorOf(open, 'https://a.test/next')).toBe('url_not_in_prior_context');
    expect(await errorOf(open, 'https://a.test/')).toBe('opened');
    expect(await errorOf(open, 'https://a.test/next')).toBe('opened');
    const history = [
      user('https://a.test/'),
      { role: 'assistant', content: [{ type: 'tool_use', id: 't1', name: 'run_code', input: {} }] },
      user([{ type: 'tool_result', tool_use_id: 't1', content: 'https://b.test/' }]),
    ];
    const except = { client_tool_results: { type: 'except', tools: [{ type: 'tool_reference', name: 'run_code' }] } };
    expect(await errorOf(fetcher(history, { url_sources: except }), 'https://b.test/')).toBe('url_not_in_prior_context');
    expect(await errorOf(fetcher(history, { url_sources: { user_input: { type: 'none' } } }), 'https://a.test/')).toBe('url_not_in_prior_context');
  });

  it('keeps to the domains, also after a redirect', async () => {
    const asked = [user('https://docs.a.test/guide/x https://a.test/other https://b.test/')];
    const allowed = fetcher(asked, { allowed_domains: ['a.test/guide'] });
    expect(await errorOf(allowed, 'https://docs.a.test/guide/x')).toBe('opened');
    expect(await errorOf(allowed, 'https://a.test/other')).toBe('url_not_allowed');
    expect(await errorOf(fetcher(asked, { blocked_domains: ['b.test'] }), 'https://b.test/')).toBe('url_not_allowed');
    expect(await errorOf(fetcher(asked, { blocked_domains: ['evil.test'] }, async () => page('https://evil.test/')), 'https://b.test/')).toBe('url_not_allowed');
  });

  it('counts max_uses over the whole turn and cuts a long page', async () => {
    const turn = [
      user('https://a.test/'),
      { role: 'assistant', content: [{ type: 'server_tool_use', id: 's', name: 'web_fetch', input: { url: 'https://a.test/' } }, { type: 'tool_use', id: 't', name: 'x', input: {} }] },
      user([{ type: 'tool_result', tool_use_id: 't', content: 'ok' }]),
    ];
    const same = fetcher(turn, { max_uses: 2 });
    expect([await errorOf(same, 'https://a.test/'), await errorOf(same, 'https://a.test/')]).toEqual(['opened', 'max_uses_exceeded']);
    expect(await errorOf(fetcher([...turn, user('again')], { max_uses: 1 }), 'https://a.test/')).toBe('opened');
    const cut = await fetcher([user('https://a.test/')], { max_content_tokens: 2 }, async (url) => page(url, 'x'.repeat(100))).open({ url: 'https://a.test/' }, never);
    expect(cut).toMatchObject({ content: { source: { data: 'x'.repeat(8) } } });
  });

  it('turns every failure of the runner into an error code', async () => {
    const via = (fetchPage: () => Promise<never> | Promise<{ error: string; refused: boolean }>) => fetcher([user('https://a.test/')], {}, pagesOf({ fetchPage: vi.fn(fetchPage) as never }));
    expect(await errorOf(via(async () => ({ error: '', refused: true })), 'https://a.test/')).toBe('url_not_allowed');
    expect(await errorOf(via(async () => ({ error: '', refused: false })), 'https://a.test/')).toBe('url_not_accessible');
    expect(await errorOf(via(async () => { throw new Error('down'); }), 'https://a.test/')).toBe('unavailable');
  });
});

describe('a request that fell back from the provider', () => {
  const custom = { name: 'lamp', input_schema: { type: 'object' }, defer_loading: true };
  it('leaves out what only helps along, and names it', () => {
    const result = emulatedTools({
      tools: [custom, { type: 'code_execution_20260521', name: 'code_execution' }, { type: 'web_search_20260318', name: 'web_search', user_location: { type: 'approximate', city: 'Berlin' }, max_uses: 90 }, tool()],
    }, 'claude', { lenient: true });
    expect(result.protocol?.tools.map((entry) => entry.name)).toEqual(['lamp', 'web_fetch']);
    expect(result.webSearch).toEqual({ max_uses: 50 });
    expect(result.ignored).toEqual(['tools.defer_loading', 'code_execution_20260521', 'web_search.user_location', 'web_search.max_uses']);
  });

  it('gives up the search, not the call the client forces', () => {
    const search = { type: 'web_search_20260318', name: 'web_search' };
    const any = emulatedTools({ tools: [custom, search], tool_choice: { type: 'any' } }, 'claude', { lenient: true });
    expect(any).toMatchObject({ webSearch: null, protocol: { choice: { mode: 'any' } }, ignored: ['tools.defer_loading', 'web_search'] });
    const named = emulatedTools({ tools: [custom, search], tool_choice: { type: 'tool', name: 'web_search' } }, 'claude', { lenient: true });
    expect(named).toMatchObject({ webSearch: {}, protocol: { choice: { mode: 'auto' } } });
  });

  it('still refuses tools the client runs itself, a forced server tool, and search elsewhere', () => {
    const lenient = (payload: Record<string, unknown>, engine: 'claude' | 'codex' = 'claude') => code(() => emulatedTools(payload, engine, { lenient: true }));
    expect(lenient({ tools: [{ type: 'bash_20250124', name: 'bash' }] })).toBe('tools_not_supported tools.0.type');
    expect(lenient({ tools: [{ type: 'code_execution_20260521', name: 'code_execution' }], tool_choice: { type: 'tool', name: 'code_execution' } })).toBe('tools_not_supported tools.0.type');
    expect(lenient({ tools: [{ type: 'web_search_20260318', name: 'web_search' }] }, 'codex')).toBe('tools_not_supported tools.0');
    expect(code(() => emulatedTools({ tools: [{ type: 'code_execution_20260521', name: 'code_execution' }] }, 'claude'))).toBe('tools_not_supported tools.0.type');
  });
});

describe('pages in the history', () => {
  const assistant = {
    role: 'assistant',
    content: [
      { type: 'text', text: 'I look.' },
      { type: 'server_tool_use', id: 'srvtoolu_1', name: 'web_fetch', input: { url: 'https://a.test/' } },
      { type: 'web_fetch_tool_result', tool_use_id: 'srvtoolu_1', content: { type: 'web_fetch_result', url: 'https://a.test/', content: { type: 'document', source: { type: 'text', media_type: 'text/plain', data: 'Page text' }, title: 'A' } } },
      { type: 'server_tool_use', id: 'srvtoolu_2', name: 'code_execution', input: { code: '1' } },
      { type: 'code_execution_tool_result', tool_use_id: 'srvtoolu_2', content: { type: 'code_execution_result', stdout: '1' } },
      { type: 'text', text: 'Done.' },
    ],
  };
  it('reads a page as a turn of its own while tools are offered', () => {
    const { protocol } = emulatedTools({ tools: [tool()], messages: [user('hi')] }, 'claude');
    const messages = normalizeChatMessages(rewriteToolHistory([user('hi'), assistant], protocol!))!;
    expect(messages.map((message) => message.role)).toEqual(['user', 'assistant', 'user', 'assistant']);
    expect(JSON.stringify(messages[1])).toContain('web_fetch');
    expect(JSON.stringify(messages[2])).toContain('Page text');
    expect(messages[3]!.content).toBe('Done.');
  });
  it('reads as text without tools', () => {
    const [, message] = normalizeChatMessages([user('hi'), assistant])!;
    expect(JSON.stringify(message)).toContain('Page text');
    expect(JSON.stringify(message)).toContain('Done.');
  });
});
