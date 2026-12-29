import { describe, expect, it } from 'vitest';
import type { Host } from '../../../src/db/schema.js';
import { McpServer, type DispatchContext } from '../../../src/services/mcp-server.js';
import { McpToolsRegistry, type Capability, type ToolDeps } from '../../../src/services/mcp-tools.js';
import type { McpResourcesService } from '../../../src/services/mcp-resources.js';

/**
 * Golden `tools/list` answers, byte for byte.
 *
 * Every tool name, description and input schema an agent is shown comes from
 * this one answer, so a refactor of the registry has to leave it identical. The
 * file is the JSON-RPC response serialised here, not a vitest object snapshot,
 * because those sort keys and would hide a reordered schema.
 *
 * `listAvailable` takes no engine, so there is one answer per capability, not
 * per engine.
 *
 * The deps are every service `routes/mcp/index.ts` wires. Registry construction
 * never calls a service, so empty objects are enough, except the switches
 * `listAvailable` reads: those are on, so their tools are listed too.
 */
const on = { getEnabled: async () => true };
const ALL_DEPS = {
  feedback: on,
  hostSpawn: {},
  schedules: {},
  taskMessaging: {},
  memories: {},
  sharedMemories: {},
  projects: {},
  skills: {},
  resources: {},
  fs: {},
  secrets: {},
  gitDirector: {},
  // The board tools are listed while project_board_enabled and projects_module_enabled are on.
  board: { toolsVisible: async () => true },
  transfers: {},
  workflows: {},
  slopJobs: on,
  changelog: on,
  plans: { toolsVisible: async () => true },
  browser: { toolsVisible: async () => true },
  calls: { available: () => true },
} as unknown as ToolDeps;

/** Only the services `ToolDeps` requires: what a narrow registry lists. */
const REQUIRED_DEPS = { memories: {}, projects: {}, skills: {} } as unknown as ToolDeps;

const ctx = (capability: Capability): DispatchContext => ({
  host: { id: 1, fqdn: 'golden.example' } as unknown as Host,
  serverVersion: 'golden',
  capability,
});

async function toolsList(deps: ToolDeps, capability: Capability): Promise<string> {
  const server = new McpServer(new McpToolsRegistry(deps), {} as McpResourcesService);
  const response = await server.handlePayload({ jsonrpc: '2.0', id: 1, method: 'tools/list' }, ctx(capability));
  return JSON.stringify(response, null, 2) + '\n';
}

describe('MCP tools/list golden', () => {
  it('lists every tool for a host caller', async () => {
    await expect(await toolsList(ALL_DEPS, 'host')).toMatchFileSnapshot('golden/mcp-tools-list.host.json');
  });

  it('lists every tool for an operator caller', async () => {
    await expect(await toolsList(ALL_DEPS, 'operator')).toMatchFileSnapshot('golden/mcp-tools-list.operator.json');
  });

  it('lists the always-on tools for a registry with only the required services', async () => {
    await expect(await toolsList(REQUIRED_DEPS, 'host')).toMatchFileSnapshot('golden/mcp-tools-list.required.json');
  });
});
