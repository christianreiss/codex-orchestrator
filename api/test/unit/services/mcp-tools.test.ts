import { ConflictError } from '../../../src/http/errors.js';
import { beforeEach, describe, it, expect } from 'vitest';
import { McpToolsRegistry, wrapContent } from '../../../src/services/mcp-tools.js';
import type { McpMemoriesService } from '../../../src/services/mcp-memories.js';
import type { HostProjectsService } from '../../../src/services/host-projects.js';
import type { HostSkillsService } from '../../../src/services/host-skills.js';
import type { McpFsTools } from '../../../src/services/mcp-fs.js';
import type { McpResourcesService } from '../../../src/services/mcp-resources.js';
import type { SharedMemoriesService } from '../../../src/services/shared-memories.js';
import type { SecretsService } from '../../../src/services/secrets.js';
import type { AgentTransfersService } from '../../../src/services/agent-transfers.js';
import type { GitDirectorService } from '../../../src/services/git-director.js';
import type { FeedbackService } from '../../../src/services/feedback.js';
import type { Host } from '../../../src/db/schema.js';
import { secrets as secretsTable, versions } from '../../../src/db/schema.js';
import { SecretsService as RealSecretsService, SECRETS_ENABLED_FLAG } from '../../../src/services/secrets.js';
import { encrypt } from '../../../src/security/secret-box.js';
import { createDbFake } from '../../helpers/db-fake.js';
import { testKeyring } from '../../helpers/test-keyring.js';

const stubMemories = {
  store: async (args: Record<string, unknown>) => ({ status: 'created', id: args['id'] ?? 'k', memory: null }),
  retrieve: async (args: Record<string, unknown>) => ({ status: 'found', id: args['id'], memory: { content: 'x' } }),
  search: async () => ({ status: 'ok', matches: [] }),
  delete: async (args: Record<string, unknown>) => ({ status: 'deleted', id: args['id'] }),
} as unknown as McpMemoriesService;

interface UpsertNoteCall {
  slug: string;
  id: number | null;
  args: Record<string, unknown>;
}

interface TodoUpdateCall {
  slug: string;
  id: number;
  args?: Record<string, unknown>;
}

interface TodoDoneCall {
  slug: string;
  id: number;
  done: boolean;
}

interface MemoryCall {
  slug: string;
  payload: Record<string, unknown>;
}

const projectListCalls: Record<string, unknown>[] = [];
const upsertNoteCalls: UpsertNoteCall[] = [];
const todoUpdateCalls: TodoUpdateCall[] = [];
const todoDoneCalls: TodoDoneCall[] = [];
const memoryListCalls: MemoryCall[] = [];
const memorySearchCalls: MemoryCall[] = [];
const skillStoreCalls: Array<{ payload: Record<string, unknown>; host: Host }> = [];
const skillDeleteCalls: Array<{ slug: string; host: Host }> = [];

const stubProjects = {
  listProjects: async (_host: Host, args: Record<string, unknown> = {}) => {
    projectListCalls.push(args);
    return { projects: [] };
  },
  bootstrap: async (slug: string) => ({ project: slug }),
  projectDetail: async (slug: string) => ({ project: { slug } }),
  listChanges: async (slug: string) => ({ project: slug, changes: [] }),
  createProject: async () => ({ project: { slug: 'x' } }),
  upsertNote: async (slug: string, id: number | null, args: Record<string, unknown>) => {
    upsertNoteCalls.push({ slug, id, args });
    return { project: slug, note: { id: id ?? 99, header: args['header'] ?? '', body: args['body'] ?? '' } };
  },
  createTodo: async () => ({ todo: {} }),
  updateTodo: async (slug: string, id: number, args: Record<string, unknown>) => {
    todoUpdateCalls.push({ slug, id, args });
    return { project: slug, todo: { id, title: args['title'] ?? '', detail: args['detail'] ?? '' } };
  },
  setTodoDone: async (slug: string, id: number, done: boolean) => {
    todoDoneCalls.push({ slug, id, done });
    return { project: slug, todo: { id, done } };
  },
  createFeedback: async () => ({ feedback: {} }),
  listFiles: async (slug: string) => ({ project: slug, files: [] }),
  readFile: async (slug: string, locator: { storedName?: string | null; id?: number | null }) => ({
    project: slug,
    file: {
      id: 1,
      project_id: 1,
      stored_name: locator.storedName ?? 'file.txt',
      description: null,
      content: 'hello-world',
      content_sha256: 'sha',
      mime_type: 'text/plain',
      size_bytes: 11,
      source_host_id: null,
      created_at: null,
      updated_at: null,
    },
  }),
  upsertFile: async (slug: string, payload: Record<string, unknown>) => ({
    project: slug,
    file: { id: 1, stored_name: payload['stored_name'] ?? 'a.txt', content: payload['content'] ?? '' },
  }),
  deleteFile: async (slug: string, id: number) => ({ project: slug, deleted: id }),
  listMemories: async (slug: string, payload: Record<string, unknown>) => {
    memoryListCalls.push({ slug, payload });
    return { project: slug, count: 0, truncated: false, memories: [] };
  },
  getMemory: async (slug: string, key: string) => ({ project: slug, status: 'found', id: key, memory: null }),
  upsertMemory: async (slug: string, payload: Record<string, unknown>) => ({
    project: slug,
    status: 'created',
    id: payload['key'],
    memory: null,
  }),
  replaceMemory: async (slug: string, args: Record<string, unknown>) => ({
    project: slug, id: args['key'], status: 'updated', replacements: 1, sha256: 'a'.repeat(64),
  }),
  deleteMemory: async (slug: string, key: string) => ({ project: slug, status: 'deleted', id: key }),
  searchMemories: async (slug: string, payload: Record<string, unknown>) => {
    memorySearchCalls.push({ slug, payload });
    return { project: slug, query: payload['query'] ?? '', count: 0, degraded: false, matches: [] };
  },
} as unknown as HostProjectsService;

const stubSkills = {
  listSkills: async () => ({ engine: 'codex' as const, skills: [] }),
  retrieve: async (slug: string) => ({ slug, status: 'missing' }),
  store: async (payload: Record<string, unknown>, host: Host) => {
    skillStoreCalls.push({ payload, host });
    return { status: 'created', slug: payload['slug'] };
  },
  deleteSkill: async (slug: string, host: Host) => {
    skillDeleteCalls.push({ slug, host });
    return { status: 'deleted', slug };
  },
} as unknown as HostSkillsService;

const stubResources = {
  list: async () => [{ uri: 'skill://agentic', name: 'agentic', mimeType: 'text/markdown' }],
  read: async (uri: string) => ({ contents: [{ uri, mimeType: 'text/markdown', text: '# Skill' }] }),
  create: async (uri: string) => ({ status: 'created', uri }),
  update: async (uri: string) => ({ status: 'updated', uri }),
  delete: async (uri: string) => ({ status: 'deleted', uri }),
} as unknown as McpResourcesService;

interface SharedCall {
  method: string;
  args: Record<string, unknown>;
  engine: unknown;
}

