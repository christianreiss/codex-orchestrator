import { ENGINE_CODEX } from '../../util/engine.js';
import type { RegistrationInput } from './shared.js';
import type { ToolDeps } from '../mcp-tools.js';

/** MCP resources as tools: `resource_*`. */
export function resourceTools(deps: Pick<ToolDeps, 'resources'>): RegistrationInput[] {
  const inputs: RegistrationInput[] = [];
  if (deps.resources) {
    inputs.push({
      definition: {
        name: 'resource_list',
        description: 'List MCP resources available to this host',
        inputSchema: { type: 'object', properties: {} },
      },
      handler: async (_args, host, engine) => ({
        resources: await deps.resources!.list(host, engine ?? ENGINE_CODEX),
      }),
    });
    inputs.push({
      definition: {
        name: 'resource_read',
        description: 'Read an MCP resource by URI, including skill://{slug} manifests and skill://{slug}/{path} support files',
        inputSchema: {
          type: 'object',
          properties: { uri: { type: 'string' } },
          required: ['uri'],
        },
      },
      handler: async (args, host, engine) => deps.resources!.read(
        String(args['uri'] ?? ''),
        host,
        engine ?? ENGINE_CODEX,
      ),
    });
    inputs.push({
      definition: {
        name: 'resource_create',
        description: 'Create or upsert a writable memory://, shared://{slug}, or project://{slug}/memory/{key} resource. On an EXISTING shared:// document this replaces the ENTIRE body: first read it completely from offset 0 through every next_offset with one stable memory.sha256, preserve unaffected content, and pass that digest as expected_sha256. Never replace from an excerpt, preview, chunk, or partial read.',
        inputSchema: {
          type: 'object',
          properties: {
            uri: { type: 'string' },
            text: { type: 'string' },
            expected_sha256: { type: 'string' },
          },
          required: ['uri', 'text'],
        },
      },
      handler: async (args, host) => deps.resources!.create(String(args['uri'] ?? ''), args, host),
    });
    inputs.push({
      definition: {
        name: 'resource_update',
        description: 'Update a writable memory://, shared://{slug}, or project://{slug}/memory/{key} resource. Updating shared:// replaces the ENTIRE body: first read it completely from offset 0 through every next_offset with one stable memory.sha256, preserve unaffected content, and pass that digest as expected_sha256. On conflict or a changed page digest, restart the full read; never replace from an excerpt, preview, chunk, or partial read.',
        inputSchema: {
          type: 'object',
          properties: {
            uri: { type: 'string' },
            text: { type: 'string' },
            expected_sha256: { type: 'string' },
          },
          required: ['uri', 'text'],
        },
      },
      handler: async (args, host) => deps.resources!.update(String(args['uri'] ?? ''), args, host),
    });
    inputs.push({
      definition: {
        name: 'resource_delete',
        description: 'Delete a writable memory://, shared://{slug}, or project://{slug}/memory/{key} resource. Delete shared:// only when the whole record is invalid or superseded, not because one fact inside it is stale.',
        inputSchema: {
          type: 'object',
          properties: { uri: { type: 'string' } },
          required: ['uri'],
        },
      },
      handler: async (args, host) => deps.resources!.delete(String(args['uri'] ?? ''), host),
    });
  }
  return inputs;
}
