import { describe, expect, it } from 'vitest';
import { boardMcpOps } from '../../../src/services/board/ops/mcp-inputs.js';
import { McpToolsRegistry, type ToolDeps } from '../../../src/services/mcp-tools.js';
import { PREAPPROVED_READ_TOOLS, READ_ONLY_TOOLS } from '../../../src/services/mcp-tools/read-only.js';

/** Claude Code asks before every MCP tool without `readOnlyHint` in plan mode, allow rules or not. */
const ALL_DEPS = Object.fromEntries(
  ['feedback', 'hostSpawn', 'schedules', 'taskMessaging', 'memories', 'sharedMemories', 'projects', 'skills',
    'resources', 'fs', 'secrets', 'gitDirector', 'board', 'transfers', 'workflows', 'slopJobs', 'changelog', 'plans', 'apiKeyRequests',
  ].map((name) => [name, {}]),
) as unknown as ToolDeps;

const tools = new McpToolsRegistry(ALL_DEPS).list('operator');

describe('read-only MCP tools', () => {
  it('annotates exactly the listed tools, and every one of them is registered', () => {
    const annotated = tools.filter((tool) => tool.annotations?.readOnlyHint === true).map((tool) => tool.name);
    expect(annotated.sort()).toEqual([...READ_ONLY_TOOLS].sort());
  });

  it('agrees with the kind of every board op', () => {
    const listed = new Set<string>(READ_ONLY_TOOLS);
    for (const op of boardMcpOps()) expect(listed.has(op.name), op.name).toBe(op.kind === 'read');
  });

  it('lists no tool whose name says it writes', () => {
    const write = /_(create|update|upsert|delete|append|replace|write|store|submit|claim|release|put|add|edit|ask|reply|close|archive|unarchive|register|join|request|run|step|complete)$/;
    expect(READ_ONLY_TOOLS.filter((name) => write.test(name))).toEqual([]);
  });

  it('leaves secret values and server files to the session mode', () => {
    expect(PREAPPROVED_READ_TOOLS.filter((name) => name === 'secret_get' || name.startsWith('fs_'))).toEqual([]);
  });
});