const sharedCalls: SharedCall[] = [];
const stubSharedMemories = {
  list: async (args: Record<string, unknown>) => {
    sharedCalls.push({ method: 'list', args, engine: undefined });
    return { status: 'ok', count: 0, memories: [] };
  },
  search: async (args: Record<string, unknown>) => {
    sharedCalls.push({ method: 'search', args, engine: undefined });
    return { status: 'ok', count: 0, degraded: false, matches: [] };
  },
  read: async (args: Record<string, unknown>) => {
    sharedCalls.push({ method: 'read', args, engine: undefined });
    return { status: 'found', slug: args['slug'], content: '# doc' };
  },
  write: async (args: Record<string, unknown>, _host: Host, engine: unknown) => {
    sharedCalls.push({ method: 'write', args, engine });
    return { status: 'created', slug: args['slug'] };
  },
  append: async (args: Record<string, unknown>, _host: Host, engine: unknown) => {
    sharedCalls.push({ method: 'append', args, engine });
    return { status: 'appended', slug: args['slug'] };
  },
  replace: async (args: Record<string, unknown>, _host: Host, engine: unknown) => {
    sharedCalls.push({ method: 'replace', args, engine });
    return { status: 'updated', slug: args['slug'], replacements: 1 };
  },
  delete: async (args: Record<string, unknown>, _host: Host, engine: unknown) => {
    sharedCalls.push({ method: 'delete', args, engine });
    return { status: 'deleted', slug: args['slug'] };
  },
} as unknown as SharedMemoriesService;

const host: Host = { id: 1, fqdn: 'example.com' } as unknown as Host;

describe('oversized-result guards', () => {
  const registry = new McpToolsRegistry({ memories: stubMemories, projects: stubProjects, skills: stubSkills });

  it('project_list leaves the about documents out unless include_about is passed', async () => {
    projectListCalls.length = 0;
    await registry.dispatch('project_list', {}, host);
    await registry.dispatch('project_list', { include_about: true }, host);
    expect(projectListCalls).toEqual([{ include_about: false }, { include_about: true }]);
  });

  it('git_list advertises detail, limit and offset and forwards them', async () => {
    const calls: Record<string, unknown>[] = [];
    const withDirector = new McpToolsRegistry({
      memories: stubMemories,
      projects: stubProjects,
      skills: stubSkills,
      gitDirector: {
        getEnabled: async () => true,
        list: async (args: Record<string, unknown>) => { calls.push(args); return { clones: [], count: 0 }; },
      } as unknown as GitDirectorService,
    });
    const tool = withDirector.list().find((t) => t.name === 'git_list');
    expect(Object.keys(tool?.inputSchema['properties'] as object)).toEqual(
      expect.arrayContaining(['detail', 'limit', 'offset']),
    );
    await withDirector.dispatch('git_list', { detail: 'full', limit: 5, offset: 10 }, host);
    expect(calls.at(-1)).toMatchObject({ detail: 'full', limit: 5, offset: 10 });
  });
});

describe('Git Director caller engine', () => {
  it.each(['codex', 'claude', 'grok', 'kimi'] as const)('binds %s from dispatch, including an omitted or conflicting model argument', async (engine) => {
    const calls: Record<string, unknown>[] = [];
    const registry = new McpToolsRegistry({
      memories: stubMemories,
      projects: stubProjects,
      skills: stubSkills,
      gitDirector: {
        getEnabled: async () => true,
        register: async (args: Record<string, unknown>) => { calls.push(args); return { registered: true }; },
      } as unknown as GitDirectorService,
    });
    await registry.dispatch('git_register', { worktree_path: '/repo' }, host, 'host', engine);
    await registry.dispatch('git_register', { worktree_path: '/repo', engine: 'wrong-engine' }, host, 'host', engine);
    expect(calls).toEqual([{ worktree_path: '/repo', engine }, { worktree_path: '/repo', engine }]);
  });
});

it('advertises the feedback update text limits before a caller submits evidence', () => {
  const registry = new McpToolsRegistry({
    memories: stubMemories, projects: stubProjects, skills: stubSkills, feedback: {} as FeedbackService,
  });
  const schema = registry.list().find((tool) => tool.name === 'feedback_update')?.inputSchema;
  expect(schema).toMatchObject({ properties: {
    title: { maxLength: 255 }, component: { maxLength: 100 },
    reason: { maxLength: 1000 }, fix_ref: { maxLength: 1000 }, deployment_ref: { maxLength: 1000 },
    note: { maxLength: 32000 }, resolution: { maxLength: 32000 }, verification: { maxLength: 32000 },
  } });
});

