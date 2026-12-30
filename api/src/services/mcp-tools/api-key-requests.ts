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
const replaceInput = z.strictObject({
  replaces: z.string().min(1).max(255).describe('The old key: the slug of the fleet secret that holds it. Pass the key itself (sk-cdx-, sk-ant-, sk-cgx- or sk-ckx-) only when you found it outside Secrets.'),
  reason: z.string().min(1).max(2000).describe('Where the key got out or where you found it, in one or two sentences the operator can decide on. Never the key itself.'),
  secret_slug: z.string().min(1).max(96).optional().describe('Used only when no secret you can read holds the old key: where the new one goes. Default: api-key.<name of the key>.'),
  expires_at: z.string().max(100).nullable().optional().describe('RFC3339 time the new key stops working, or null for never. Omit to keep the old key\'s.'),
  request_id: z.string().regex(/^[A-Za-z0-9._:-]{8,64}$/).describe('Retry with the same id returns the same request.'),
});
const statusInput = z.strictObject({
  id: z.guid().optional().describe('One request; omit for all of yours, newest first.'),
});

/**
 * App keys on request: `api_key_request*` and `api_key_replace`. Identity comes from the native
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
        name: 'api_key_replace',
        description:
          'Ask the operator to exchange an app key of this server that leaked or that you found lying around, instead of asking for a second one. Until the operator allows it the old key keeps working; then it stops at once and the new one takes over its name, its settings and every fleet secret that held it. You keep working and receive an APIKEY/1 message with the decision; then restart what still runs with the old key. Only for keys of this server: a key of OpenAI, Anthropic or another vendor is revoked with that vendor.',
        inputSchema: workflowToolSchema(replaceInput),
      },
      handler: async (args, host) => service.replace(parseInput(replaceInput, args), host),
    },
    {
      definition: {
        name: 'api_key_request_status',
        description:
          'Your own app key requests, exchanges included (kind replacement): status (pending, approved, denied, expired after 7 days without an answer), the reason of a refusal, secret_slug and the addresses to use. Never contains the key. Read-only.',
        inputSchema: workflowToolSchema(statusInput),
      },
      handler: async (args, host) => service.status(parseInput(statusInput, args).id, host),
    },
  ];
}
