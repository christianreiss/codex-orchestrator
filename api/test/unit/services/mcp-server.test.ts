import { describe, it, expect, vi } from 'vitest';
import { NotFoundError } from '../../../src/http/errors.js';
import {
  MCP_SERVER_INSTRUCTIONS,
  McpServer,
  type DispatchContext,
  type JsonRpcResponse,
} from '../../../src/services/mcp-server.js';
import { McpToolsRegistry } from '../../../src/services/mcp-tools.js';
import { McpResourcesService } from '../../../src/services/mcp-resources.js';
import type { McpFsTools } from '../../../src/services/mcp-fs.js';
import type { McpMemoriesService } from '../../../src/services/mcp-memories.js';
import type { HostProjectsService } from '../../../src/services/host-projects.js';
import type { HostSkillsService } from '../../../src/services/host-skills.js';
import type { Host } from '../../../src/db/schema.js';
import { TrafficCensus } from '../../../src/observability/traffic-census.js';

const stubMemories = {
  store: async () => ({}),
  retrieve: async () => ({}),
  search: async () => ({}),
  delete: async () => ({}),
} as unknown as McpMemoriesService;
const stubProjects = {
  listProjects: async () => ({ projects: [] }),
  bootstrap: async () => ({}),
  projectDetail: async () => ({}),
  listChanges: async () => ({}),
  createProject: async () => ({}),
  upsertNote: async () => ({}),
  createTodo: async () => ({}),
  updateTodo: async () => ({}),
  setTodoDone: async () => ({}),
  createFeedback: async () => ({}),
  listFiles: async () => ({ files: [] }),
  readFile: async () => ({ project: 'x', file: { stored_name: 'f', content: '', mime_type: null } }),
  upsertFile: async () => ({ file: {} }),
  deleteFile: async () => ({ deleted: 0 }),
} as unknown as HostProjectsService;
const stubSkills = {
  listSkills: async () => ({ engine: 'codex', skills: [] }),
  retrieve: async () => ({}),
} as unknown as HostSkillsService;

const tools = new McpToolsRegistry({ memories: stubMemories, projects: stubProjects, skills: stubSkills });
const resources = new McpResourcesService({ memories: stubMemories, projects: stubProjects, skills: stubSkills });
const server = new McpServer(tools, resources);

/**
 * Registry with the operator-only fs_* tools registered; `reads` collects the
 * arguments fs_read_file was dispatched with (stays empty when the capability
 * gate rejected the call before dispatch).
 */
function operatorToolsRegistry(reads: Record<string, unknown>[]): McpToolsRegistry {
  const fs = {
    readFile: async (args: Record<string, unknown>) => {
      reads.push(args);
      return { path: args['path'], content: 'file body' };
    },
  } as unknown as McpFsTools;
  return new McpToolsRegistry({ memories: stubMemories, projects: stubProjects, skills: stubSkills, fs });
}

const ctx: DispatchContext = {
  host: { id: 1, fqdn: 'a.example' } as unknown as Host,
  serverVersion: 'test',
};