describe('McpToolsRegistry', () => {
  const registry = new McpToolsRegistry({ memories: stubMemories, projects: stubProjects, skills: stubSkills });

  it('lists tools including the memory_* set', () => {
    const list = registry.list().map((t) => t.name);
    expect(list).toContain('memory_store');
    expect(list).toContain('memory_retrieve');
    expect(list).toContain('memory_search');
    expect(list).toContain('memory_delete');
    expect(list).toContain('skill_list');
    expect(list).toContain('project_bootstrap');
  });

  it('does not expose an engine override on skill_list', () => {
    const definition = registry.list().find((tool) => tool.name === 'skill_list');
    expect(definition?.inputSchema['properties']).toEqual({
      query: { type: 'string' },
      compact: { type: 'boolean' },
      limit: { type: 'integer', minimum: 1 },
      offset: { type: 'integer', minimum: 0 },
    });
    expect(definition?.description).toMatch(/authoritative first step/i);
    expect(definition?.description).toMatch(/before consulting local Skill files/i);
  });

  describe('skill_list narrowing', () => {
    const rows = [
      { slug: 'fleet-reflect', sha256: 'a', display_name: 'Fleet Reflect', description: 'Close out work', allow_implicit_invocation: true, uri: 'skill://fleet-reflect', managed: true, updated_at: 't' },
      { slug: 'deploy-crane', sha256: 'b', display_name: null, description: 'Deploy to PRODUCTION', allow_implicit_invocation: false, uri: 'skill://deploy-crane', managed: false, updated_at: 't' },
      { slug: 'roles', sha256: 'c', display_name: 'Role Manager', description: null, allow_implicit_invocation: true, uri: 'skill://roles', managed: true, updated_at: 't' },
    ];
    const listing = { engine: 'claude' as const, skills: rows };
    const narrowRegistry = new McpToolsRegistry({
      memories: stubMemories,
      projects: stubProjects,
      skills: { listSkills: async () => listing } as unknown as HostSkillsService,
    });
    const call = async (args: unknown) => {
      const result = await narrowRegistry.dispatch('skill_list', args, host);
      return { isError: result.isError, text: (result.content as Array<{ text?: string }>)[0]?.text ?? '' };
    };

    it('returns the unchanged listing without arguments', async () => {
      const result = await call({});
      expect(result.isError).toBe(false);
      expect(result.text).toBe(JSON.stringify(listing));
      expect((await call({ query: '  ', compact: false })).text).toBe(JSON.stringify(listing));
    });

    it('filters case-insensitively over slug, display name and description', async () => {
      const slugs = async (query: string) =>
        (JSON.parse((await call({ query })).text) as { skills: Array<{ slug: string }> }).skills.map((s) => s.slug);
      expect(await slugs('REFLECT')).toEqual(['fleet-reflect']);
      expect(await slugs('production')).toEqual(['deploy-crane']);
      expect(await slugs('role m')).toEqual(['roles']);
      expect(await slugs('nothing-matches')).toEqual([]);
    });

    it('pages with limit/offset and reports total and next_offset', async () => {
      const first = JSON.parse((await call({ limit: 2, compact: true })).text);
      expect(first.skills.map((s: { slug: string }) => s.slug)).toEqual(['fleet-reflect', 'deploy-crane']);
      expect(first).toMatchObject({ total: 3, next_offset: 2 });
      const last = JSON.parse((await call({ limit: 2, offset: 2 })).text);
      expect(last.skills.map((s: { slug: string }) => s.slug)).toEqual(['roles']);
      expect(last).toMatchObject({ total: 3, next_offset: null });
      expect((await call({ limit: 0 })).isError).toBe(true);
    });

    it('compact keeps only the five identifying fields', async () => {
      const parsed = JSON.parse((await call({ compact: true, query: 'deploy' })).text);
      expect(parsed).toEqual({
        engine: 'claude',
        skills: [
          { slug: 'deploy-crane', display_name: null, sha256: 'b', allow_implicit_invocation: false, uri: 'skill://deploy-crane' },
        ],
      });
    });

    it('rejects arguments of the wrong type', async () => {
      expect((await call({ query: 7 })).isError).toBe(true);
      expect((await call({ compact: 'yes' })).isError).toBe(true);
    });
  });

  it('registers and dispatches the host Skill mutation tools', async () => {
    const tools = registry.list();
    const store = tools.find((tool) => tool.name === 'skill_store');
    const remove = tools.find((tool) => tool.name === 'skill_delete');
    expect(store?.inputSchema).toMatchObject({
      properties: {
        slug: { type: 'string' },
        manifest: { type: 'string' },
        display_name: { type: 'string' },
        description: { type: 'string' },
        files: { type: 'object', additionalProperties: { type: 'string' } },
      },
      required: ['slug', 'manifest'],
    });
    expect(store?.description).toMatch(/skill:\/\/\{slug\}\/<path>/);
    expect(remove?.inputSchema).toMatchObject({
      properties: { slug: { type: 'string' } },
      required: ['slug'],
    });
    expect(store?.inputSchema['properties']).not.toHaveProperty('engine');
    expect(remove?.inputSchema['properties']).not.toHaveProperty('engine');

    const payload = {
      slug: 'release-check',
      manifest: '---\nname: release-check\ndescription: Check\n---\n\nCheck\n',
      display_name: 'Release Check',
    };
    await expect(registry.dispatch('skill_store', payload, host, 'host', 'claude')).resolves.toMatchObject({
      isError: false,
    });
    expect(skillStoreCalls.at(-1)).toEqual({ payload, host });

    await expect(
      registry.dispatch('skill_delete', 'release-check' as unknown as Record<string, unknown>, host),
    ).resolves.toMatchObject({ isError: false });
    expect(skillDeleteCalls.at(-1)).toEqual({ slug: 'release-check', host });
  });

  it('requires the complete Skill mutation payload', async () => {
    await expect(registry.dispatch('skill_store', { slug: 'release-check' }, host)).resolves.toMatchObject({
      isError: true,
    });
    await expect(registry.dispatch('skill_delete', {}, host)).resolves.toMatchObject({
      isError: true,
    });
  });

  it('rejects malformed or extra Skill mutation fields before dispatch', async () => {
    const beforeStore = skillStoreCalls.length;
    const beforeDelete = skillDeleteCalls.length;

    await expect(
      registry.dispatch('skill_store', { slug: 'bad', manifest: { body: 'no' } }, host),
    ).resolves.toMatchObject({ isError: true });
    await expect(
      registry.dispatch('skill_store', { slug: 'bad', manifest: 'Body', display_name: 7 }, host),
    ).resolves.toMatchObject({ isError: true });
    await expect(
      registry.dispatch('skill_store', { slug: 'bad', manifest: 'Body', engine: 'codex' }, host),
    ).resolves.toMatchObject({ isError: true });
    await expect(
      registry.dispatch('skill_delete', { slug: ['bad'] }, host),
    ).resolves.toMatchObject({ isError: true });

    expect(skillStoreCalls).toHaveLength(beforeStore);
    expect(skillDeleteCalls).toHaveLength(beforeDelete);
  });

  it('registers the project_file_* CRUD tools (listing is project_files)', () => {
    const list = registry.list().map((t) => t.name);
    expect(list).not.toContain('project_file_list'); // retired: project_files lists metadata, project_file_read reads a body
    expect(list).toContain('project_file_read');
    expect(list).toContain('project_file_upsert');
    expect(list).toContain('project_file_delete');
  });

  it('points project_file_upsert at the path-based CLI upload for local files', () => {
    // Inline content puts every byte through model context; agents only find
    // the CLI alternative if the tool they are about to call names it.
    const upsert = registry.list().find((tool) => tool.name === 'project_file_upsert');
    expect(upsert?.description).toMatch(/cxx project file put SLUG FILE/);
    expect(upsert?.description).toMatch(/cxx 0\.9\.149\+/);
    expect(upsert?.description).toMatch(/never pass through your context/);
  });

  it('omits the shared_memory_* tools when no shared memory service is wired', () => {
    const list = registry.list().map((t) => t.name);
    expect(list).not.toContain('shared_memory_list');
    expect(registry.has('shared_memory_list')).toBe(false);
  });

  it('omits the secret_* tools when no secrets service is wired', () => {
    // A registry built for a narrower surface must not be able to hand out
    // credentials — absent, not merely refused.
    const list = registry.list().map((t) => t.name);
    for (const name of ['secret_list', 'secret_search', 'secret_get', 'secret_store', 'secret_delete']) {
      expect(list).not.toContain(name);
      expect(registry.has(name)).toBe(false);
    }
  });

  it('registers the project_memory_* CRUD tools', () => {
    const list = registry.list().map((t) => t.name);
    expect(list).toContain('project_memory_list');
    expect(list).toContain('project_memory_get');
    expect(list).toContain('project_memory_upsert');
    expect(list).toContain('project_memory_delete');
    expect(list).toContain('project_memory_search');
  });

  // The reason project_memory_* exists at all. memory_search marks `query`
  // required, and validateAgainstSchema rejects '', so host memories cannot be
  // enumerated over MCP -- a fresh agent can only guess search terms. Project
  // memory must never inherit that.
  it('lets project_memory_search run without a query so memories stay enumerable', async () => {
    const search = registry.list().find((t) => t.name === 'project_memory_search');
    expect(search?.inputSchema['required']).toEqual(['slug']);
    expect(search?.inputSchema['required']).not.toContain('query');

    const res = await registry.dispatch('project_memory_search', { slug: 'demo' }, host);
    expect(res).toMatchObject({ isError: false });
  });

  it('dispatches project_memory_list without requiring anything but a slug', async () => {
    const res = await registry.dispatch('project_memory_list', { slug: 'demo' }, host);
    expect(res).toMatchObject({ isError: false });
    expect(memoryListCalls.at(-1)).toMatchObject({ slug: 'demo' });
  });

  it('resolves a bare scalar to the slug for the memory listing tools', async () => {
    await registry.dispatch('project_memory_list', 'demo' as unknown as Record<string, unknown>, host);
    expect(memoryListCalls.at(-1)).toMatchObject({ slug: 'demo' });

    await registry.dispatch('project_memory_search', 'demo' as unknown as Record<string, unknown>, host);
    expect(memorySearchCalls.at(-1)).toMatchObject({ slug: 'demo' });
  });

  it('rejects a bare scalar for project_memory_get, which needs two args', async () => {
    const res = await registry.dispatch('project_memory_get', 'demo' as unknown as Record<string, unknown>, host);
    expect(res).toMatchObject({ isError: true });
    expect((res as { content: Array<{ text: string }> }).content[0]!.text).toContain('slug');
  });

  it('requires key and content on project_memory_upsert', async () => {
    const res = await registry.dispatch('project_memory_upsert', { slug: 'demo' }, host);
    expect(res).toMatchObject({ isError: true });
  });

  it('accepts empty replacement text and returns a compact project memory receipt', async () => {
    const out = await registry.dispatch('project_memory_replace', {
      slug: 'demo', key: 'release', old_text: 'obsolete', new_text: '', expected_sha256: '0'.repeat(64),
    }, host, 'host');
    expect(out.isError).toBe(false);
    expect(Array.isArray(out.content)).toBe(true);
    const [receipt] = out.content as Array<{ text: string }>;
    expect(JSON.parse(receipt!.text)).toEqual({
      project: 'demo', id: 'release', status: 'updated', replacements: 1, sha256: 'a'.repeat(64),
    });
  });

  it('advertises all accepted project feedback types', () => {
    const feedback = registry.list().find((t) => t.name === 'project_feedback_create');
    expect(feedback?.inputSchema).toMatchObject({
      properties: {
        type: { enum: ['bug', 'feature', 'note', 'issue', 'test'] },
      },
    });
  });

  it('registers resource_* tools when a resource service is wired', async () => {
    const reg = new McpToolsRegistry({
      memories: stubMemories,
      projects: stubProjects,
      skills: stubSkills,
      resources: stubResources,
    });
    const list = reg.list().map((t) => t.name);
    expect(list).toContain('resource_list');
    expect(list).toContain('resource_read');
    expect(list).toContain('resource_create');
    expect(list).toContain('resource_update');
    expect(list).toContain('resource_delete');

    const create = reg.list().find((tool) => tool.name === 'resource_create');
    const update = reg.list().find((tool) => tool.name === 'resource_update');
    const remove = reg.list().find((tool) => tool.name === 'resource_delete');
    expect(create?.inputSchema.properties).toMatchObject({ expected_sha256: { type: 'string' } });
    expect(update?.inputSchema.properties).toMatchObject({ expected_sha256: { type: 'string' } });
    expect(create?.description).toMatch(/existing shared:\/\/ document.*replaces the ENTIRE body/i);
    expect(update?.description).toMatch(/shared:\/\/ replaces the ENTIRE body/i);
    // The managed memory block defers the complete-read procedure to these descriptions.
    for (const tool of [create, update]) {
      expect(tool?.description).toMatch(/offset 0 through every next_offset with one stable memory\.sha256/i);
      expect(tool?.description).toMatch(/pass that digest as expected_sha256/i);
    }
    expect(remove?.description).toMatch(/shared:\/\/ only when the whole record is invalid or superseded/i);

    const read = await reg.dispatch('resource_read', { uri: 'skill://agentic' }, host);
    expect(read).toMatchObject({ isError: false });
    expect((read as { content: Array<{ text: string }> }).content[0]!.text).toContain('Skill');
  });

  it('dispatch project_file_read returns the file content', async () => {
    const r = await registry.dispatch(
      'project_file_read',
      { slug: 'demo', stored_name: 'README.md' },
      host,
    );
    expect(r).toMatchObject({ isError: false });
    const text = (r as { content: Array<{ text: string }> }).content[0]!.text;
    expect(text).toContain('hello-world');
    expect(text).toContain('README.md');
  });

  it('dispatch project_file_upsert echoes stored_name + content', async () => {
    const r = await registry.dispatch(
      'project_file_upsert',
      { slug: 'demo', stored_name: 'NOTES.md', content: 'new body' },
      host,
    );
    expect(r).toMatchObject({ isError: false });
    const text = (r as { content: Array<{ text: string }> }).content[0]!.text;
    expect(text).toContain('NOTES.md');
    expect(text).toContain('new body');
  });

  it('only accepts an explicit empty file body with base64 encoding', async () => {
    const fields = { slug: 'demo', stored_name: 'empty.bin' };
    for (const encoding of ['base64', 'BASE64']) {
      const allowed = await registry.dispatch('project_file_upsert', { ...fields, encoding, content: '' }, host);
      expect(allowed.isError).toBe(false);
    }
    for (const payload of [{ encoding: 'base64' }, { content: '' }, { content: '', encoding: 'utf8' }]) {
      const denied = await registry.dispatch('project_file_upsert', { ...fields, ...payload }, host);
      expect(denied).toMatchObject({ isError: true, content: [{ text: "Invalid params: 'content' is required" }] });
    }
  });

  it('dispatch project_file_delete returns the deleted id', async () => {
    const r = await registry.dispatch('project_file_delete', { slug: 'demo', id: 42 }, host);
    expect(r).toMatchObject({ isError: false });
    expect((r as { content: Array<{ text: string }> }).content[0]!.text).toContain('42');
  });

  it('reports has() correctly for known + unknown tools', () => {
    expect(registry.has('memory_store')).toBe(true);
    expect(registry.has('memory.store')).toBe(false); // the dotted alias was removed; only the underscore name resolves
    expect(registry.has('nope_tool')).toBe(false);
  });

  it('dispatch wraps successful result in content envelope', async () => {
    const r = await registry.dispatch('memory_retrieve', { id: 'foo' }, host);
    expect(r).toMatchObject({ isError: false });
    expect((r as { content: Array<{ text: string }> }).content[0]!.text).toContain('foo');
  });

  it('dispatch normalizes scalar args per tool', async () => {
    const r = await registry.dispatch('memory_retrieve', 'bar', host);
    expect((r as { content: Array<{ text: string }> }).content[0]!.text).toContain('bar');
  });

  it('dispatch returns isError for unknown tool name', async () => {
    const r = await registry.dispatch('nope_tool', {}, host);
    expect((r as { isError: boolean }).isError).toBe(true);
    expect((r as { content: Array<{ text: string }> }).content[0]!.text).toMatch(/not found/i);
  });

  it('normalizeName rejects empty + bad characters', () => {
    expect(() => registry.normalizeName('')).toThrow(/required/);
    expect(() => registry.normalizeName('bad name!')).toThrow(/match/);
  });

  it('wrapContent preserves an already-wrapped content envelope', () => {
    const x = wrapContent({ content: [{ type: 'text', text: 'hi' }] });
    expect(x).toMatchObject({ isError: false });
  });

  it('exposes project_note_upsert + project_todo update/done/undone in the catalog', () => {
    const list = registry.list().map((t) => t.name);
    expect(list).toContain('project_note_upsert');
    expect(list).toContain('project_todo_update');
    expect(list).toContain('project_todo_done');
    expect(list).toContain('project_todo_undone');
  });

  it('project_note_upsert forwards id=null when id is missing', async () => {
    upsertNoteCalls.length = 0;
    const r = await registry.dispatch(
      'project_note_upsert',
      { slug: 'demo', header: 'h', body: 'b' },
      host,
    );
    expect((r as { isError: boolean }).isError).toBe(false);
    expect(upsertNoteCalls.at(-1)).toMatchObject({ slug: 'demo', id: null });
    expect(upsertNoteCalls.at(-1)!.args).toMatchObject({ header: 'h', body: 'b' });
  });

  it('project_note_upsert forwards numeric id when provided', async () => {
    upsertNoteCalls.length = 0;
    await registry.dispatch(
      'project_note_upsert',
      { slug: 'demo', id: 42, header: 'h', body: 'b' },
      host,
    );
    expect(upsertNoteCalls.at(-1)).toMatchObject({ slug: 'demo', id: 42 });
  });

  it('project_todo_update routes to updateTodo with numeric id', async () => {
    todoUpdateCalls.length = 0;
    await registry.dispatch(
      'project_todo_update',
      { slug: 'demo', id: 7, title: 'new', detail: 'd' },
      host,
    );
    expect(todoUpdateCalls.at(-1)).toMatchObject({ slug: 'demo', id: 7 });
    expect(todoUpdateCalls.at(-1)!.args).toMatchObject({ title: 'new', detail: 'd' });
  });

  it('project_todo_done calls setTodoDone with done=true', async () => {
    todoDoneCalls.length = 0;
    await registry.dispatch('project_todo_done', { slug: 'demo', id: 5 }, host);
    expect(todoDoneCalls.at(-1)).toEqual({ slug: 'demo', id: 5, done: true });
  });

  it('project_todo_undone calls setTodoDone with done=false', async () => {
    todoDoneCalls.length = 0;
    await registry.dispatch('project_todo_undone', { slug: 'demo', id: 5 }, host);
    expect(todoDoneCalls.at(-1)).toEqual({ slug: 'demo', id: 5, done: false });
  });

  describe('capability gating', () => {
    const stubFs = {
      readFile: async () => ({ path: 'a.txt', content: 'x', size: 1, sha256: 'h', truncated: false }),
      writeFile: async () => ({ path: 'a.txt', bytes_written: 1 }),
      listDir: async () => ({ path: '.', entries: [], truncated: false }),
      fileExists: async () => ({ path: 'a.txt', exists: false }),
      stat: async () => ({ path: 'a.txt', type: 'file' as const, size: 0, mode: 0, mtime: '', ctime: '', uid: 0, gid: 0 }),
      searchInFiles: async () => ({ path: '.', matches: [], truncated: false }),
    } as unknown as McpFsTools;

    const reg = new McpToolsRegistry({
      memories: stubMemories,
      projects: stubProjects,
      skills: stubSkills,
      fs: stubFs,
    });

    it('exposes only host tools to a host caller', () => {
      const hostNames = reg.list('host').map((t) => t.name);
      expect(hostNames).toContain('memory_store');
      expect(hostNames).toContain('skill_list');
      // Operator-only fs_* tools must be invisible.
      expect(hostNames).not.toContain('fs_read_file');
      expect(hostNames).not.toContain('fs_write_file');
      expect(hostNames).not.toContain('fs_list_dir');
      expect(hostNames).not.toContain('fs_stat');
      expect(hostNames).not.toContain('fs_file_exists');
      expect(hostNames).not.toContain('fs_search_in_files');
    });

    it('exposes operator + host tools to an operator caller', () => {
      const names = reg.list('operator').map((t) => t.name);
      expect(names).toContain('memory_store');
      expect(names).toContain('fs_read_file');
      expect(names).toContain('fs_write_file');
      expect(names).toContain('fs_list_dir');
      expect(names).toContain('fs_stat');
      expect(names).toContain('fs_file_exists');
      expect(names).toContain('fs_search_in_files');
    });

    it('has() respects capability', () => {
      expect(reg.has('fs_read_file', 'host')).toBe(false);
      expect(reg.has('fs_read_file', 'operator')).toBe(true);
      expect(reg.has('memory_store', 'host')).toBe(true);
      expect(reg.has('memory_store', 'operator')).toBe(true);
    });

    it('dispatch rejects operator tools from a host caller as method-not-found', async () => {
      const r = await reg.dispatch('fs_read_file', { path: 'x' }, host, 'host');
      expect((r as { isError: boolean }).isError).toBe(true);
      expect((r as { content: Array<{ text: string }> }).content[0]!.text).toMatch(/not found/i);
    });

    it('dispatch allows operator callers to invoke operator tools', async () => {
      const r = await reg.dispatch('fs_read_file', { path: 'x' }, host, 'operator');
      expect((r as { isError: boolean }).isError).toBe(false);
    });

    it('registry built without fs deps does not expose fs_* at all', () => {
      const noFs = new McpToolsRegistry({ memories: stubMemories, projects: stubProjects, skills: stubSkills });
      const opNames = noFs.list('operator').map((t) => t.name);
      expect(opNames).not.toContain('fs_read_file');
    });
  });
});

