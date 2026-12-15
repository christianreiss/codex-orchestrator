import { describe, expect, it } from 'vitest';
import { Ajv } from 'ajv';
import { createRequire } from 'node:module';
import { McpToolsRegistry, type ToolDeps } from '../../../src/services/mcp-tools.js';
import { McpServer } from '../../../src/services/mcp-server.js';
import type { Host } from '../../../src/db/schema.js';

// Exercise every registered handler through JSON-RPC without touching a fleet,
// database, filesystem, credential, schedule or another agent. These service
// doubles test the transport contract, not each service's business semantics.
const groups = ['feedback', 'memories', 'sharedMemories', 'projects', 'skills', 'resources',
  'fs', 'secrets', 'gitDirector', 'transfers', 'board', 'schedules', 'taskMessaging', 'workflows', 'hostSpawn'];
function harness(fail = false) {
  const calls: Array<{ group: string; method: string; args: unknown[] }> = [];
  const deps = Object.fromEntries(groups.map(group => [group, new Proxy({}, {
    get: (_target, method: string) => async (...args: unknown[]) => {
      calls.push({ group, method, args });
      if (fail) throw new Error('fixture service failure');
      if (method === 'getEnabled' || method === 'isEnabled') return true;
      return { fixture: 'Grüße 🛠\nJSON "content"', group, method };
    },
  })])) as unknown as ToolDeps;
  const registry = new McpToolsRegistry(deps);
  const server = new McpServer(registry, deps.resources!);
  return { registry, server, calls };
}

type Schema = { type?: string | string[]; properties?: Record<string, Schema>;
  required?: string[]; enum?: unknown[]; minimum?: number; format?: string; pattern?: string; items?: Schema };
function sample(schema: Schema): unknown {
  if (schema.enum) return schema.enum[0];
  const type = Array.isArray(schema.type) ? schema.type[0] : schema.type;
  if (type === 'object') return Object.fromEntries((schema.required ?? []).map(key => [key, sample(schema.properties![key]!)]));
  if (type === 'array') return [sample(schema.items!)];
  if (type === 'integer' || type === 'number') return schema.minimum ?? 1;
  if (type === 'boolean') return true;
  if (schema.format === 'uuid') return '11111111-1111-4111-8111-111111111111';
  if (schema.pattern === '^[0-9a-fA-F]{64}$') return 'a'.repeat(64);
  // The board write contract's request_id (card #3).
  if (schema.pattern === '^[A-Za-z0-9._:-]{8,64}$') return 'fixture-request';
  return 'fixture';
}
const all = harness().registry.list('operator');
const ajv = new Ajv({ strict: false, allErrors: true });
const addFormats = createRequire(import.meta.url)('ajv-formats') as (instance: Ajv) => void;
addFormats(ajv);
describe.each(['codex', 'claude', 'grok', 'kimi'] as const)('%s MCP full server catalogue', (engine) => {
  const context = { host: { id: 7 } as Host, engine,
    capability: 'operator' as const, serverVersion: 'test' };
  it('exposes the fresh-start grant and filesystem helpers only to the operator', async () => {
    const { registry, server, calls } = harness();
    const hostTools = new Set(registry.list('host').map(tool => tool.name));
    // +26 board_*, question_* and inbox_* tools (card #3).
    expect(hostTools.size).toBe(116);
    expect(all).toHaveLength(123);
    expect(all.map(tool => tool.name).filter(name => !hostTools.has(name)).sort()).toEqual([
      'agent_fresh_start_approve', 'fs_file_exists', 'fs_list_dir', 'fs_read_file',
      'fs_search_in_files', 'fs_stat', 'fs_write_file',
    ]);
    const grant = 'agent_fresh_start_approve';
    const request = { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: grant, arguments: {} } };
    const denied = await server.handlePayload(JSON.stringify(request), { ...context, capability: 'host' });
    expect(denied).toMatchObject({ error: { code: -32601 } });
    expect(calls).toHaveLength(0);
  });

  for (const tool of all) {
    it(`${tool.name}: JSON Schema compiles and success/error results survive JSON-RPC`, async () => {
      expect(`cgx__${tool.name}`).toMatch(/^[a-zA-Z0-9_-]{1,64}$/);
      const validate = ajv.compile(tool.inputSchema);
      const args = sample(tool.inputSchema as Schema);
      expect(validate(args), JSON.stringify(validate.errors)).toBe(true);
      for (const fail of [false, true]) {
        const { server, calls } = harness(fail);
        const raw = await server.handlePayload(JSON.stringify({ jsonrpc: '2.0', id: 1,
          method: 'tools/call', params: { name: tool.name, arguments: args } }), context);
        const response = JSON.parse(JSON.stringify(raw));
        expect(response.error).toBeUndefined();
        expect(response.result.isError).toBe(fail);
        expect(calls.length).toBeGreaterThan(0);
        expect(response.result.content).toHaveLength(1);
        expect(response.result.content[0].type).toBe('text');
        expect(typeof response.result.content[0].text).toBe('string');
        if (fail) expect(JSON.parse(response.result.content[0].text).error.code).toBe('server_error');
        else expect(() => JSON.parse(response.result.content[0].text)).not.toThrow();
      }
    });
  }

  it('passes the caller engine to engine-scoped reads', async () => {
    const cases = ['secret_get',
      'skill_list', 'skill_retrieve', 'resource_list', 'resource_read'];
    for (const name of cases) {
      const { registry, calls } = harness();
      const tool = all.find(t => t.name === name)!;
      await registry.dispatch(name, sample(tool.inputSchema as Schema), context.host, 'host', engine);
      expect(calls.some(call => call.args.includes(engine)), name).toBe(true);
    }
  });
});