describe('McpServer.handlePayload', () => {
  it('returns initialize result', async () => {
    const r = await server.handlePayload({ jsonrpc: '2.0', id: 1, method: 'initialize' }, ctx);
    expect(r).toMatchObject({ jsonrpc: '2.0', id: 1 });
    const result = (r as { result: { protocolVersion: string; instructions: string } }).result;
    expect(result.protocolVersion).toMatch(/2025/);
    expect(result.instructions).toBe(MCP_SERVER_INSTRUCTIONS);
    expect(result.instructions.slice(0, 512)).toContain('secret_list');
    expect(result.instructions.slice(0, 512)).toContain('secret_store');
    // The handshake defers to the served document on what may be done with a
    // secret value, rather than restating it more permissively — it used to be
    // a second voice that would silently override a tightened secrets level.
    expect(result.instructions).toContain('set by the Hard Stop Lines and Standing Authorizations of your served');
    expect(result.instructions).not.toContain('only with explicit user intent');
    expect(result.instructions).not.toContain('may be persisted or relayed');
    expect(result.instructions).not.toContain('Never persist secret values');
  });

  it('returns tools/list catalog', async () => {
    const r = await server.handlePayload({ jsonrpc: '2.0', id: 'a', method: 'tools/list' }, ctx);
    const result = (r as { result: { tools: Array<{ name: string }> } }).result;
    expect(result.tools.some((t) => t.name === 'memory_store')).toBe(true);
    expect(result.tools.some((t) => t.name === 'skill_store')).toBe(true);
    expect(result.tools.some((t) => t.name === 'skill_delete')).toBe(true);
  });

  it('returns -32601 for unknown method', async () => {
    const r = await server.handlePayload({ jsonrpc: '2.0', id: 9, method: 'frobnicate' }, ctx);
    expect((r as { error: { code: number } }).error.code).toBe(-32601);
  });

  it('returns -32600 for malformed request', async () => {
    const r = await server.handlePayload({ jsonrpc: 'wrong' }, ctx);
    expect((r as { error: { code: number } }).error.code).toBe(-32600);
  });

  it('returns -32700 for parse error when given an invalid JSON string', async () => {
    const r = await server.handlePayload('{not-json', ctx);
    expect((r as { error: { code: number } }).error.code).toBe(-32700);
  });

  it('handles tools/call for unknown tool with -32601 method-not-found', async () => {
    const r = await server.handlePayload({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'nope' } }, ctx);
    expect((r as { error: { code: number } }).error.code).toBe(-32601);
  });

  it('returns null for notifications batch (no responses)', async () => {
    const r = await server.handlePayload([{ jsonrpc: '2.0', method: 'notifications/initialized' }], ctx);
    expect(r).toBeNull();
  });

  it('returns -32602 when resources/read receives empty uri', async () => {
    const r = await server.handlePayload({ jsonrpc: '2.0', id: 4, method: 'resources/read', params: {} }, ctx);
    expect((r as { error: { code: number } }).error.code).toBe(-32602);
  });

  it('returns empty prompts/list', async () => {
    const r = await server.handlePayload({ jsonrpc: '2.0', id: 5, method: 'prompts/list' }, ctx);
    expect((r as { result: { prompts: unknown[] } }).result.prompts).toEqual([]);
  });

  it('threads the caller engine through direct and tool-based skill resource access', async () => {
    const calls: Array<{ operation: string; engine: unknown }> = [];
    const scopedSkills = {
      listSkills: async (_host: Host, engine: unknown) => {
        calls.push({ operation: 'list', engine });
        return { engine, skills: [] };
      },
      retrieve: async (_slug: string, _sha: string | null, engine: unknown) => {
        calls.push({ operation: 'retrieve', engine });
        return { slug: 'engine-scope', source_type: null, manifest: '# scoped' };
      },
    } as unknown as HostSkillsService;
    const scopedResources = new McpResourcesService({
      memories: stubMemories,
      projects: stubProjects,
      skills: scopedSkills,
    });
    const scopedTools = new McpToolsRegistry({
      memories: stubMemories,
      projects: stubProjects,
      skills: scopedSkills,
      resources: scopedResources,
    });
    const scopedServer = new McpServer(scopedTools, scopedResources);
    const claude = { ...ctx, engine: 'claude' as const };

    await scopedServer.handlePayload({ jsonrpc: '2.0', id: 1, method: 'resources/list' }, claude);
    await scopedServer.handlePayload({
      jsonrpc: '2.0',
      id: 2,
      method: 'resources/read',
      params: { uri: 'skill://engine-scope' },
    }, claude);
    await scopedServer.handlePayload({
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: { name: 'resource_list', arguments: {} },
    }, claude);
    await scopedServer.handlePayload({
      jsonrpc: '2.0',
      id: 4,
      method: 'tools/call',
      params: { name: 'skill_retrieve', arguments: { slug: 'engine-scope' } },
    }, claude);
    await scopedServer.handlePayload({
      jsonrpc: '2.0',
      id: 5,
      method: 'tools/call',
      // An argument cannot cross the engine boundary; the authenticated
      // request engine is authoritative for every Skill access surface.
      params: { name: 'skill_list', arguments: { engine: 'codex' } },
    }, claude);

    expect(calls).toEqual([
      { operation: 'list', engine: 'claude' },
      { operation: 'retrieve', engine: 'claude' },
      { operation: 'list', engine: 'claude' },
      { operation: 'retrieve', engine: 'claude' },
      { operation: 'list', engine: 'claude' },
    ]);
  });
});