describe('shared_memory_* tools', () => {
  const reg = new McpToolsRegistry({
    memories: stubMemories,
    sharedMemories: stubSharedMemories,
    projects: stubProjects,
    skills: stubSkills,
  });

  it('registers the full shared memory surface', () => {
    const names = reg.list().map((t) => t.name);
    expect(names).toContain('shared_memory_list');
    expect(names).toContain('shared_memory_search');
    expect(names).toContain('shared_memory_read');
    expect(names).toContain('shared_memory_write');
    expect(names).toContain('shared_memory_append');
    expect(names).toContain('shared_memory_replace');
    expect(names).toContain('shared_memory_delete');
  });

  it('shared_memory_replace requires slug and expected_sha256 and passes text and labels through', async () => {
    const def = reg.list().find((t) => t.name === 'shared_memory_replace');
    expect(def?.inputSchema['required']).toEqual(['slug', 'expected_sha256']);
    expect(Object.keys(def?.inputSchema['properties'] as Record<string, unknown>)).toEqual(
      expect.arrayContaining(['old_text', 'new_text', 'title', 'summary', 'tags']),
    );
    expect(def?.description).toMatch(/exactly one occurrence/i);
    expect(def?.description).toMatch(/body only/i);

    const args = { slug: 'a', old_text: 'stale line', new_text: '', expected_sha256: 'abc' };
    await expect(reg.dispatch('shared_memory_replace', args, host, 'host', 'claude')).resolves.toMatchObject({
      isError: false,
    });
    expect(sharedCalls.at(-1)).toMatchObject({ method: 'replace', args, engine: 'claude' });

    const labelsOnly = { slug: 'a', title: 'Done', summary: 'shipped', tags: ['decided'], expected_sha256: 'abc' };
    await expect(reg.dispatch('shared_memory_replace', labelsOnly, host)).resolves.toMatchObject({ isError: false });
    expect(sharedCalls.at(-1)).toMatchObject({ method: 'replace', args: labelsOnly });

    const before = sharedCalls.length;
    for (const missing of ['slug', 'expected_sha256']) {
      await expect(
        reg.dispatch('shared_memory_replace', { ...args, [missing]: '' }, host),
      ).resolves.toMatchObject({ isError: true });
    }
    expect(sharedCalls).toHaveLength(before);
  });

  // The whole point of the substrate: a zero-knowledge agent must be able to
  // enumerate it. `memory_search` requires a query and therefore cannot be
  // listed at all -- shared_memory_list must never inherit that.
  it('lets shared_memory_list run with no arguments at all', async () => {
    const list = reg.list().find((t) => t.name === 'shared_memory_list');
    expect(list?.inputSchema['required']).toBeUndefined();

    const res = await reg.dispatch('shared_memory_list', {}, host);
    expect(res).toMatchObject({ isError: false });
    expect(sharedCalls.at(-1)).toMatchObject({ method: 'list' });
  });

  it('requires a query for search and a slug for read/write/append/delete', () => {
    const required = (name: string) => reg.list().find((t) => t.name === name)?.inputSchema['required'];
    expect(required('shared_memory_search')).toEqual(['query']);
    expect(required('shared_memory_read')).toEqual(['slug']);
    expect(required('shared_memory_write')).toEqual(['slug', 'content']);
    expect(required('shared_memory_append')).toEqual(['slug', 'content']);
    expect(required('shared_memory_delete')).toEqual(['slug']);
  });

  it('warns that replacement needs one stable complete read', () => {
    const description = (name: string) => reg.list().find((tool) => tool.name === name)?.description ?? '';
    expect(description('shared_memory_read')).toMatch(/offset 0 without chunk selectors/i);
    expect(description('shared_memory_read')).toMatch(/same memory\.sha256 on every window/i);
    expect(description('shared_memory_write')).toMatch(/replaces its ENTIRE body/i);
    expect(description('shared_memory_write')).toMatch(/excerpt, preview, chunk, or partial read/i);
    expect(description('shared_memory_write')).toMatch(/restart the full read/i);
    // The managed memory block points at the write descriptions for the procedure.
    expect(description('shared_memory_write')).toMatch(/offset 0 through every next_offset.*expected_sha256/i);
    expect(description('shared_memory_delete')).toMatch(/only when the whole record is invalid/i);
    expect(description('shared_memory_delete')).toMatch(/not merely because one fact inside it is stale/i);
  });

  it('reports a missing required field instead of dispatching', async () => {
    const res = await reg.dispatch('shared_memory_write', { slug: 'x' }, host);
    expect((res as { isError: boolean }).isError).toBe(true);
    expect((res as { content: Array<{ text: string }> }).content[0]!.text).toMatch(/content/);
  });

  it('normalizes bare scalars per tool', async () => {
    await reg.dispatch('shared_memory_read', 'ops.crane' as unknown as Record<string, unknown>, host);
    expect(sharedCalls.at(-1)).toMatchObject({ method: 'read', args: { slug: 'ops.crane' } });

    await reg.dispatch('shared_memory_search', 'crane' as unknown as Record<string, unknown>, host);
    expect(sharedCalls.at(-1)).toMatchObject({ method: 'search', args: { query: 'crane' } });

    await reg.dispatch('shared_memory_delete', 'ops.crane' as unknown as Record<string, unknown>, host);
    expect(sharedCalls.at(-1)).toMatchObject({ method: 'delete', args: { slug: 'ops.crane' } });

    await reg.dispatch('shared_memory_list', 'ops.' as unknown as Record<string, unknown>, host);
    expect(sharedCalls.at(-1)).toMatchObject({ method: 'list', args: { prefix: 'ops.' } });
  });

  it('threads the engine into writes as provenance', async () => {
    await reg.dispatch('shared_memory_write', { slug: 'a', content: 'b' }, host, 'host', 'claude');
    expect(sharedCalls.at(-1)).toMatchObject({ method: 'write', engine: 'claude' });

    await reg.dispatch('shared_memory_append', { slug: 'a', content: 'b' }, host, 'host', 'codex');
    expect(sharedCalls.at(-1)).toMatchObject({ method: 'append', engine: 'codex' });

    // No X-Engine header on the request means null provenance, not a Codex default.
    await reg.dispatch('shared_memory_write', { slug: 'a', content: 'b' }, host);
    expect(sharedCalls.at(-1)).toMatchObject({ method: 'write', engine: null });
  });

  it('is visible to host callers, not operator-only', () => {
    expect(reg.has('shared_memory_list', 'host')).toBe(true);
    expect(reg.has('shared_memory_write', 'host')).toBe(true);
  });
});

