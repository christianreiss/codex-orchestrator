import { describe, expect, it } from 'vitest';
import { ApiError } from '../../../src/http/errors.js';
import {
  emulatedWebSearch,
  runnerWebSearch,
  webSearchContent,
  webSearchHistoryText,
  WEB_SEARCH_TOOL_TYPES,
  type ServerToolUseBlock,
  type WebSearchToolResultBlock,
} from '../../../src/services/anthropic-web-search.js';
import { createRunnerClaudeAdapter } from '../../../src/services/adapters/runner-claude.js';
import { anthropicWireUsage, normalizeChatMessages } from '../../../src/services/anthropic-compat.js';
import { messageStreamEvents } from '../../../src/http/stream/anthropic-sse.js';
import type { Engine } from '../../../src/util/engine.js';
import { runnerWebSearchFixture } from '../../helpers/web-search-fixtures.js';

const runnerFixture = runnerWebSearchFixture;

const tool = (extra: Record<string, unknown> = {}) => ({ type: 'web_search_20260209', name: 'web_search', ...extra });

function refusal(payload: Record<string, unknown>, engine: Engine = 'claude'): ApiError {
  try {
    emulatedWebSearch(payload, engine);
  } catch (err) {
    if (err instanceof ApiError) return err;
    throw err;
  }
  throw new Error('expected a refusal');
}

describe('emulatedWebSearch', () => {
  it('maps every web search version and its bounds onto the runner policy', () => {
    for (const type of WEB_SEARCH_TOOL_TYPES) {
      expect(emulatedWebSearch({ tools: [{ type, name: 'web_search' }] }, 'claude')).toEqual({});
    }
    expect(emulatedWebSearch({ tools: [tool({ max_uses: 3, allowed_domains: [' example.com ', 'docs.example.org/api'] })] }, 'claude'))
      .toEqual({ max_uses: 3, allowed_domains: ['example.com', 'docs.example.org/api'] });
    expect(emulatedWebSearch({
      tools: [{ ...tool({ blocked_domains: ['spam.test'], allowed_callers: ['direct'], cache_control: { type: 'ephemeral' } }), type: 'web_search_20260318', response_inclusion: 'excluded' }],
      tool_choice: { type: 'auto' },
    }, 'claude')).toEqual({ blocked_domains: ['spam.test'] });
  });

  it('asks for no search without tools or with tool_choice none', () => {
    expect(emulatedWebSearch({}, 'claude')).toBeNull();
    expect(emulatedWebSearch({ tools: [] }, 'claude')).toBeNull();
    expect(emulatedWebSearch({ tools: [tool()], tool_choice: { type: 'none' } }, 'claude')).toBeNull();
    const image = { type: 'image', source: { type: 'url', url: 'https://a.test/x.png' } };
    expect(emulatedWebSearch({ tools: [tool()], tool_choice: { type: 'none' }, messages: [{ role: 'user', content: [image] }] }, 'claude')).toBeNull();
  });

  it('refuses every other tool, also next to web_search', () => {
    const client = { name: 'get_weather', input_schema: { type: 'object' } };
    expect(refusal({ tools: [client] })).toMatchObject({ status: 400, code: 'tools_not_supported', param: 'tools.0' });
    expect(refusal({ tools: [tool(), client] })).toMatchObject({ code: 'tools_not_supported', param: 'tools.1' });
    expect(refusal({ tools: [{ type: 'web_fetch_20260209', name: 'web_fetch' }] })).toMatchObject({ code: 'tools_not_supported' });
    expect(refusal({ tools: [{ type: 'code_execution_20260521', name: 'code_execution' }] })).toMatchObject({ code: 'tools_not_supported' });
  });

  it('refuses web_search on every backend but Claude', () => {
    for (const engine of ['codex', 'grok', 'kimi'] as const) {
      expect(refusal({ tools: [tool()] }, engine)).toMatchObject({ status: 400, code: 'tools_not_supported', param: 'tools.0' });
    }
  });

  it('refuses the options this backend cannot honor instead of dropping them', () => {
    const cases: Array<[Record<string, unknown>, string, string]> = [
      [{ tools: [tool({ user_location: { type: 'approximate', city: 'Berlin' } })] }, 'unsupported_tool_option', 'tools.0.user_location'],
      [{ tools: [tool({ allowed_callers: ['code_execution_20260120'] })] }, 'unsupported_tool_option', 'tools.0.allowed_callers'],
      [{ tools: [tool({ defer_loading: true })] }, 'unsupported_tool_option', 'tools.0.defer_loading'],
      [{ tools: [tool({ response_inclusion: 'excluded' })] }, 'unsupported_tool_option', 'tools.0.response_inclusion'],
      [{ tools: [tool({ max_uses: 51 })] }, 'unsupported_tool_option', 'tools.0.max_uses'],
      [{ tools: [tool()], tool_choice: { type: 'any' } }, 'unsupported_tool_option', 'tool_choice.type'],
      [{ tools: [tool()], tool_choice: { type: 'tool', name: 'web_search' } }, 'unsupported_tool_option', 'tool_choice.type'],
      [{ tools: [tool()], tool_choice: { type: 'auto', disable_parallel_tool_use: true } }, 'unsupported_tool_option', 'tool_choice.disable_parallel_tool_use'],
      [{ tools: [tool({ max_uses: 0 })] }, 'invalid_tool', 'tools.0.max_uses'],
      [{ tools: [tool({ allowed_domains: ['a.test'], blocked_domains: ['b.test'] })] }, 'invalid_tool', 'tools.0'],
      [{ tools: [tool({ allowed_domains: ['https://a.test'] })] }, 'invalid_tool', 'tools.0.allowed_domains.0'],
      [{ tools: [tool({ blocked_domains: [] })] }, 'invalid_tool', 'tools.0.blocked_domains'],
      [{ tools: [tool({ name: 'search' })] }, 'invalid_tool', 'tools.0.name'],
      [{ tools: [tool(), tool()] }, 'invalid_tool', 'tools.1'],
      [{ tools: [tool()], messages: [{ role: 'user', content: [{ type: 'text', text: 'x' }, { type: 'image', source: { type: 'url', url: 'https://a.test/x.png' } }] }] }, 'unsupported_tool_option', 'messages.0.content.1'],
    ];
    for (const [payload, code, param] of cases) {
      expect(refusal(payload), JSON.stringify(payload)).toMatchObject({ status: 400, type: 'invalid_request_error', code, param });
    }
  });
});

