import type { RegistrationInput } from './shared.js';
import type { ToolDeps } from '../mcp-tools.js';

/** Operator work grants: `agent_fresh_start_approve`. */
export function agentMessagingTools(deps: Pick<ToolDeps, 'taskMessaging'>): RegistrationInput[] {
  const inputs: RegistrationInput[] = [];
  if (deps.taskMessaging) {
    const messaging = deps.taskMessaging;
    inputs.push({
      definition: {
        name: 'agent_fresh_start_approve',
        capability: 'operator',
        description: 'Approve one replacement session for ordinary work with a missing transcript, after an explicit operator decision. Requires the MCP operator bearer and a host credential. Wakes cannot be replaced. Pass the execution_version from the message.',
        inputSchema: {
          type: 'object', additionalProperties: false,
          properties: {
            message_id: { type: 'string', format: 'uuid' },
            version: { type: 'integer', minimum: 1 },
            reason: { type: 'string', minLength: 1, maxLength: 500 },
          },
          required: ['message_id', 'version', 'reason'],
        },
      },
      handler: async (args, host) => messaging.approveMessageFreshStart(
        String(args.message_id), Number(args.version), String(args.reason), `operator:host:${host.id}`,
      ),
    });
  }
  return inputs;
}