describe('secret_* tools', () => {
  interface SecretCall {
    method: string;
    arg: string;
    engine: string | null;
    limit?: number;
    name?: string;
  }
  let secretCalls: SecretCall[] = [];
  let secretsEnabled = true;
  const stubSecrets = {
    getEnabled: async () => secretsEnabled,
    listForHost: async () => {
      secretCalls.push({ method: 'list', arg: '', engine: null });
      return [
        { slug: 'gh-pat', name: 'GitHub', description: 'd', tags: [], owned_by_you: true },
        { slug: 'pdns', name: 'PowerDNS', description: 'd', tags: [], owned_by_you: false },
        { slug: 'wiki', name: 'Wiki', description: 'd', tags: [], owned_by_you: false },
      ];
    },
    searchForHost: async (query: string, _hostId: number, limit?: number) => {
      secretCalls.push({ method: 'search', arg: query, engine: null, limit });
      return [{ slug: 'pdns', name: 'PowerDNS', description: 'd', tags: [], owned_by_you: false }];
    },
    getForHost: async (slug: string, _host: Host, engine: string | null) => {
      secretCalls.push({ method: 'get', arg: slug, engine });
      return { slug, value: 'ghp_x' };
    },
    storeForHost: async (input: { slug: string; name: string }, _host: Host, engine: string | null) => {
      secretCalls.push({ method: 'store', arg: input.slug, engine, name: input.name });
      return { secret: { slug: input.slug }, status: 'created' };
    },
    deleteForHost: async (slug: string, _host: Host, engine: string | null) => {
      secretCalls.push({ method: 'delete', arg: slug, engine });
      return { slug, status: 'deleted' };
    },
  } as unknown as SecretsService;

  const reg = new McpToolsRegistry({
    memories: stubMemories,
    projects: stubProjects,
    skills: stubSkills,
    secrets: stubSecrets,
  });

  beforeEach(() => {
    secretCalls = [];
    secretsEnabled = true;
  });

  it('registers the full client-owned lifecycle and nothing more', () => {
    const names = reg.list().map((t) => t.name);
    // Read for everyone, write for what this host owns. Pinned as an exact set
    // so a sixth secret_* tool is a deliberate decision.
    expect(names.filter((n) => n.startsWith('secret_')).sort()).toEqual([
      'secret_delete',
      'secret_get',
      'secret_list',
      'secret_search',
      'secret_store',
    ]);
  });

  it('describes transport that keeps plaintext out of shell and process metadata', () => {
    const get = reg.list().find((tool) => tool.name === 'secret_get');
    expect(get?.description).toMatch(/tool-native secret parameter/i);
    expect(get?.description).toMatch(
      /stdin, an inherited file descriptor, or a process-scoped environment variable/i,
    );
    // Task-authorized persistence is permitted, so the blanket "never put the
    // value anywhere" clause is deliberately gone; what remains is the steer
    // toward the requested destination and away from incidental copies.
    expect(get?.description).toMatch(/use the requested destination and avoid unnecessary copies/i);
    expect(get?.description).not.toMatch(/never put the value in shell command text/i);
    expect(get?.description).toMatch(/do not enable shell tracing/i);
    expect(get?.description).toMatch(/sanitize diagnostic subprocess output/i);
    expect(get?.description).toMatch(/unset process-scoped variables immediately/i);
  });

  // The discovery premise: an agent that knows nothing must be able to find out
  // what credentials exist without already knowing a slug.
  it('lets secret_list run with no arguments at all', async () => {
    const res = await reg.dispatch('secret_list', {}, host);
    expect(res).toMatchObject({
      isError: false,
      content: [{ text: expect.stringContaining('"status":"available"') }],
    });
    expect(res).toMatchObject({
      content: [{ text: expect.stringContaining('"create":true') }],
    });
    expect(secretCalls.at(-1)).toMatchObject({ method: 'list' });
  });

  it('pages secret_list with limit/offset and keeps status and capabilities', async () => {
    const first = JSON.parse(((await reg.dispatch('secret_list', { limit: 2 }, host)) as any).content[0].text);
    expect(first).toMatchObject({ status: 'available', total: 3, next_offset: 2 });
    expect(first.capabilities).toBeTruthy();
    expect(first.secrets.map((s: { slug: string }) => s.slug)).toEqual(['gh-pat', 'pdns']);
    const last = JSON.parse(((await reg.dispatch('secret_list', { limit: 2, offset: 2 }, host)) as any).content[0].text);
    expect(last).toMatchObject({ total: 3, next_offset: null });
    expect(last.secrets.map((s: { slug: string }) => s.slug)).toEqual(['wiki']);
  });

  it('secret_list compact keeps only slug, name and owned_by_you; unpaged output has no total', async () => {
    const out = JSON.parse(((await reg.dispatch('secret_list', { compact: true }, host)) as any).content[0].text);
    expect(out).not.toHaveProperty('total');
    expect(out.secrets[0]).toEqual({ slug: 'gh-pat', name: 'GitHub', owned_by_you: true });
    const plain = JSON.parse(((await reg.dispatch('secret_list', {}, host)) as any).content[0].text);
    expect(Object.keys(plain).sort()).toEqual(['capabilities', 'secrets', 'status']);
    expect(Object.keys(plain.secrets[0])).toContain('description');
  });

  it('secret_list query goes through the search path and rejects bad paging', async () => {
    const out = JSON.parse(((await reg.dispatch('secret_list', { query: 'dns', limit: 5 }, host)) as any).content[0].text);
    expect(out.secrets.map((s: { slug: string }) => s.slug)).toEqual(['pdns']);
    expect(secretCalls.at(-1)).toMatchObject({ method: 'search', arg: 'dns' });
    expect(await reg.dispatch('secret_list', { limit: 0 }, host)).toMatchObject({ isError: true });
    expect(await reg.dispatch('secret_list', { offset: -1 }, host)).toMatchObject({ isError: true });
  });

  it('reports disabled capability state without pretending an empty store is available', async () => {
    secretsEnabled = false;
    const res = await reg.dispatch('secret_list', {}, host);
    expect(res).toMatchObject({
      isError: false,
      content: [{ text: expect.stringContaining('"status":"disabled"') }],
    });
    expect(res).toMatchObject({
      content: [{ text: expect.stringContaining('"create":false') }],
    });
    expect(secretCalls).toEqual([]);
  });

  it('lets secret_search run without a query, degrading to a listing', async () => {
    const res = await reg.dispatch('secret_search', {}, host);
    expect(res).toMatchObject({ isError: false });
    expect(secretCalls.at(-1)).toMatchObject({ method: 'search', arg: '' });
  });

  it('forwards the requested secret_search limit', async () => {
    const res = await reg.dispatch('secret_search', { query: 'database', limit: 1 }, host);
    expect(res).toMatchObject({ isError: false });
    expect(secretCalls.at(-1)).toMatchObject({ method: 'search', arg: 'database', limit: 1 });
  });

  it('rejects secret_get without a slug', async () => {
    const res = await reg.dispatch('secret_get', {}, host);
    expect(res).toMatchObject({ isError: true });
  });

  it('normalizes a bare scalar into the useful field', async () => {
    await reg.dispatch('secret_get', 'gh-pat' as unknown as Record<string, unknown>, host);
    expect(secretCalls.at(-1)).toMatchObject({ method: 'get', arg: 'gh-pat' });

    await reg.dispatch('secret_search', 'github' as unknown as Record<string, unknown>, host);
    expect(secretCalls.at(-1)).toMatchObject({ method: 'search', arg: 'github' });
  });

  it('uses engine only for read audit and creation provenance', async () => {
    await reg.dispatch('secret_list', {}, host, 'host', 'claude');
    expect(secretCalls.at(-1)).toMatchObject({ engine: null });
    await reg.dispatch('secret_get', { slug: 'a' }, host, 'host', 'grok');
    expect(secretCalls.at(-1)).toMatchObject({ engine: 'grok' });

    // An absent X-Engine header keeps the legacy codex default, as everywhere else.
    await reg.dispatch('secret_get', { slug: 'a' }, host);
    expect(secretCalls.at(-1)).toMatchObject({ engine: 'codex' });
  });

  it('is visible to host callers, not operator-only', () => {
    // The user's call: any enrolled host agent may read. If these were operator
    // tools the store would be invisible to the agents it exists for.
    expect(reg.has('secret_list', 'host')).toBe(true);
    expect(reg.has('secret_get', 'host')).toBe(true);
    expect(reg.has('secret_store', 'host')).toBe(true);
    expect(reg.has('secret_delete', 'host')).toBe(true);
  });

  it('runs the write half of the lifecycle', async () => {
    const stored = await reg.dispatch(
      'secret_store',
      { slug: 'mine', name: 'Mine', value: 'v' },
      host,
    );
    expect(stored).toMatchObject({ isError: false });
    expect(secretCalls.at(-1)).toMatchObject({ method: 'store', arg: 'mine' });

    await reg.dispatch('secret_delete', 'mine' as unknown as Record<string, unknown>, host);
    expect(secretCalls.at(-1)).toMatchObject({ method: 'delete', arg: 'mine' });
  });

  it('rejects the removed engine scope without invoking the secret store', async () => {
    const result = await reg.dispatch('secret_store', { slug: 'mine', value: 'v', engine: 'codex' }, host);
    expect(result).toMatchObject({ isError: true });
    expect(secretCalls).toEqual([]);
    expect(reg.list().find(tool => tool.name === 'secret_store')?.inputSchema.properties).not.toHaveProperty('engine');
  });

  it('leaves an omitted name empty so a rotation keeps the stored one', async () => {
    // Substituting the slug here renamed every secret rotated without a name.
    await reg.dispatch('secret_store', { slug: 'mine', value: 'v2' }, host);
    expect(secretCalls.at(-1)).toMatchObject({ method: 'store', arg: 'mine', name: '' });
    await reg.dispatch('secret_store', { slug: 'mine', name: 'Mine', value: 'v2' }, host);
    expect(secretCalls.at(-1)).toMatchObject({ name: 'Mine' });
  });

  it('points secret_store at the CLI that keeps file and stdin values out of context', () => {
    const store = reg.list().find((tool) => tool.name === 'secret_store');
    expect(store?.description).toMatch(/cxx secret store SLUG --file PATH/);
    expect(store?.description).toMatch(/cxx secret store SLUG --stdin/);
    expect(store?.description).toMatch(/cxx 0\.9\.210\+/);
  });

  it('requires a slug and a value on secret_store', async () => {
    expect(await reg.dispatch('secret_store', {}, host)).toMatchObject({ isError: true });
    expect(await reg.dispatch('secret_store', { slug: 'x' }, host)).toMatchObject({ isError: true });
  });
});