describe('webSearchContent', () => {
  it('turns the recorded max_uses run into server tool blocks', () => {
    const fixture = runnerFixture('max-uses');
    const transcript = runnerWebSearch(fixture.web_search)!;
    const content = webSearchContent(transcript, fixture.output as string);
    expect(content.map((block) => block.type)).toEqual(['server_tool_use', 'web_search_tool_result', 'server_tool_use', 'web_search_tool_result', 'text']);
    const [use, result, deniedUse, denied, text] = content as [ServerToolUseBlock, WebSearchToolResultBlock, ServerToolUseBlock, WebSearchToolResultBlock, unknown];
    expect(use).toEqual({ type: 'server_tool_use', id: expect.stringMatching(/^srvtoolu_01/), name: 'web_search', input: { query: 'latest stable Python release version' } });
    expect(result.tool_use_id).toBe(use.id);
    expect((result.content as unknown[])[0]).toEqual({ type: 'web_search_result', url: expect.stringMatching(/^https:\/\//), title: expect.any(String), encrypted_content: '', page_age: null });
    expect(deniedUse.id).toMatch(/^srvtoolu_[0-9a-f]{24}$/);
    expect(denied).toEqual({ type: 'web_search_tool_result', tool_use_id: deniedUse.id, content: { type: 'web_search_tool_result_error', error_code: 'max_uses_exceeded' } });
    expect(text).toEqual({ type: 'text', text: fixture.output });
    expect(transcript.requests).toBe(1);
  });

  it('keeps the model text between searches and answers with the output when no text block came', () => {
    const fixture = runnerFixture('blocked-domains');
    const content = webSearchContent(runnerWebSearch(fixture.web_search)!, fixture.output as string);
    expect(content.map((block) => block.type)).toEqual(['server_tool_use', 'web_search_tool_result', 'text', 'server_tool_use', 'web_search_tool_result', 'text']);
    expect(webSearchContent({ requests: 0, content: [] }, 'only output')).toEqual([{ type: 'text', text: 'only output' }]);
  });

  it('rejects a runner answer without the protocol marker', () => {
    expect(runnerWebSearch(undefined)).toBeNull();
    expect(runnerWebSearch({ content: [] })).toBeNull();
    expect(runnerWebSearch({ protocol: 2, content: [] })).toBeNull();
  });
});

describe('web search history', () => {
  it('continues an assistant turn with server tool blocks as prompt text', () => {
    const messages = normalizeChatMessages([
      { role: 'user', content: 'Who won?' },
      {
        role: 'assistant',
        content: [
          { type: 'server_tool_use', id: 'srvtoolu_1', name: 'web_search', input: { query: 'winner 2026' } },
          { type: 'web_search_tool_result', tool_use_id: 'srvtoolu_1', content: [{ type: 'web_search_result', url: 'https://a.test/x', title: 'A', encrypted_content: 'Eq...', page_age: null }] },
          { type: 'text', text: 'Team A won.', citations: [{ type: 'web_search_result_location', url: 'https://a.test/x', title: 'A', encrypted_index: 'x', cited_text: 'Team A' }] },
        ],
      },
      { role: 'user', content: 'Since when?' },
    ]);
    expect(messages![1]).toEqual({
      role: 'assistant',
      content: [
        { type: 'text', text: '[web_search query: "winner 2026"]' },
        { type: 'text', text: '[web_search results:\n- A <https://a.test/x>]' },
        { type: 'text', text: 'Team A won.' },
      ],
    });
    expect(webSearchHistoryText({ type: 'web_search_tool_result', content: { type: 'web_search_tool_result_error', error_code: 'too_many_requests' } }))
      .toBe('[web_search error: too_many_requests]');
  });

  it('still refuses server tool blocks in user turns and other server tools', () => {
    expect(() => normalizeChatMessages([{ role: 'user', content: [{ type: 'server_tool_use', name: 'web_search', input: {} }] }])).toThrow(/not supported/);
    expect(() => normalizeChatMessages([{ role: 'assistant', content: [{ type: 'server_tool_use', name: 'web_fetch', input: {} }] }])).toThrow(/not supported/);
  });
});

describe('web search usage and SSE', () => {
  const message = {
    id: 'msg_1',
    type: 'message' as const,
    role: 'assistant' as const,
    model: 'claude-opus-5-5',
    stop_reason: 'end_turn',
    stop_sequence: null,
    content: [
      { type: 'text' as const, text: 'Searching.' },
      { type: 'server_tool_use' as const, id: 'srvtoolu_01a', name: 'web_search' as const, input: { query: 'q' } },
      { type: 'web_search_tool_result' as const, tool_use_id: 'srvtoolu_01a', content: [{ type: 'web_search_result' as const, url: 'https://a.test/', title: 'A', encrypted_content: '', page_age: null }] },
      { type: 'text' as const, text: 'Done.' },
    ],
    usage: { input_tokens: 3, output_tokens: 4, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, server_tool_use: { web_search_requests: 1 } },
  };

  it('reports server_tool_use in the wire usage only when a search turn ran', () => {
    expect(anthropicWireUsage(message.usage)).toMatchObject({ server_tool_use: { web_search_requests: 1 } });
    expect(anthropicWireUsage({ ...message.usage, server_tool_use: undefined })).not.toHaveProperty('server_tool_use');
  });

  it('streams every block in order', () => {
    const events = messageStreamEvents(message);
    expect(events.map((e) => e.event)).toEqual([
      'message_start',
      'content_block_start', 'content_block_delta', 'content_block_stop',
      'content_block_start', 'content_block_delta', 'content_block_stop',
      'content_block_start', 'content_block_stop',
      'content_block_start', 'content_block_delta', 'content_block_stop',
      'message_delta', 'message_stop',
    ]);
    expect(events[4]!.data).toEqual({ type: 'content_block_start', index: 1, content_block: { type: 'server_tool_use', id: 'srvtoolu_01a', name: 'web_search', input: {} } });
    expect(events[5]!.data).toEqual({ type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: '{"query":"q"}' } });
    expect(events[7]!.data).toEqual({ type: 'content_block_start', index: 2, content_block: message.content[2] });
    expect(events[11]!.data).toEqual({ type: 'content_block_stop', index: 3 });
    expect(events[12]!.data).toEqual({
      type: 'message_delta',
      delta: { stop_reason: 'end_turn', stop_sequence: null },
      usage: { output_tokens: 4, server_tool_use: { web_search_requests: 1 } },
    });
  });
});

describe('runner adapter web search', () => {
  const env = { AUTH_RUNNER_URL: 'http://runner/verify', AUTH_RUNNER_SHARED_SECRET: 's', AUTH_RUNNER_EXEC_TIMEOUT: 60 } as never;

  function adapter(answer: Record<string, unknown>, engine: Engine = 'claude') {
    const bodies: Array<Record<string, unknown>> = [];
    const fetcher = (async (_url: unknown, init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      return new Response(JSON.stringify(answer));
    }) as typeof fetch;
    return { bodies, adapter: createRunnerClaudeAdapter({ env, engine, fetcher, getAuthSnapshot: async () => ({ claudeAiOauth: { accessToken: 't' } }) })! };
  }

  it('sends the policy and answers with the search blocks and usage', async () => {
    const { bodies, adapter: a } = adapter(runnerFixture('max-uses'));
    const result = await a.messages([{ role: 'user', content: 'hi' }], 'claude-opus-5-5', { max_tokens: 64 }, undefined, { webSearch: { max_uses: 1 } });
    expect(bodies[0]).toMatchObject({ engine: 'claude', web_search: { max_uses: 1 } });
    expect(result.content.map((b) => b.type)).toContain('web_search_tool_result');
    expect(result.usage.server_tool_use).toEqual({ web_search_requests: 1 });
    expect(result.stop_reason).toBe('end_turn');
  });

  it('refuses a runner that answered without the web search protocol', async () => {
    const { adapter: a } = adapter({ status: 'ok', output: 'plain' });
    await expect(a.messages([{ role: 'user', content: 'hi' }], 'claude-opus-5-5', {}, undefined, { webSearch: {} }))
      .rejects.toMatchObject({ status: 502, code: 'runner_bad_response' });
  });

  it('leaves a turn without web search exactly as before', async () => {
    const { bodies, adapter: a } = adapter({ status: 'ok', output: 'plain', input_tokens: 1, output_tokens: 1, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 });
    const result = await a.messages([{ role: 'user', content: 'hi' }], 'claude-opus-5-5', {});
    expect(bodies[0]).not.toHaveProperty('web_search');
    expect(result.content).toEqual([{ type: 'text', text: 'plain' }]);
    expect(result.usage).not.toHaveProperty('server_tool_use');
  });

  it('refuses web search on a non-Claude backend before dispatch', async () => {
    const { bodies, adapter: a } = adapter({ status: 'ok', output: 'x' }, 'codex');
    await expect(a.messages([{ role: 'user', content: 'hi' }], 'gpt-6.1-sol', {}, undefined, { webSearch: {} }))
      .rejects.toMatchObject({ status: 400, code: 'tools_not_supported' });
    expect(bodies).toHaveLength(0);
  });
});