describe('McpServer capability gate', () => {
  const fsCall = {
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/call',
    params: { name: 'fs_read_file', arguments: { path: 'notes.txt' } },
  };

  it('answers -32601 without dispatching when a host caller invokes an operator-only tool', async () => {
    const reads: Record<string, unknown>[] = [];
    const gated = new McpServer(operatorToolsRegistry(reads), resources);

    // ctx omits `capability`, so the dispatcher falls back to 'host'.
    const r = await gated.handlePayload(fsCall, ctx);

    expect((r as { error: JsonRpcResponse['error'] }).error).toMatchObject({
      code: -32601,
      message: 'Method not found',
      data: { tool: 'fs_read_file' },
    });
    expect(reads).toEqual([]);
  });

  it('reaches the registry when the caller carries the operator capability', async () => {
    const reads: Record<string, unknown>[] = [];
    const gated = new McpServer(operatorToolsRegistry(reads), resources);

    const r = await gated.handlePayload(fsCall, { ...ctx, capability: 'operator' });

    expect((r as { error?: unknown }).error).toBeUndefined();
    expect((r as { result: { isError: boolean } }).result.isError).toBe(false);
    expect(reads).toEqual([{ path: 'notes.txt' }]);
  });

  it('hides operator-only tools from tools/list unless the caller is an operator', async () => {
    const gated = new McpServer(operatorToolsRegistry([]), resources);
    const listNames = async (c: DispatchContext): Promise<string[]> => {
      const r = await gated.handlePayload({ jsonrpc: '2.0', id: 'l', method: 'tools/list' }, c);
      return (r as { result: { tools: Array<{ name: string }> } }).result.tools.map((t) => t.name);
    };

    const hostNames = await listNames(ctx);
    const operatorNames = await listNames({ ...ctx, capability: 'operator' });

    expect(hostNames.filter((n) => n.startsWith('fs_'))).toEqual([]);
    expect(hostNames).toContain('memory_store');
    expect(operatorNames).toContain('fs_read_file');
  });
});

describe('McpServer batch handling', () => {
  it('returns one response per id-bearing request, in request order', async () => {
    const r = await server.handlePayload(
      [
        { jsonrpc: '2.0', id: 'first', method: 'initialize' },
        { jsonrpc: '2.0', id: 'second', method: 'prompts/list' },
      ],
      ctx,
    );

    const responses = r as JsonRpcResponse[];
    expect(responses).toHaveLength(2);
    expect(responses.map((res) => res.id)).toEqual(['first', 'second']);
    expect(responses[1]!.result).toEqual({ prompts: [] });
  });

  it('drops notification entries from a mixed batch', async () => {
    const r = await server.handlePayload(
      [
        { jsonrpc: '2.0', method: 'notifications/initialized' },
        { jsonrpc: '2.0', id: 7, method: 'prompts/list' },
        { jsonrpc: '2.0', id: null, method: 'tools/list' },
      ],
      ctx,
    );

    const responses = r as JsonRpcResponse[];
    expect(responses).toHaveLength(1);
    expect(responses[0]!.id).toBe(7);
  });
});

