import type { RegistrationInput } from './shared.js';
import type { ToolDeps } from '../mcp-tools.js';

/** Fleet-wide shared memory: `shared_memory_*`. */
export function sharedMemoryTools(deps: Pick<ToolDeps, 'sharedMemories'>): RegistrationInput[] {
  const inputs: RegistrationInput[] = [];
  // Fleet-wide shared memory. Unlike memory_* (host-scoped) and project_memory_*
  // (project-scoped), these documents are visible to every host and both
  // engines. `shared_memory_list` is the discovery entry point — it needs no
  // query, so a fresh agent can see what the fleet knows before guessing search
  // terms.
  if (deps.sharedMemories) {
    const shared = deps.sharedMemories;
    inputs.push({
      definition: {
        name: 'shared_memory_list',
        description:
          'THE place to look up what this fleet knows: hosts, conventions, runbooks, past decisions. Lists every shared document — no query or arguments needed, so call it first when you are asked about something you do not already know, BEFORE searching the filesystem. Returns slug, title, summary, tags, size and a preview. Visible from every host and every engine, unlike memory_*.',
        inputSchema: {
          type: 'object',
          properties: {
            tags: { type: 'array', items: { type: 'string' } },
            prefix: { type: 'string' },
            limit: { type: 'integer' },
            offset: { type: 'integer' },
            include_content: { type: 'boolean' },
          },
        },
      },
      handler: async (args) => shared.list(args),
    });
    inputs.push({
      definition: {
        name: 'shared_memory_search',
        description:
          'Search everything this fleet has written down — runbooks, host facts, architecture notes, past decisions — across every host. Use this, not memory_search, to look something up. Returns ranked passages with their heading and chunk number; pass mode="documents" for one entry per document. If it returns nothing, try shared_memory_list to see what exists.',
        inputSchema: {
          type: 'object',
          properties: {
            query: { type: 'string' },
            tags: { type: 'array', items: { type: 'string' } },
            mode: { type: 'string', enum: ['chunks', 'documents'] },
            limit: { type: 'integer' },
          },
          required: ['query'],
        },
      },
      handler: async (args) => shared.search(args),
    });
    inputs.push({
      definition: {
        name: 'shared_memory_read',
        description:
          'Read a shared memory document by slug, after finding it with shared_memory_list or shared_memory_search. Returns a bounded window (max_chars, default 32000). For inspection, use chunk/from_chunk/to_chunk as needed. Before a whole-document replacement, start at offset 0 without chunk selectors, follow next_offset until truncated is false, and require the same memory.sha256 on every window.',
        inputSchema: {
          type: 'object',
          properties: {
            slug: { type: 'string' },
            chunk: { type: 'integer' },
            from_chunk: { type: 'integer' },
            to_chunk: { type: 'integer' },
            offset: { type: 'integer' },
            max_chars: { type: 'integer' },
          },
          required: ['slug'],
        },
      },
      handler: async (args) => shared.read(args),
    });
    inputs.push({
      definition: {
        name: 'shared_memory_write',
        description:
          'Record something the whole fleet should know, in a document every host and all four engines can find. Use this instead of writing a local notes file. Writing an EXISTING slug replaces its ENTIRE body. Never replace from a search excerpt, preview, chunk, or partial read. First reconstruct the complete body with shared_memory_read from offset 0 through every next_offset, require one stable memory.sha256, preserve unaffected content, and pass that digest as expected_sha256. On conflict or a changed page digest, restart the full read and reapply the correction. To add new material to an accurate document, prefer shared_memory_append. Search before creating a near-duplicate slug. Up to 1 MiB.',
        inputSchema: {
          type: 'object',
          properties: {
            slug: { type: 'string' },
            content: { type: 'string' },
            title: { type: 'string' },
            summary: { type: 'string' },
            tags: { type: 'array', items: { type: 'string' } },
            metadata: { type: 'object' },
            expected_sha256: { type: 'string' },
          },
          required: ['slug', 'content'],
        },
      },
      handler: async (args, host, engine) => shared.write(args, host, engine ?? null),
    });
    inputs.push({
      definition: {
        name: 'shared_memory_replace',
        description:
          'Correct one fact in a shared memory document, or change its title, summary or tags, without re-sending its body. Replaces exactly one occurrence of old_text with new_text (may be empty to delete the text) on the server. Fails when old_text occurs zero times or more than once, so include enough surrounding text to be unique. old_text and new_text go together; leave both out to change only labels. Optional title, summary and tags replace those labels in the same revision (tags replace the whole list, [] clears it; an empty title or summary is ignored); labels you leave out and metadata are kept. Pass at least the text pair or one label. expected_sha256 is required: pass the memory.sha256 from shared_memory_read; a changed body is a conflict, so re-read and retry. The digest covers the body only, so a label-only change keeps memory.sha256 and does not detect another label change. Same size limit and revision history as shared_memory_write. For a larger rewrite use shared_memory_write; to add material use shared_memory_append.',
        inputSchema: {
          type: 'object',
          properties: {
            slug: { type: 'string' },
            old_text: { type: 'string' },
            new_text: { type: 'string', minLength: 0 },
            title: { type: 'string' },
            summary: { type: 'string' },
            tags: { type: 'array', items: { type: 'string' } },
            expected_sha256: { type: 'string' },
          },
          required: ['slug', 'expected_sha256'],
        },
      },
      handler: async (args, host, engine) => shared.replace(args, host, engine ?? null),
    });
    inputs.push({
      definition: {
        name: 'shared_memory_append',
        description:
          'Append to a shared memory document, creating it when absent. Safe for concurrent writers, unlike read-modify-write with shared_memory_write.',
        inputSchema: {
          type: 'object',
          properties: {
            slug: { type: 'string' },
            content: { type: 'string' },
            heading: { type: 'string' },
            separator: { type: 'string' },
            title: { type: 'string' },
            summary: { type: 'string' },
            tags: { type: 'array', items: { type: 'string' } },
            metadata: { type: 'object' },
          },
          required: ['slug', 'content'],
        },
      },
      handler: async (args, host, engine) => shared.append(args, host, engine ?? null),
    });
    inputs.push({
      definition: {
        name: 'shared_memory_delete',
        description:
          'Retire a shared memory document only when the whole record is invalid, superseded, or replaced by another record — not merely because one fact inside it is stale. Deleting is part of curating the corpus: a document that states something untrue is worse than no document, because the next agent cannot tell it is stale. Soft delete — the slug stays reserved and a later write revives it, so this is recoverable.',
        inputSchema: {
          type: 'object',
          properties: { slug: { type: 'string' } },
          required: ['slug'],
        },
      },
      handler: async (args, host, engine) => shared.delete(args, host, engine ?? null),
    });
  }
  return inputs;
}
