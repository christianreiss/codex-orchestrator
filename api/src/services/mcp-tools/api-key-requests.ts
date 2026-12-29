import { z } from 'zod';
import type { RegistrationInput } from './shared.js';
import type { ToolDeps } from '../mcp-tools.js';
import { workflowToolSchema } from '../workflow-tool-schemas.js';
import { parseInput } from '../plans/contract.js';
import { API_SURFACE_IDS } from '../api-surfaces.js';

const requestInput = z.strictObject({
  api: z.enum(API_SURFACE_IDS as unknown as [string, ...string[]]).describe('The API format your tool speaks: openai (most tools), anthropic, grok or kimi.'),
  name: z.string().min(1).max(255).describe('The app that will use the key, as the operator should recognise it.'),
  purpose: z.string().min(1).max(2000).describe('What the tool does with it, in one or two sentences the operator can decide on.'),
  secret_slug: z.string().min(1).max(96).optional().describe('Slug of the fleet secret the key will be stored in. Default: api-key.<name>.'),
  expires_at: z.string().max(100).nullable().optional().describe('RFC3339 time the key stops working. Omit for a tool that keeps running.'),
  request_id: z.string().regex(/^[A-Za-z0-9._:-]{8,64}$/).describe('Retry with the same id returns the same request.'),
});
const statusInput = z.strictObject({
  id: z.guid().optional().describe('One request; omit for all of yours, newest first.'),
});

/**
 * App keys on request: `api_key_request*`. Identity comes from the native
 * principal, never from arguments; one handler set serves all four engines.
 */
export function apiKeyRequestTools(deps: Pick<ToolDeps, 'apiKeyRequests'>): RegistrationInput[] {
  const service = deps.apiKeyRequests;
  if (!service) return [];
  return [
    {
      definition: {
        name: 'api_key_request',
        description:
          'Ask the operator for an AI API key for a tool or app you build. The operator allows or declines it on the phone or in the console; you keep working and receive an APIKEY/1 message with the decision. An allowed key is stored as a fleet secret under secret_slug: run your tool with `cxx secret exec --env NAME=SLUG -- COMMAND`, or read it with secret_get. The answer also gives base_url for the tool. Use this instead of asking for a key in chat or reusing another app\'s key.',
        inputSchema: workflowToolSchema(requestInput),
      },
      handler: async (args, host) => service.request(parseInput(requestInput, args), host),
    },
    {
      definition: {
        name: 'api_key_request_status',
        description:
          'Your own app key requests: status (pending, approved, denied, expired after 7 days without an answer), the reason of a refusal, secret_slug and the addresses to use. Never contains the key. Read-only.',
        inputSchema: workflowToolSchema(statusInput),
      },
      handler: async (args, host) => service.status(parseInput(statusInput, args).id, host),
    },
  ];
}