describe('McpServer traffic census (fleet guidance proposal, M0)', () => {
  it('counts served tool calls by engine, Skill reads by slug and failed calls by code', async () => {
    const census = new TrafficCensus();
    const readable = { read: async () => ({ contents: [] }) } as unknown as McpResourcesService;
    const reading = new McpServer(new McpToolsRegistry({ memories: stubMemories, projects: stubProjects, skills: stubSkills, resources: readable }), readable, census);
    const claude: DispatchContext = { ...ctx, engine: 'claude' };
    await reading.handlePayload({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'skill_retrieve', arguments: { slug: 'fleet-reflect' } } }, claude);
    await reading.handlePayload({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'resource_read', arguments: { uri: 'skill://gime/scripts/x.sh' } } }, claude);
    await reading.handlePayload({ jsonrpc: '2.0', id: 3, method: 'resources/read', params: { uri: 'skill://conference' } }, { ...ctx, engine: 'codex' });
    await reading.handlePayload({ jsonrpc: '2.0', id: 4, method: 'resources/read', params: { uri: 'memory://x' } }, claude);
    await reading.handlePayload({ jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'no_such_tool' } }, claude);
    await reading.handlePayload({ jsonrpc: '2.0', id: 6, method: 'tools/call', params: { name: 'skill_retrieve', arguments: {} } }, claude);
    const snapshot = census.snapshot();
    expect(snapshot.mcp.tools).toEqual([{ key: 'skill_retrieve | claude', count: 2 }, { key: 'resource_read | claude', count: 1 }]);
    expect(snapshot.mcp.skill_reads.map((entry) => entry.key).sort()).toEqual(['conference | codex', 'fleet-reflect | claude', 'gime | claude']);
    expect(snapshot.errors).toEqual([{ key: 'mcp invalid_params', count: 1 }]);

    const missing = { ...stubMemories, retrieve: async () => { throw new NotFoundError('missing', 'memory_not_found'); } } as unknown as McpMemoriesService;
    const throwing = new McpServer(new McpToolsRegistry({ memories: missing, projects: stubProjects, skills: stubSkills }), resources, census);
    await throwing.handlePayload({ jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'memory_retrieve', arguments: { id: 'k' } } }, claude);
    expect(census.snapshot().errors).toContainEqual({ key: 'mcp memory_not_found', count: 1 });
  });
});

