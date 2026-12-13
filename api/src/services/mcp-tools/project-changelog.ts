import { CHANGELOG_KINDS } from '../project-changelog.js';
import type { RegistrationInput } from './shared.js';
import type { ToolDeps } from '../mcp-tools.js';

/** Project changelog: `project_changelog_*`. */
export function projectChangelogTools(deps: Pick<ToolDeps, 'changelog'>): RegistrationInput[] {
  const inputs: RegistrationInput[] = [];
  // Project changelog -- agent-written "what changed and why" entries
  // (docs/interface-api.md). Optional like `slopJobs`.
  if (deps.changelog) {
    const changelog = deps.changelog;
    const kind = {
      type: 'string',
      enum: [...CHANGELOG_KINDS],
      description: 'feature | fix | change | decision | ops | note (default change).',
    };
    const cardId = {
      type: ['string', 'null'],
      description: 'Optional board card id (UUID, the `id` from project_card_get) this entry belongs to.',
    };
    const tags = { type: 'array', items: { type: 'string' } };
    const num = (v: unknown) => (v === undefined || v === null || v === '' ? null : Number(v));
    inputs.push({
      definition: {
        name: 'project_changelog_append',
        description:
          "Append an entry to a project's changelog after meaningful work: what changed and WHY (a feature, fix, decision or ops action). Keep it short, one entry per change; pass card_id when the work belongs to a board card. Returns the entry with its id.",
        inputSchema: {
          type: 'object',
          properties: {
            slug: { type: 'string' },
            title: { type: 'string', description: 'One-line summary (max 300 characters).' },
            body: { type: 'string', description: 'What changed and why; markdown (max 16 KiB).' },
            kind,
            card_id: cardId,
            tags,
          },
          additionalProperties: false,
          required: ['slug', 'title'],
        },
      },
      handler: async (args, host) => {
        await changelog.assertEnabled();
        return await changelog.append(String(args['slug'] ?? ''), args, { hostId: host.id });
      },
    });
    inputs.push({
      definition: {
        name: 'project_changelog_update',
        description:
          'Correct a changelog entry your own host wrote (title, body, kind, card_id or tags). Entries written by other hosts are refused with not_owner: append a new entry instead. Every edit stays in project_changes.',
        inputSchema: {
          type: 'object',
          properties: {
            slug: { type: 'string' },
            id: { type: 'integer' },
            title: { type: 'string' },
            body: { type: 'string' },
            kind,
            card_id: cardId,
            tags,
          },
          additionalProperties: false,
          required: ['slug', 'id'],
        },
      },
      handler: async (args, host) => {
        await changelog.assertEnabled();
        return await changelog.update(String(args['slug'] ?? ''), Number(args['id']), args, { hostId: host.id });
      },
    });
    inputs.push({
      definition: {
        name: 'project_changelog_delete',
        description:
          'Delete a changelog entry your own host wrote. The removed content stays in project_changes. Prefer project_changelog_update to correct an entry.',
        inputSchema: {
          type: 'object',
          properties: { slug: { type: 'string' }, id: { type: 'integer' } },
          additionalProperties: false,
          required: ['slug', 'id'],
        },
      },
      handler: async (args, host) => {
        await changelog.assertEnabled();
        return await changelog.delete(String(args['slug'] ?? ''), Number(args['id']), { hostId: host.id });
      },
    });
    inputs.push({
      definition: {
        name: 'project_changelog_list',
        description:
          "List a project's changelog, newest first, optionally narrowed to one card, kind or tag. Page with before_id = next_before_id. payloads \"preview\" trims bodies to 280 characters.",
        inputSchema: {
          type: 'object',
          properties: {
            slug: { type: 'string' },
            card_id: cardId,
            kind,
            tag: { type: 'string' },
            limit: { type: 'integer', description: 'Default 50, max 200.' },
            before_id: { type: 'integer' },
            payloads: { type: 'string', enum: ['full', 'preview'] },
          },
          additionalProperties: false,
          required: ['slug'],
        },
      },
      handler: async (args) => {
        await changelog.assertEnabled();
        return await changelog.list(String(args['slug'] ?? ''), {
          cardId: (args['card_id'] as string | null | undefined) ?? null,
          kind: (args['kind'] as string | undefined) ?? null,
          tag: (args['tag'] as string | undefined) ?? null,
          limit: num(args['limit']),
          beforeId: num(args['before_id']),
          preview: args['payloads'] === 'preview',
        });
      },
    });
    inputs.push({
      definition: {
        name: 'project_changelog_search',
        description:
          'Full-text search over changelog entries (title, body, tags), best match first. Omit slug to search every project; omit query for the most recent entries. Bodies are previews unless payloads is "full".',
        inputSchema: {
          type: 'object',
          properties: {
            query: { type: 'string' },
            slug: { type: 'string' },
            card_id: cardId,
            kind,
            tag: { type: 'string' },
            limit: { type: 'integer', description: 'Default 20, max 200.' },
            payloads: { type: 'string', enum: ['full', 'preview'] },
          },
          additionalProperties: false,
        },
      },
      handler: async (args) => {
        await changelog.assertEnabled();
        return await changelog.search({
          query: (args['query'] as string | undefined) ?? null,
          slug: (args['slug'] as string | undefined) || null,
          cardId: (args['card_id'] as string | null | undefined) ?? null,
          kind: (args['kind'] as string | undefined) ?? null,
          tag: (args['tag'] as string | undefined) ?? null,
          limit: num(args['limit']),
          preview: args['payloads'] !== 'full',
        });
      },
    });
  }
  return inputs;
}
