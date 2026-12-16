import type { RegistrationInput, ToolHandler } from './shared.js';
import type { ToolDeps } from '../mcp-tools.js';
import type { Host } from '../../db/schema.js';
import { ForbiddenError } from '../../http/errors.js';
import { parseSecretScope } from '../secret-scope.js';
import { currentNativePrincipal } from '../../control-plane/state/native-principal.js';
import { skillReadGate } from '../skill-read-gate.js';

/** Wake / Cron: `schedule_*`. */
export function scheduleTools(deps: Pick<ToolDeps, 'schedules'>): RegistrationInput[] {
  const inputs: RegistrationInput[] = [];
  if (deps.schedules) {
    const schedules = deps.schedules;
    // A host with a secret scope reads untrusted input (`secret-scope.ts`). It
    // must not have an unrestricted agent elsewhere do what the scope forbids
    // it, so it schedules, and reads the prompts of, its own agents only.
    const scoped = (host: Host) => parseSecretScope(host.secretScope) !== null;
    const ownAgent = (host: Host, target: unknown) => {
      if (scoped(host) && !schedules.targetsHost(target, host.id))
        throw new ForbiddenError("This host has a secret scope, so it may schedule only its own host's agents.", 'schedule_target_outside_scope');
    };
    const get: ToolHandler = async (args, host) => {
      const result = await schedules.get(args.id);
      if (!scoped(host) || schedules.targetsHost(result.schedule.target, host.id)) return result;
      const { prompt: _withheld, ...schedule } = result.schedule;
      return { ...result, schedule };
    };
    // Persistent recovery needs #wake-cron read in this session (card #7, M6).
    const persistentGate = (args: Record<string, unknown>, tool: string) => {
      if (args.persistent === true) skillReadGate.assertRead(currentNativePrincipal()?.sessionId, 'wake-cron', tool);
    };
    const update: ToolHandler = async (args, host) => {
      persistentGate(args, 'schedule_update');
      if (scoped(host)) {
        ownAgent(host, schedules.targetOf(args.id) ?? args.target);
        if (args.target !== undefined) ownAgent(host, args.target);
      }
      return schedules.update(args, `host:${host.id}`);
    };
    const props = {
      name: { type: 'string' }, target: { type: 'string' }, prompt: { type: 'string' },
      kind: { type: 'string', enum: ['once', 'cron', 'interval'] }, at: { type: ['string', 'null'] },
      cron: { type: ['string', 'null'] }, interval_minutes: { type: ['integer', 'null'] },
      timezone: { type: 'string' }, enabled: { type: 'boolean' }, persistent: { type: 'boolean' },
      progress_timeout_seconds: { type: ['integer', 'null'] },
      max_recovery_attempts: { type: ['integer', 'null'] },
    };
    const definitions: Array<[string, string, Record<string, unknown>, string[], ToolHandler]> = [
      ['schedule_list', 'List all fleet Wake/Cron schedules; paginate with after=next_cursor.', { limit: { type: 'integer' }, after: { type: 'string' } }, [], args => schedules.list(args)],
      ['schedule_get', 'Inspect a schedule, its prompt and latest 100 executions.', { id: { type: 'string' } }, ['id'], get],
      ['schedule_create', 'Create a Wake/Cron/interval schedule. persistent recovery defaults OFF; enable only on explicit request and with an explicit progress timeout.', props, ['name', 'target', 'prompt', 'kind'], (args, host) => { persistentGate(args, 'schedule_create'); ownAgent(host, args.target); return schedules.create(args, `host:${host.id}`); }],
      ['schedule_update', 'Modify or pause any fleet schedule using the version from schedule_get. Repeating alone never implies persistent recovery.', { ...props, id: { type: 'string' }, version: { type: 'integer' } }, ['id', 'version'], update],
      ['schedule_delete', 'Soft-delete a fleet schedule and cancel pending attempts; accepted work continues.', { id: { type: 'string' }, version: { type: 'integer' } }, ['id', 'version'], (args, host) => schedules.remove(args, `host:${host.id}`)],
    ];
    for (const [name, description, properties, required, handler] of definitions)
      inputs.push({ definition: { name, description, inputSchema: { type: 'object', properties, required, additionalProperties: false } }, handler });
  }
  return inputs;
}
