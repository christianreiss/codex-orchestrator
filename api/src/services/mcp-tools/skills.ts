import { ENGINE_CODEX } from '../../util/engine.js';
import { ValidationError } from '../../http/errors.js';
import { pageOf, readPageArgs } from './shared.js';
import type { RegistrationInput } from './shared.js';
import type { ToolDeps } from '../mcp-tools.js';

const COMPACT_SKILL_FIELDS = ['slug', 'display_name', 'sha256', 'allow_implicit_invocation', 'uri'] as const;

/**
 * `skill_list` narrowing, applied to the whole listing (stored and managed
 * Skills alike) so both are filtered the same way. With neither argument the
 * listing is returned untouched, byte for byte.
 */
function narrowSkillListing<T extends { skills: Record<string, unknown>[] }>(
  listing: T,
  args: Record<string, unknown>,
): T {
  const rawQuery = args['query'];
  const rawCompact = args['compact'];
  if (rawQuery !== undefined && rawQuery !== null && typeof rawQuery !== 'string') {
    throw new ValidationError("'query' must be a string", { param: 'query' });
  }
  if (rawCompact !== undefined && rawCompact !== null && typeof rawCompact !== 'boolean') {
    throw new ValidationError("'compact' must be a boolean", { param: 'compact' });
  }
  const query = typeof rawQuery === 'string' ? rawQuery.trim().toLowerCase() : '';
  const compact = rawCompact === true;
  const page = readPageArgs(args);
  if (!query && !compact && !page) return listing;
  let skills = listing.skills;
  if (query) {
    skills = skills.filter((skill) =>
      ['slug', 'display_name', 'description'].some((field) => {
        const value = skill[field];
        return typeof value === 'string' && value.toLowerCase().includes(query);
      }),
    );
  }
  if (compact) {
    skills = skills.map((skill) =>
      Object.fromEntries(COMPACT_SKILL_FIELDS.filter((field) => field in skill).map((field) => [field, skill[field]])),
    );
  }
  if (page) {
    const paged = pageOf(skills, page);
    return { ...listing, skills: paged.items, total: paged.total, next_offset: paged.next_offset };
  }
  return { ...listing, skills };
}

/** Fleet Skills: `skill_*`. */
export function skillTools(deps: Pick<ToolDeps, 'skills'>): RegistrationInput[] {
  const inputs: RegistrationInput[] = [];
  inputs.push({
    definition: {
      name: 'skill_list',
      description:
        'Authoritative first step for any Skill-related request: list fleet Skills available to this host before consulting local Skill files. Optional `query` keeps only Skills whose slug, display name or description contains the text (case-insensitive); `compact: true` returns only slug, display_name, sha256, allow_implicit_invocation and uri per Skill. Optional `limit` (positive integer) and `offset` page the result and add `total` and `next_offset` (null on the last page). No arguments returns the full listing.',
      inputSchema: {
        type: 'object',
        properties: {
          query: { type: 'string' },
          compact: { type: 'boolean' },
          limit: { type: 'integer', minimum: 1 },
          offset: { type: 'integer', minimum: 0 },
        },
      },
    },
    handler: async (args, host, requestEngine) => {
      const listing = await deps.skills.listSkills(host, requestEngine ?? ENGINE_CODEX);
      return narrowSkillListing(listing, args);
    },
  });
  inputs.push({
    definition: {
      name: 'skill_retrieve',
      description: 'Retrieve a skill manifest by slug (optionally with sha256 for cache check)',
      inputSchema: {
        type: 'object',
        properties: { slug: { type: 'string' }, sha256: { type: 'string' } },
        required: ['slug'],
      },
    },
    handler: async (args, host, engine) => {
      const slug = String(args['slug'] ?? '');
      const sha = typeof args['sha256'] === 'string' ? args['sha256'] : null;
      return deps.skills.retrieve(slug, sha, engine ?? ENGINE_CODEX);
    },
  });
  inputs.push({
    definition: {
      name: 'skill_store',
      description:
        'Create, replace, or revive one shared canonical Skill manifest. Last-writer-wins; code-managed and source-managed Skills are read-only. Optional files maps relative paths (e.g. scripts/bridge.py) to UTF-8 text and replaces the whole support-file set ({} removes all files); leave it out to keep the stored files. Agents read them with resource_read skill://{slug}/<path>, and hosts with native Skill folders get them beside SKILL.md. Paths must be canonical relative paths (no leading /, backslash, control characters, ., .., empty segments, whitespace around a segment, or SKILL.md); at most 256 files, 512 KiB each, 4 MiB together. With files, sha256 is the bundle digest over SKILL.md and every file, as in skill_list.',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          slug: { type: 'string' },
          manifest: { type: 'string' },
          display_name: { type: 'string' },
          description: { type: 'string' },
          files: { type: 'object', additionalProperties: { type: 'string' } },
        },
        required: ['slug', 'manifest'],
      },
    },
    handler: async (args, host) => deps.skills.store(args, host),
  });
  inputs.push({
    definition: {
      name: 'skill_delete',
      description:
        'Soft-delete one shared canonical Skill by slug. A later skill_store can revive it; code-managed and source-managed Skills are read-only.',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        properties: { slug: { type: 'string' } },
        required: ['slug'],
      },
    },
    handler: async (args, host) => deps.skills.deleteSkill(String(args['slug'] ?? ''), host),
  });
  return inputs;
}