describe('transfer_* tools', () => {
  interface TransferCall {
    method: string;
    arg: unknown;
  }
  let transferCalls: TransferCall[] = [];
  let transfersEnabled = true;
  const stubTransfers = {
    getEnabled: async () => transfersEnabled,
    list: async (options: unknown) => {
      transferCalls.push({ method: 'list', arg: options });
      return [{ id: 'f1', name: 'build.tar.gz' }];
    },
    discovery: async () => {
      transferCalls.push({ method: 'discovery', arg: null });
      return { max_file_bytes: 8_388_608, remaining_bytes: null, max_upload_bytes: 8_388_608 };
    },
    put: async (input: unknown) => {
      transferCalls.push({ method: 'put', arg: input });
      return { transfer: { id: 'f1' }, ttl_clamped: false, bytes_written: 4, complete: true };
    },
    get: async (id: string) => {
      transferCalls.push({ method: 'get', arg: id });
      return { transfer: { id }, content_b64: 'AAAA', offset: 0, next_offset: null, truncated: false };
    },
    info: async (id: string) => {
      transferCalls.push({ method: 'info', arg: id });
      return { id };
    },
    remove: async (id: string, actor: unknown) => {
      transferCalls.push({ method: 'remove', arg: { id, actor } });
      return { id, status: 'deleted' };
    },
  } as unknown as AgentTransfersService;

  const reg = new McpToolsRegistry({
    memories: stubMemories,
    projects: stubProjects,
    skills: stubSkills,
    transfers: stubTransfers,
  });

  beforeEach(() => {
    transferCalls = [];
    transfersEnabled = true;
  });

  /** `dispatch` wraps a handler's return value as JSON text; read it back out. */
  const payloadOf = (result: unknown): Record<string, unknown> =>
    JSON.parse((result as { content: Array<{ text: string }> }).content[0]!.text) as Record<
      string,
      unknown
    >;

  it('registers the whole pool lifecycle and nothing more', () => {
    const names = reg.list().map((t) => t.name);
    // Pinned as an exact set so a sixth transfer_* tool is a deliberate call.
    expect(names.filter((n) => n.startsWith('transfer_')).sort()).toEqual([
      'transfer_delete',
      'transfer_get',
      'transfer_info',
      'transfer_list',
      'transfer_put',
    ]);
  });

  it('does not register any of them when the service is not wired', () => {
    const bare = new McpToolsRegistry({
      memories: stubMemories,
      projects: stubProjects,
      skills: stubSkills,
    });
    expect(bare.list().filter((t) => t.name.startsWith('transfer_'))).toEqual([]);
    expect(bare.has('transfer_put')).toBe(false);
  });

  it('makes ttl_seconds unmissable in the put description', async () => {
    const put = reg.list().find((tool) => tool.name === 'transfer_put');
    // An agent that treats the TTL as boilerplate fills the pool, so the
    // description has to say it is required and that the reply carries the
    // deadline actually granted.
    expect(put?.description).toMatch(/REQUIRED/);
    expect(put?.description).toMatch(/expires_at/);
    // And that nothing tells the peer -- an upload nobody hears about expires unread.
    expect(put?.description).toMatch(/nobody is notified/);
  });

  it('answers transfer_list with a disabled status instead of failing', async () => {
    transfersEnabled = false;
    const result = payloadOf(await reg.dispatch('transfer_list', {}, host));
    // The probe: an agent must be able to tell a switched-off pool from an
    // empty one without guessing from an error string.
    expect(result['status']).toBe('disabled');
    expect(result['transfers']).toEqual([]);
    expect((result['capabilities'] as Record<string, boolean>)['put']).toBe(false);
    // `list` stays true even while off, because that is the tool answering.
    expect((result['capabilities'] as Record<string, boolean>)['list']).toBe(true);
    expect(result['limits']).toBeUndefined();
    expect(transferCalls).toEqual([]);
  });

  it('refuses every mutating tool while the module is off, naming the console', async () => {
    transfersEnabled = false;
    for (const name of ['transfer_put', 'transfer_get', 'transfer_info', 'transfer_delete']) {
      const result = (await reg.dispatch(name, { id: 'f1', content_b64: 'AAAA' }, host)) as {
        isError?: boolean;
        content: Array<{ text: string }>;
      };
      expect(result.isError, name).toBe(true);
      expect(result.content[0]?.text).toMatch(/not enabled for this fleet/);
      expect(result.content[0]?.text).toMatch(/under File Transfer/);
    }
    expect(transferCalls).toEqual([]);
  });

  it('serves the pool once enabled, passing the caller host through', async () => {
    const listed = payloadOf(await reg.dispatch('transfer_list', {}, host));
    expect(listed['status']).toBe('available');
    expect(listed['count']).toBe(1);
    // Limits ride along so an agent can size a large upload before streaming it.
    expect((listed['limits'] as Record<string, unknown>)['max_file_bytes']).toBe(8_388_608);

    await reg.dispatch('transfer_get', { id: 'f1' }, host);
    await reg.dispatch('transfer_info', { id: 'f1' }, host);
    expect(transferCalls.map((call) => call.method)).toEqual(['list', 'discovery', 'get', 'info']);
  });

  it('attributes a delete to the caller-asserted username, not to the fleet', async () => {
    await reg.dispatch('transfer_delete', { id: 'f1', username: 'chris' }, host);
    const call = transferCalls.find((entry) => entry.method === 'remove');
    expect(call?.arg).toEqual({
      id: 'f1',
      actor: { kind: 'agent', label: 'chris', hostId: host.id },
    });
  });
});

