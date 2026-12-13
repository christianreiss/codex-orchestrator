import type { RegistrationInput } from './shared.js';
import type { ToolDeps } from '../mcp-tools.js';

/** Host-local scratch memory: `memory_*`. */
export function memoryTools(deps: Pick<ToolDeps, 'memories'>): RegistrationInput[] {
  const inputs: RegistrationInput[] = [];
  inputs.push({
    definition: {
      name: 'memory_store',
      description:
        'Store HOST-LOCAL scratch memory on this machine only. Not visible to any other host and cannot be listed, so nobody else can discover it. For anything another agent or host should see, use shared_memory_write instead.',
      inputSchema: {
        type: 'object',
        properties: {
          id: { type: 'string' },
          content: { type: 'string' },
          tags: { type: 'array', items: { type: 'string' } },
          metadata: { type: 'object' },
        },
        required: ['content'],
      },
    },
    handler: async (args, host, engine) => deps.memories.store(args, host, engine ?? null),
  });
  inputs.push({
    definition: {
      name: 'memory_retrieve',
      description: 'Retrieve a host-local scratch memory by exact id. Only sees memories written on THIS host.',
      inputSchema: {
        type: 'object',
        properties: { id: { type: 'string' } },
        required: ['id'],
      },
    },
    handler: async (args, host) => deps.memories.retrieve(args, host),
  });
  inputs.push({
    definition: {
      name: 'memory_search',
      description:
        'Search HOST-LOCAL scratch memories written on this machine only. This is NOT the place to look things up about the fleet, other hosts, or past decisions — use shared_memory_search for that.',
      inputSchema: {
        type: 'object',
        properties: {
          query: { type: 'string' },
          tags: { type: 'array', items: { type: 'string' } },
          limit: { type: 'integer' },
        },
        required: ['query'],
      },
    },
    handler: async (args, host) => deps.memories.search(args, host),
  });
  inputs.push({
    definition: {
      name: 'memory_delete',
      description: 'Delete a host-local scratch memory by id (soft delete).',
      inputSchema: {
        type: 'object',
        properties: { id: { type: 'string' } },
        required: ['id'],
      },
    },
    handler: async (args, host) => deps.memories.delete(args, host),
  });
  return inputs;
}
