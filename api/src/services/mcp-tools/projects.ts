import { MEMORY_MAX_CONTENT } from '../memory-validation.js';
import { PROJECT_FEEDBACK_STATUSES, PROJECT_FEEDBACK_TYPES } from '../project-feedback-types.js';
import type { RegistrationInput } from './shared.js';
import type { ToolDeps } from '../mcp-tools.js';

/** Shared projects: `project_*` outside the board and the changelog. */
export function projectTools(deps: Pick<ToolDeps, 'projects' | 'boardUsage'>): RegistrationInput[] {
  // project_todo_* is counted with the 1.0 board tools: its removal waits on the same log (design D7).
  const count = (tool: string, host: { id: number }) => deps.boardUsage?.record(tool, host.id);
  const inputs: RegistrationInput[] = [];
  inputs.push({
    definition: {
      name: 'project_list',
      description:
        'List shared projects available to this host. Archived projects are left out unless include_archived is set. Each record is compact (slug, title, name, description, seq and timestamps, plus about_bytes); the full `about` document is left out because one project can hold tens of kilobytes. Read it with project_summary, or pass include_about to embed it here.',
      inputSchema: {
        type: 'object',
        properties: { include_archived: { type: 'boolean' }, include_about: { type: 'boolean' } },
        additionalProperties: false,
      },
    },
    handler: async (args) =>
      deps.projects.listProjects({ ...args, include_about: args['include_about'] ?? false }),
  });
  inputs.push({
    definition: {
      name: 'project_bootstrap',
      description:
        'Read shared project bootstrap context. Inlines whole file bodies and can be very large — prefer project_summary.',
      inputSchema: {
        type: 'object',
        properties: { slug: { type: 'string' } },
        additionalProperties: false,
        required: ['slug'],
      },
    },
    handler: async (args) => deps.projects.bootstrap(String(args['slug'] ?? '')),
  });
  inputs.push({
    definition: {
      name: 'project_summary',
      description:
        'Read a project: what it is, what it holds, what is open on its board, and what you hold. File metadata only, note and event previews only — this is the call to make first, and the one that stays cheap on a project with real artifacts.',
      inputSchema: {
        type: 'object',
        properties: {
          slug: { type: 'string' },
          worktree_path: { type: 'string' },
          username: { type: 'string' },
          engine: { type: 'string' },
        },
        additionalProperties: false,
        required: ['slug'],
      },
    },
    handler: async (args, host) => deps.projects.summary(String(args['slug'] ?? ''), args, host),
  });
  inputs.push({
    definition: {
      name: 'project_files',
      description:
        'List a project\'s files as metadata only (stored_name, size_bytes, mime_type, sha256). Read one body with project_file_read.',
      inputSchema: {
        type: 'object',
        properties: { slug: { type: 'string' } },
        additionalProperties: false,
        required: ['slug'],
      },
    },
    handler: async (args) => deps.projects.listFileSummaries(String(args['slug'] ?? '')),
  });
  inputs.push({
    definition: {
      name: 'project_notes',
      description: 'List a project\'s notes',
      inputSchema: {
        type: 'object',
        properties: { slug: { type: 'string' } },
        additionalProperties: false,
        required: ['slug'],
      },
    },
    handler: async (args) => deps.projects.listNotes(String(args['slug'] ?? '')),
  });
  inputs.push({
    definition: {
      name: 'project_feedback_list',
      description: 'List a project\'s feedback items',
      inputSchema: {
        type: 'object',
        properties: { slug: { type: 'string' } },
        additionalProperties: false,
        required: ['slug'],
      },
    },
    handler: async (args) => deps.projects.listFeedback(String(args['slug'] ?? '')),
  });
  inputs.push({
    definition: {
      name: 'project_detail',
      description:
        'Read full shared project state, including every file body. Can be very large — prefer project_summary.',
      inputSchema: {
        type: 'object',
        properties: { slug: { type: 'string' } },
        additionalProperties: false,
        required: ['slug'],
      },
    },
    handler: async (args) => deps.projects.projectDetail(String(args['slug'] ?? '')),
  });
  inputs.push({
    definition: {
      name: 'project_changes',
      description:
        'List project changes since a sequence number. Pass payloads:"preview" to trim note and card bodies to a preview.',
      inputSchema: {
        type: 'object',
        properties: {
          slug: { type: 'string' },
          since: { type: 'integer' },
          // The bootstrap doctrine says "changes since the stored latest_seq",
          // which reads as `since_seq` often enough that agents passed it — and
          // got the whole log back, because an undeclared argument was simply
          // dropped. Accepting it is cheaper than being right about the name.
          since_seq: { type: 'integer' },
          payloads: { type: 'string', enum: ['full', 'preview'] },
        },
        additionalProperties: false,
        required: ['slug'],
      },
    },
    handler: async (args) =>
      deps.projects.listChanges(
        String(args['slug'] ?? ''),
        Number(args['since'] ?? args['since_seq'] ?? 0),
        args,
      ),
  });
  inputs.push({
    definition: {
      name: 'project_create',
      description:
        'Create a shared project. board_template picks its board — "software" (plan/code/review/verify, the default) or "migration" (discovery/plan/cutover/verify), both free boards; or "evidence", the strict workflow with solution, verifications, production release, acceptance and QA per card version.',
      inputSchema: {
        type: 'object',
        properties: {
          slug: { type: 'string' },
          about: { type: 'object' },
          roster_markdown: { type: 'string' },
          board_template: { type: 'string' },
          project: { type: 'string' },
          agents_markdown: { type: 'string' },
        },
        additionalProperties: false,
        required: ['slug'],
      },
    },
    handler: async (args, host) => deps.projects.createProject(args, host),
  });
  inputs.push({
    definition: {
      name: 'project_update',
      description:
        "Update a project's about block or roster. About is merged into what is there by default, so bumping status or last_verified does not mean restating the whole object; pass replace:true to overwrite it wholesale.",
      inputSchema: {
        type: 'object',
        properties: {
          slug: { type: 'string' },
          about: { type: 'object' },
          replace: { type: 'boolean' },
          roster_markdown: { type: 'string' },
        },
        additionalProperties: false,
        required: ['slug'],
      },
    },
    handler: async (args, host) => deps.projects.updateProject(String(args['slug'] ?? ''), args, host),
  });
  inputs.push({
    definition: {
      name: 'project_archive',
      description:
        'Close a project. It drops out of project_list and the resource catalogue but stays readable and writable by slug, and project_unarchive reopens it. Use this when work is finished; project deletion is an operator action in the console.',
      inputSchema: {
        type: 'object',
        properties: { slug: { type: 'string' }, reason: { type: 'string' } },
        additionalProperties: false,
        required: ['slug'],
      },
    },
    handler: async (args, host) => deps.projects.archiveProject(String(args['slug'] ?? ''), args, host),
  });
  inputs.push({
    definition: {
      name: 'project_unarchive',
      description: 'Reopen an archived project',
      inputSchema: {
        type: 'object',
        properties: { slug: { type: 'string' } },
        additionalProperties: false,
        required: ['slug'],
      },
    },
    handler: async (args, host) => deps.projects.unarchiveProject(String(args['slug'] ?? ''), host),
  });
  inputs.push({
    definition: {
      name: 'project_note_delete',
      description: 'Delete a project note by numeric id',
      inputSchema: {
        type: 'object',
        properties: { slug: { type: 'string' }, id: { type: 'integer' } },
        additionalProperties: false,
        required: ['slug', 'id'],
      },
    },
    handler: async (args, host) =>
      deps.projects.deleteNote(String(args['slug'] ?? ''), Number(args['id']), host),
  });
  inputs.push({
    definition: {
      name: 'project_feedback_update',
      description:
        'Triage a feedback item: move its status through open, acknowledged, resolved or dismissed, or correct its type, title or body.',
      inputSchema: {
        type: 'object',
        properties: {
          slug: { type: 'string' },
          id: { type: 'integer' },
          status: { type: 'string', enum: [...PROJECT_FEEDBACK_STATUSES] },
          type: { type: 'string', enum: [...PROJECT_FEEDBACK_TYPES] },
          title: { type: 'string' },
          body: { type: 'string' },
        },
        additionalProperties: false,
        required: ['slug', 'id'],
      },
    },
    handler: async (args, host) =>
      deps.projects.updateFeedback(String(args['slug'] ?? ''), Number(args['id']), args, host),
  });
  inputs.push({
    definition: {
      name: 'project_note_upsert',
      description: 'Create or update a project note (update when id is provided, create otherwise)',
      inputSchema: {
        type: 'object',
        properties: {
          slug: { type: 'string' },
          id: { type: 'integer' },
          header: { type: 'string' },
          body: { type: 'string' },
        },
        additionalProperties: false,
        required: ['slug', 'header', 'body'],
      },
    },
    handler: async (args, host) => {
      const idRaw = args['id'];
      const noteId =
        idRaw === null || idRaw === undefined || idRaw === '' ? null : Number(idRaw);
      return deps.projects.upsertNote(String(args['slug'] ?? ''), noteId, args, host);
    },
  });
  inputs.push({
    definition: {
      name: 'project_todo_create',
      description: 'Create a project todo item',
      inputSchema: {
        type: 'object',
        properties: {
          slug: { type: 'string' },
          title: { type: 'string' },
          detail: { type: 'string' },
        },
        additionalProperties: false,
        required: ['slug', 'title'],
      },
    },
    handler: async (args, host) => {
      count('project_todo_create', host);
      return deps.projects.createTodo(String(args['slug'] ?? ''), args, host);
    },
  });
  inputs.push({
    definition: {
      name: 'project_todo_update',
      description: 'Update an existing project todo (title/detail)',
      inputSchema: {
        type: 'object',
        properties: {
          slug: { type: 'string' },
          id: { type: 'integer' },
          title: { type: 'string' },
          detail: { type: 'string' },
        },
        additionalProperties: false,
        required: ['slug', 'id', 'title'],
      },
    },
    handler: async (args, host) => {
      count('project_todo_update', host);
      return deps.projects.updateTodo(String(args['slug'] ?? ''), Number(args['id']), args, host);
    },
  });
  inputs.push({
    definition: {
      name: 'project_todo_done',
      description: 'Mark a project todo as done',
      inputSchema: {
        type: 'object',
        properties: {
          slug: { type: 'string' },
          id: { type: 'integer' },
        },
        additionalProperties: false,
        required: ['slug', 'id'],
      },
    },
    handler: async (args, host) => {
      count('project_todo_done', host);
      return deps.projects.setTodoDone(String(args['slug'] ?? ''), Number(args['id']), true, host);
    },
  });
  inputs.push({
    definition: {
      name: 'project_todo_undone',
      description: 'Reopen a project todo (clear the done flag)',
      inputSchema: {
        type: 'object',
        properties: {
          slug: { type: 'string' },
          id: { type: 'integer' },
        },
        additionalProperties: false,
        required: ['slug', 'id'],
      },
    },
    handler: async (args, host) => {
      count('project_todo_undone', host);
      return deps.projects.setTodoDone(String(args['slug'] ?? ''), Number(args['id']), false, host);
    },
  });
  inputs.push({
    definition: {
      name: 'project_feedback_create',
      description: 'Create a project feedback entry for later triage',
      inputSchema: {
        type: 'object',
        properties: {
          slug: { type: 'string' },
          type: { type: 'string', enum: PROJECT_FEEDBACK_TYPES },
          title: { type: 'string' },
          body: { type: 'string' },
        },
        additionalProperties: false,
        required: ['slug', 'type', 'title', 'body'],
      },
    },
    handler: async (args, host) => deps.projects.createFeedback(String(args['slug'] ?? ''), args, host),
  });
  inputs.push({
    definition: {
      name: 'project_file_read',
      description:
        'Read a single project file by stored_name or numeric id (returns the full file row including content)',
      inputSchema: {
        type: 'object',
        properties: {
          slug: { type: 'string' },
          stored_name: { type: 'string' },
          id: { type: 'integer' },
          offset: { type: 'integer' },
          limit: { type: 'integer' },
        },
        additionalProperties: false,
        required: ['slug'],
      },
    },
    handler: async (args) => {
      const slug = String(args['slug'] ?? '');
      const storedNameRaw = args['stored_name'];
      const idRaw = args['id'];
      const storedName =
        typeof storedNameRaw === 'string' && storedNameRaw.trim() !== '' ? storedNameRaw : null;
      const idNum =
        typeof idRaw === 'number'
          ? idRaw
          : typeof idRaw === 'string' && idRaw.trim() !== ''
            ? Number(idRaw)
            : null;
      return deps.projects.readFile(
        slug,
        {
          storedName,
          id: idNum !== null && Number.isFinite(idNum) ? idNum : null,
          offset: args['offset'] === undefined ? null : Number(args['offset']),
          limit: args['limit'] === undefined ? null : Number(args['limit']),
        },
      );
    },
  });
  inputs.push({
    definition: {
      name: 'project_file_upsert',
      description:
        'Create or replace a project file by stored_name. Content is required; an empty string represents zero bytes when encoding is base64. Description and mime_type are optional. ' +
        'For a binary artifact — a PDF, an archive, a screenshot — base64-encode it and pass encoding:"base64"; ' +
        'size_bytes and content_sha256 are then computed over the decoded bytes. Files cap at 4 MiB decoded. ' +
        'To upload a file that already exists on this machine, prefer the shell command `cxx project file put SLUG FILE [--stored-name NAME] [--description TEXT] [--mime-type TYPE]` (cxx 0.9.149+; also cdx/clx/cgx/ckx): it reads the file from disk, so its bytes never pass through your context, and prints only name, size and SHA-256.',
      inputSchema: {
        type: 'object',
        properties: {
          slug: { type: 'string' },
          stored_name: { type: 'string' },
          content: { type: 'string' },
          description: { type: 'string' },
          mime_type: { type: 'string' },
          encoding: { type: 'string', enum: ['utf8', 'base64'] },
        },
        additionalProperties: false,
        required: ['slug', 'stored_name', 'content'],
      },
    },
    handler: async (args, host) => deps.projects.upsertFile(String(args['slug'] ?? ''), args, host),
  });
  inputs.push({
    definition: {
      name: 'project_file_delete',
      description: 'Delete a project file by numeric id',
      inputSchema: {
        type: 'object',
        properties: {
          slug: { type: 'string' },
          id: { type: 'integer' },
        },
        additionalProperties: false,
        required: ['slug', 'id'],
      },
    },
    handler: async (args, host) =>
      deps.projects.deleteFile(String(args['slug'] ?? ''), Number(args['id'] ?? 0), host),
  });
  inputs.push({
    definition: {
      name: 'project_memory_list',
      description:
        'List all durable memories bound to a project (visible from every host, across sessions). Returns keys, tags, and truncated previews; set include_content=true for full content. Use this to enumerate project memory without guessing search terms.',
      inputSchema: {
        type: 'object',
        properties: {
          slug: { type: 'string' },
          include_content: { type: 'boolean' },
          limit: { type: 'integer' },
        },
        additionalProperties: false,
        required: ['slug'],
      },
    },
    handler: async (args) => deps.projects.listMemories(String(args['slug'] ?? ''), args),
  });
  inputs.push({
    definition: {
      name: 'project_memory_get',
      description: 'Read one project memory by key (returns full content, tags, metadata, and memory.sha256 for an exact replacement)',
      inputSchema: {
        type: 'object',
        properties: {
          slug: { type: 'string' },
          key: { type: 'string' },
        },
        additionalProperties: false,
        required: ['slug', 'key'],
      },
    },
    handler: async (args) =>
      deps.projects.getMemory(String(args['slug'] ?? ''), String(args['key'] ?? '')),
  });
  inputs.push({
    definition: {
      name: 'project_memory_upsert',
      description:
        'Create or update a durable project memory by key (add + update). Use project_memory_replace for an exact single-text correction on the same key. Idempotent: returns status created, updated, or unchanged.',
      inputSchema: {
        type: 'object',
        properties: {
          slug: { type: 'string' },
          key: { type: 'string' },
          content: { type: 'string' },
          tags: { type: 'array', items: { type: 'string' } },
          metadata: { type: 'object' },
          id: { type: 'string' },
          memory_id: { type: 'string' },
          text: { type: 'string' },
        },
        additionalProperties: false,
        required: ['slug', 'key', 'content'],
      },
    },
    handler: async (args, host) => deps.projects.upsertMemory(String(args['slug'] ?? ''), args, host),
  });
  inputs.push({
    definition: {
      name: 'project_memory_replace',
      description: 'Correct one fact within an existing project memory. Replaces exactly one occurrence of old_text with new_text (may be empty). Pass expected_sha256 from project_memory_get; a changed body is a conflict, so re-read before retrying. Tags and metadata are preserved. Returns the new digest and status without the memory body.',
      inputSchema: {
        type: 'object',
        properties: {
          slug: { type: 'string' },
          key: { type: 'string' },
          old_text: { type: 'string', minLength: 1, maxLength: MEMORY_MAX_CONTENT },
          new_text: { type: 'string', minLength: 0, maxLength: MEMORY_MAX_CONTENT },
          expected_sha256: { type: 'string', pattern: '^[0-9a-fA-F]{64}$' },
        },
        additionalProperties: false,
        required: ['slug', 'key', 'old_text', 'new_text', 'expected_sha256'],
      },
    },
    handler: async (args, host) => deps.projects.replaceMemory(String(args['slug'] ?? ''), args, host),
  });
  inputs.push({
    definition: {
      name: 'project_memory_delete',
      description:
        'Retire a project memory whose fact is superseded or was proven wrong. Deleting is part of curating a workstream: a stale fact the next agent cannot identify as stale is worse than a missing one. To correct a fact that still belongs, use project_memory_replace on the same key.',
      inputSchema: {
        type: 'object',
        properties: {
          slug: { type: 'string' },
          key: { type: 'string' },
        },
        additionalProperties: false,
        required: ['slug', 'key'],
      },
    },
    handler: async (args, host) =>
      deps.projects.deleteMemory(String(args['slug'] ?? ''), String(args['key'] ?? ''), host),
  });
  inputs.push({
    definition: {
      name: 'project_memory_search',
      description:
        "Search a project's memories by full-text query and optional tags. Omit query to list the most recently updated memories.",
      inputSchema: {
        type: 'object',
        properties: {
          slug: { type: 'string' },
          query: { type: 'string' },
          tags: { type: 'array', items: { type: 'string' } },
          limit: { type: 'integer' },
          q: { type: 'string' },
        },
        // `query` is deliberately NOT required: validateAgainstSchema rejects '',
        // which is exactly what makes memory_search unable to enumerate and forces
        // callers to guess search terms. Omitting query here degrades to a
        // recency-ordered listing instead.
        additionalProperties: false,
        required: ['slug'],
      },
    },
    handler: async (args) => deps.projects.searchMemories(String(args['slug'] ?? ''), args),
  });
  return inputs;
}