describe('structured MCP errors', () => {
 it('keeps ApiError code and safe conflict details in text and structuredContent', async () => {
  const registry = new McpToolsRegistry({ memories: stubMemories, projects: stubProjects, skills: stubSkills,
   gitDirector: { getEnabled: async () => true, list: async () => { throw new ConflictError('Held', 'resource_claim_conflict', { claim_ids: ['claim'] }); } } as unknown as GitDirectorService });
  const result = await registry.dispatch('git_list', {}, host);
  expect(result).toMatchObject({ isError: true, structuredContent: { error: { message: 'Held', code: 'resource_claim_conflict', claim_ids: ['claim'] } } });
  expect(JSON.parse((result.content as Array<{ text: string }>)[0]!.text)).toMatchObject({ error: { code: 'resource_claim_conflict' } });
 });
});

describe('secret_* tools honour the host secret scope (also the `cxx secret exec` / `cxx secret store` path)', () => {
  const keyring = testKeyring();
  function registry() {
    const db = createDbFake();
    db.tables.set(
      secretsTable,
      ['tower.recherche-token', 'tower.mcp-token', 'gh-pat'].map((slug, i) => ({
        id: i + 1, slug, name: slug, description: null, valueEnc: encrypt(`${slug}-value`, keyring), engine: null,
        sourceHostId: null, sourceEngine: null, tags: null, tagsText: null, createdAt: 'x', updatedAt: 'x',
        lastRotatedAt: null, deletedAt: null,
      })),
    );
    db.tables.set(versions, [{ name: SECRETS_ENABLED_FLAG, version: '1', updatedAt: 'x' }]);
    return new McpToolsRegistry({
      memories: stubMemories,
      projects: stubProjects,
      skills: stubSkills,
      secrets: new RealSecretsService({ db: db as never, keyring }),
    });
  }
  const text = (res: unknown) => JSON.parse((res as { content: Array<{ text: string }> }).content[0]!.text);

  it('lists, searches and reads only inside the scope and names the scope', async () => {
    const reg = registry();
    const scoped = { id: 283, fqdn: 'recherche.example', secretScope: ['tower.recherche-token'] } as unknown as Host;
    const list = text(await reg.dispatch('secret_list', {}, scoped));
    expect(list.scope).toEqual(['tower.recherche-token']);
    expect(list.secrets.map((row: { slug: string }) => row.slug)).toEqual(['tower.recherche-token']);
    const search = text(await reg.dispatch('secret_search', { query: 'token' }, scoped));
    expect(search.secrets.map((row: { slug: string }) => row.slug)).toEqual(['tower.recherche-token']);
    expect(text(await reg.dispatch('secret_get', { slug: 'tower.recherche-token' }, scoped, 'host', 'claude')).value).toBe(
      'tower.recherche-token-value',
    );
    const refused = await reg.dispatch('secret_get', { slug: 'tower.mcp-token' }, scoped, 'host', 'claude');
    expect(refused).toMatchObject({ isError: true, structuredContent: { error: { code: 'secret_out_of_scope' } } });
    expect(JSON.stringify(refused)).not.toContain('tower.mcp-token-value');
    const store = await reg.dispatch('secret_store', { slug: 'gh-pat', value: 'hijack' }, scoped, 'host', 'claude');
    expect(store).toMatchObject({ isError: true, structuredContent: { error: { code: 'secret_out_of_scope' } } });
  });

  it('keeps an unrestricted host exactly as before, with no scope key', async () => {
    const reg = registry();
    const open = { id: 32, fqdn: 'open.example', secretScope: null } as unknown as Host;
    const list = text(await reg.dispatch('secret_list', {}, open));
    expect(Object.keys(list).sort()).toEqual(['capabilities', 'secrets', 'status']);
    expect(list.secrets).toHaveLength(3);
  });
});
