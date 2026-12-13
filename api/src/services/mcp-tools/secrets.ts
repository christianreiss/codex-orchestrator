import type { SecretListing } from '../secrets.js';
import { parseSecretScope } from '../secret-scope.js';
import { ENGINE_CODEX } from '../../util/engine.js';
import { ValidationError } from '../../http/errors.js';
import { readPageArgs, pageOf } from './shared.js';
import type { RegistrationInput } from './shared.js';
import type { ToolDeps } from '../mcp-tools.js';

function secretCapabilities(enabled: boolean): Record<string, boolean> {
  return {
    list: enabled,
    search: enabled,
    get: enabled,
    create: enabled,
    rotate_owned: enabled,
    delete_owned: enabled,
    mutate_operator_owned: false,
    mutate_other_host_owned: false,
  };
}

/** Fleet credential store: `secret_*`. */
export function secretTools(deps: Pick<ToolDeps, 'secrets'>): RegistrationInput[] {
  const inputs: RegistrationInput[] = [];
  // Fleet credential store. Available to any enrolled host agent, because an
  // agent that cannot reach its credentials falls back to
  // scraping them off the filesystem or pestering the operator — which is the
  // failure mode this store exists to remove. Nothing here writes to disk, so
  // revocation takes effect on the next call.
  if (deps.secrets) {
    const store = deps.secrets;
    inputs.push({
      definition: {
        name: 'secret_list',
        description:
          'THE fleet credential store and its read-only capability probe. Call this FIRST whenever a task needs a credential OR asks whether the store is available or can save secrets. Never infer absence from a partial or deferred client tool list. Returns live status, capabilities, and metadata for visible secrets — never values. Optional `query` (every word must match slug, name, description or tags), `limit` and `offset` page the secrets and add `total` and `next_offset` (null on the last page); `compact: true` returns only slug, name and owned_by_you per secret. Status and capabilities are always returned. No arguments returns everything. status=available means secret_store can create a new slug and rotate only credentials owned by this host; secret_delete has the same ownership limit. status=disabled means those operations are unavailable. A `scope` array appears only when an operator restricted this host to some secrets: anything outside it is hidden here and refused by secret_get, secret_store and secret_delete. Pick a matching slug, then call secret_get. Values are never written to this machine.',
        inputSchema: {
          type: 'object',
          properties: {
            query: { type: 'string' },
            limit: { type: 'integer', minimum: 1 },
            offset: { type: 'integer', minimum: 0 },
            compact: { type: 'boolean' },
          },
        },
      },
      handler: async (args, host) => {
        const rawQuery = args['query'];
        const rawCompact = args['compact'];
        if (rawQuery !== undefined && rawQuery !== null && typeof rawQuery !== 'string') {
          throw new ValidationError("'query' must be a string", { param: 'query' });
        }
        if (rawCompact !== undefined && rawCompact !== null && typeof rawCompact !== 'boolean') {
          throw new ValidationError("'compact' must be a boolean", { param: 'compact' });
        }
        const page = readPageArgs(args);
        const query = typeof rawQuery === 'string' ? rawQuery.trim() : '';
        const enabled = await store.getEnabled();
        let secrets: SecretListing[] = [];
        if (enabled) {
          secrets = query
            ? await store.searchForHost(query, host.id, Number.MAX_SAFE_INTEGER, host.secretScope)
            : await store.listForHost(host.id, host.secretScope);
        }
        const out: Record<string, unknown> = {
          status: enabled ? 'available' : 'disabled',
          capabilities: secretCapabilities(enabled),
        };
        // Only a restricted host gets the key, so an agent can tell "outside
        // my scope" from "the fleet has no such credential".
        const scope = parseSecretScope(host.secretScope);
        if (scope !== null) out['scope'] = scope;
        let shown: SecretListing[] = secrets;
        if (page) {
          const paged = pageOf(secrets, page);
          shown = paged.items;
          out['total'] = paged.total;
          out['next_offset'] = paged.next_offset;
        }
        out['secrets'] =
          rawCompact === true
            ? shown.map((row) => ({ slug: row.slug, name: row.name, owned_by_you: row.owned_by_you }))
            : shown;
        return out;
      },
    });
    inputs.push({
      definition: {
        name: 'secret_search',
        description:
          'Find a fleet credential by what it is for, when you do not already know its slug — "github", "bookstack token", "production database", "checkmk". Each query word must match somewhere in slug, name, description or tags. Returns the same metadata as secret_list and NEVER a value, ranked by matching field count then slug. Omit query to list by slug instead. Optional limit is a positive safe integer (default 50), applied after matching and ranking. Use this rather than guessing a slug, and follow up with secret_get on the one you picked. If it finds nothing, retry with fewer or broader words (every word must match), or call secret_list (query/limit/offset/compact page it) to see everything the fleet holds before concluding the credential does not exist.',
        inputSchema: {
          type: 'object',
          properties: {
            query: { type: 'string' },
            limit: { type: 'integer', minimum: 1, maximum: Number.MAX_SAFE_INTEGER, default: 50 },
          },
          // `query` is deliberately not required: validateAgainstSchema rejects
          // an empty string, and a search surface that cannot enumerate forces
          // callers to guess. Omitting it degrades to a listing.
        },
      },
      handler: async (args, host) => {
        const enabled = await store.getEnabled();
        return {
          status: enabled ? 'available' : 'disabled',
          capabilities: secretCapabilities(enabled),
          secrets: enabled
            ? await store.searchForHost(
                String(args['query'] ?? ''),
                host.id,
                args['limit'] as number | undefined,
                host.secretScope,
              )
            : [],
        };
      },
    });
    inputs.push({
      definition: {
        name: 'secret_get',
        description:
          'Fetch the plaintext of one fleet credential by slug, after finding it with secret_list or secret_search. When a local command only needs the value in its environment, do not call this: run the shell command `cxx secret exec --env NAME=SLUG [--env NAME=SLUG]... -- COMMAND [ARGS...]` instead (cxx 0.9.220+; also cdx/clx/cgx/ckx), which reads the secret with the same audit and replaces itself with COMMAND, so the value never enters your context. Use it only for the task-authorized operation you are making now. Prefer a tool-native secret parameter; otherwise use stdin, an inherited file descriptor, or a process-scoped environment variable. When the task explicitly requires a credential in a configuration, file, log, or response, use the requested destination and avoid unnecessary copies. Do not enable shell tracing; sanitize diagnostic subprocess output and unset process-scoped variables immediately. Do not cache it: revocation is instant, so call this again if needed later. Every call is recorded in the fleet MCP audit log against this host and slug, whether or not it succeeds.',
        inputSchema: {
          type: 'object',
          additionalProperties: false,
          properties: { slug: { type: 'string' } },
          required: ['slug'],
        },
      },
      handler: async (args, host, engine) =>
        store.getForHost(String(args['slug'] ?? ''), host, engine ?? ENGINE_CODEX),
    });
    inputs.push({
      definition: {
        name: 'secret_store',
        description:
          'Save a credential of your own into the fleet store, or rotate one you already saved. Use this instead of writing a token into a config file, a .env, a memory, or a note — this is the only place a credential belongs. Creating: pass slug, name, value, and a description saying what the credential opens and when to reach for it, because that description is all any agent (including you, later) has to go on. Rotating: pass the same slug with the new value; everything else you omit is left alone, and the response says whether the value actually changed. You may only change secrets this host created. A slug an operator created, or one another host owns, is refused — read those with secret_get and ask an operator to change them. Slugs are permanent: pick a descriptive one, because renaming means deleting and recreating, which breaks every agent that learned the old name. ' +
          'To save a key file or a command\'s output without the value ever entering your context, run the shell command `cxx secret store SLUG --file PATH` or `<command> | cxx secret store SLUG --stdin` instead (cxx 0.9.210+; also cdx/clx/cgx/ckx; optional --name, --description, --tag): it calls this tool for you and prints only the slug, the status and the byte count.',
        inputSchema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            slug: { type: 'string' },
            name: { type: 'string' },
            value: { type: 'string' },
            description: { type: 'string' },
            tags: { type: 'array', items: { type: 'string' } },
          },
          required: ['slug', 'value'],
        },
      },
      handler: async (args, host, engine) =>
        store.storeForHost(
          {
            slug: String(args['slug'] ?? ''),
            // An omitted name stays empty here: creation falls back to the slug,
            // rotation keeps the stored name, as the description promises.
            name: args['name'] === undefined ? '' : String(args['name']),
            value: String(args['value'] ?? ''),
            description: args['description'] === undefined ? undefined : String(args['description']),
            tags: Array.isArray(args['tags']) ? (args['tags'] as string[]) : undefined,
          },
          host,
          engine ?? ENGINE_CODEX,
        ),
    });
    inputs.push({
      definition: {
        name: 'secret_delete',
        description:
          'Retire a credential this host created, by slug. Revocation is immediate: nothing is cached on any machine, so the next secret_get for it fails everywhere at once. Use this when a credential is rotated away upstream, or when the thing it opened is gone. You may only delete secrets this host created — operator-created ones and other hosts’ are refused. The slug stays reserved and secret_store can revive it later with a fresh value.',
        inputSchema: {
          type: 'object',
          additionalProperties: false,
          properties: { slug: { type: 'string' } },
          required: ['slug'],
        },
      },
      handler: async (args, host, engine) =>
        store.deleteForHost(String(args['slug'] ?? ''), host, engine ?? ENGINE_CODEX),
    });
  }
  return inputs;
}
