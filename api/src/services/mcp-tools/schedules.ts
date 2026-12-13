import type { RegistrationInput, ToolHandler } from './shared.js';
import type { ToolDeps } from '../mcp-tools.js';

/** Wake / Cron: `schedule_*`. */
export function scheduleTools(deps: Pick<ToolDeps, 'schedules'>): RegistrationInput[] {
  const inputs: RegistrationInput[] = [];
  if (deps.schedules) {
    const schedules = deps.schedules;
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
      ['schedule_get', 'Inspect a schedule, its prompt and latest 100 executions.', { id: { type: 'string' } }, ['id'], args => schedules.get(args.id)],
      ['schedule_create', 'Create a Wake/Cron/interval schedule. persistent recovery defaults OFF; enable only on explicit request and with an explicit progress timeout.', props, ['name', 'target', 'prompt', 'kind'], (args, host) => schedules.create(args, `host:${host.id}`)],
      ['schedule_update', 'Modify or pause any fleet schedule using the version from schedule_get. Repeating alone never implies persistent recovery.', { ...props, id: { type: 'string' }, version: { type: 'integer' } }, ['id', 'version'], (args, host) => schedules.update(args, `host:${host.id}`)],
      ['schedule_delete', 'Soft-delete a fleet schedule and cancel pending attempts; accepted work continues.', { id: { type: 'string' }, version: { type: 'integer' } }, ['id', 'version'], (args, host) => schedules.remove(args, `host:${host.id}`)],
    ];
    for (const [name, description, properties, required, handler] of definitions)
      inputs.push({ definition: { name, description, inputSchema: { type: 'object', properties, required, additionalProperties: false } }, handler });
  }
  return inputs;
}
