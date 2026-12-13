import type { RegistrationInput } from './shared.js';
import type { ToolDeps } from '../mcp-tools.js';

/** Workflow catalogue and runs: `workflow_*`. */
export function workflowTools(deps: Pick<ToolDeps, 'workflows'>): RegistrationInput[] {
  const inputs: RegistrationInput[] = [];
  if (deps.workflows) {
    const workflows = deps.workflows;
    const page = { cursor: { type: 'integer', minimum: 0 }, limit: { type: 'integer', minimum: 1, maximum: 100 } };
    const definitions = [
      { name: 'workflow_list', description: 'Search reusable fleet workflows. Availability is separate from an empty catalog. Read skill://workflows before execution.', properties: { ...page, search: { type: 'string' }, status: { type: 'string', enum: ['active', 'archived'] } }, required: [] as string[], handler: (args: Record<string, unknown>) => workflows.list(args) },
      { name: 'workflow_get', description: 'Read a workflow by slug or UUID, optionally at an immutable version. Referenced knowledge is not fetched automatically; a catalog read does not start work.', properties: { workflow_id: { type: 'string' }, version: { type: 'integer', minimum: 1 } }, required: ['workflow_id'], handler: (args: Record<string, unknown>) => workflows.get(String(args.workflow_id ?? ''), args.version as number | undefined) },
      { name: 'workflow_run_list', description: 'List shared workflow runs, including pending evaluations. Reading grants neither task ownership nor chat access.', properties: { ...page, workflow_id: { type: 'string' }, status: { type: 'string' }, outcome: { type: 'string' }, agent_address_id: { type: 'string', format: 'uuid' }, evaluation: { type: 'string' } }, required: [] as string[], handler: (args: Record<string, unknown>) => workflows.runList(args) },
      { name: 'workflow_run_get', description: 'Read a compact workflow run snapshot and stable report URL. Use task_id, section and cursor for focused evidence/history. Claim tokens and full chat contents are excluded.', properties: { ...page, run_id: { type: 'string', format: 'uuid' }, task_id: { type: 'string' }, section: { type: 'string', enum: ['events', 'tasks'] } }, required: ['run_id'], handler: (args: Record<string, unknown>) => { const { run_id, ...options } = args; return workflows.runGet(String(run_id ?? ''), options); } },
    ];
    for (const definition of definitions) inputs.push({ definition: { name: definition.name, description: definition.description,
      inputSchema: { type: 'object', additionalProperties: false, properties: definition.properties, required: definition.required } }, handler: definition.handler });
  }
  return inputs;
}
