import type { RegistrationInput } from './shared.js';
import type { ToolDeps } from '../mcp-tools.js';

/** System Spawn: `host_spawn_*`. */
export function hostSpawnTools(deps: Pick<ToolDeps, 'hostSpawn'>): RegistrationInput[] {
  const inputs: RegistrationInput[] = [];
  if (deps.hostSpawn) {
    const service = deps.hostSpawn;
    inputs.push({ definition: {
      name: 'host_spawn_prepare',
      description: 'Register a NEW system and return one-time setup material for installation over SSH by the calling agent. Requires System Spawn enabled and an active VIP source host. Never rotates existing hosts or starts an agent. Keep client_message_id for retries. Optional secret_scope limits which fleet secrets the new host may list, read, store and delete: exact slugs or a prefix ending in * (tower.*); [] allows none; omitted leaves it unrestricted unless this host is itself scoped, whose scope it then inherits and may not exceed.',
      inputSchema: { type: 'object', additionalProperties: false, properties: {
        fqdn: { type: 'string' }, engines: { type: 'array', minItems: 1, items: { type: 'string', enum: ['codex', 'claude', 'grok', 'kimi'] } },
        secure: { type: 'boolean', default: true }, client_message_id: { type: 'string' },
        daemon: { type: 'object', properties: { mode: { type: 'string', enum: ['none', 'permanent', 'timed'] }, username: { type: 'string' }, default_cwd: { type: 'string' }, duration_minutes: { type: 'integer', minimum: 1, maximum: 10080 } }, required: ['mode'] },
        secret_scope: { type: ['array', 'null'], items: { type: 'string' }, maxItems: 100 },
      }, required: ['fqdn', 'engines', 'client_message_id'] },
    }, handler: (args, host) => service.prepare(args, host.id) });
    inputs.push({ definition: {
      name: 'host_spawn_status',
      description: 'Read your system provisioning status and setup material. Installer download is not installation proof. To renew a consumed or expired installer set renew_installer and supply a stable client_message_id. Requires System Spawn enabled and an active VIP source host.',
      inputSchema: { type: 'object', additionalProperties: false, properties: {
        operation_id: { type: 'string' }, renew_installer: { type: 'boolean' }, client_message_id: { type: 'string' },
      }, required: ['operation_id'] },
    }, handler: (args, host) => service.status(args, host.id) });
  }
  return inputs;
}