describe('McpServer error mapping', () => {
  it('maps a throwing registry to -32603 without the thrown message', async () => {
    const throwingTools = {
      list: () => [],
      has: () => true,
      dispatch: async () => {
        throw new Error('registry exploded');
      },
    } as unknown as McpToolsRegistry;
    const failing = new McpServer(throwingTools, resources);

    const r = await failing.handlePayload(
      { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'memory_store' } },
      ctx,
    );

    expect((r as { error: JsonRpcResponse['error'] }).error).toEqual({
      code: -32603,
      message: 'Internal error',
      data: expect.stringMatching(/^Internal server error\. /),
    });
  });

  describe('unexpected and expected failures', () => {
    const INTERNAL = "ER_NO_SUCH_TABLE: Table 'codex.mcp_memories' doesn't exist at 10.0.0.5:3306";
    const failingWith = (error: Error) => {
      const memories = { retrieve: async () => { throw error; } } as unknown as McpMemoriesService;
      const failingResources = { list: async () => { throw error; } } as unknown as McpResourcesService;
      return new McpServer(new McpToolsRegistry({ memories, projects: stubProjects, skills: stubSkills }), failingResources);
    };
    const calls = [
      ['tool', { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'memory_retrieve', arguments: { id: 'x' } } }],
      ['resource', { jsonrpc: '2.0', id: 1, method: 'resources/list' }],
    ] as const;

    it.each(calls)('answers an unexpected %s error with the request id and logs the cause', async (_kind, call) => {
      const log = { error: vi.fn() };
      const r = await failingWith(new Error(INTERNAL)).handlePayload(call, { ...ctx, trace: { requestId: 'req-42', log } });
      expect(JSON.stringify(r)).not.toContain('mcp_memories');
      expect(JSON.stringify(r)).toContain('request req-42');
      expect(log.error).toHaveBeenCalledTimes(1);
      expect(log.error.mock.calls[0]![0]).toMatchObject({ err: { message: INTERNAL }, requestId: 'req-42', hostId: ctx.host.id });
    });

    it.each(calls)('keeps the message of an error meant for the %s caller', async (_kind, call) => {
      const log = { error: vi.fn() };
      const r = await failingWith(new NotFoundError('No memory named x')).handlePayload(call, { ...ctx, trace: { requestId: 'req-42', log } });
      expect(JSON.stringify(r)).toContain('No memory named x');
      expect(log.error).not.toHaveBeenCalled();
    });
  });

  it('returns an isError tool result without changing JSON-RPC success', async () => {
    const logging = new McpServer(tools, resources);

    // memory_store requires `content`, so the registry answers isError.
    const r = await logging.handlePayload(
      { jsonrpc: '2.0', id: 6, method: 'tools/call', params: { name: 'memory_store', arguments: {} } },
      ctx,
    );

    expect((r as { error?: unknown }).error).toBeUndefined();
    expect((r as { result: { isError: boolean } }).result.isError).toBe(true);
  });

  it.each([
    ['missing', {}],
    ['blank', { name: '' }],
  ])('answers a tools/call with a %s name with an ok isError result', async (_label, params) => {
    const logging = new McpServer(tools, resources);

    const r = await logging.handlePayload({ jsonrpc: '2.0', id: 8, method: 'tools/call', params }, ctx);

    expect((r as { error?: unknown }).error).toBeUndefined();
    expect((r as { result: { isError: boolean; content: Array<{ text: string }> } }).result).toMatchObject({
      isError: true,
      content: [{ type: 'text', text: 'Tool name is required' }],
    });
  });

  it.each(['resources/create', 'resources/update', 'resources/delete'])(
    'returns -32602 when %s receives an empty uri',
    async (method) => {
      const r = await server.handlePayload({ jsonrpc: '2.0', id: 4, method, params: {} }, ctx);

      expect((r as { error: JsonRpcResponse['error'] }).error).toEqual({
        code: -32602,
        message: 'Invalid params',
        data: 'uri is required',
      });
    },
  );
});


describe('McpServer protocol validation', () => {
  it('answers a health ping with an empty result and preserves its id', async () => {
    expect(await server.handlePayload({ jsonrpc: '2.0', id: 'probe', method: 'ping' }, ctx))
      .toEqual({ jsonrpc: '2.0', id: 'probe', result: {} });
  });

  it('rejects an empty batch with one invalid-request response', async () => {
    expect(await server.handlePayload([], ctx)).toEqual({
      jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid Request' },
    });
  });

  it.each([true, false, {}, []])('rejects invalid request id %j before dispatch', async (id) => {
    expect(await server.handlePayload({ jsonrpc: '2.0', id, method: 'prompts/list' }, ctx))
      .toEqual({ jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid Request' } });
  });

  it.each([true, 7, 'bad', null, []])('rejects unsupported params %j before dispatch', async (params) => {
    const calls: unknown[] = [];
    const guarded = new McpServer({ listAvailable: () => { calls.push('listed'); return []; } } as unknown as McpToolsRegistry, resources);
    const result = await guarded.handlePayload({ jsonrpc: '2.0', id: 9, method: 'tools/list', params }, ctx);
    expect(result).toMatchObject({ jsonrpc: '2.0', id: 9, error: { code: -32602, message: 'Invalid params' } });
    expect(calls).toEqual([]);
  });

  it('does not dispatch malformed notifications or answer valid ping notifications', async () => {
    const calls: unknown[] = [];
    const guarded = new McpServer({ listAvailable: () => { calls.push('listed'); return []; } } as unknown as McpToolsRegistry, resources);
    expect(await guarded.handlePayload({ jsonrpc: '2.0', method: 'tools/list', params: true }, ctx)).toBeNull();
    expect(calls).toEqual([]);
    expect(await guarded.handlePayload({ jsonrpc: '2.0', method: 'ping' }, ctx)).toBeNull();
  });
});
