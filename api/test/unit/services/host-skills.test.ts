import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { skillFiles as skillFilesTable, skills as skillsTable, versions as versionsTable } from '../../../src/db/schema.js';
import { HostSkillsService } from '../../../src/services/host-skills.js';
import { McpResourcesService } from '../../../src/services/mcp-resources.js';
import { McpToolsRegistry } from '../../../src/services/mcp-tools.js';
import { MANAGED_COCO_SKILL_SLUG, PROJECTS_ENABLED_FLAG } from '../../../src/services/managed-coco-skill.js';
import { computeSkillBundleDigest } from '../../../src/services/skill-provenance.js';
import { createDbFake } from '../../helpers/db-fake.js';
import { buildManagedRebootSafeSkill } from '../../../src/services/managed-reboot-safe-skill.js';
import type { Host } from '../../../src/db/schema.js';

const host: Host = { id: 1, fqdn: 'host.example' } as unknown as Host;

describe('HostSkillsService reboot-safe delivery', () => {
  it.each(['codex', 'claude', 'grok', 'kimi'] as const)('lists and retrieves the canonical Skill for %s without project enablement', async (engine) => {
    const stale = skillRow({ slug: 'reboot-safe', manifest: 'Old stored instructions' });
    const service = makeService(false, [stale]);
    const expected = buildManagedRebootSafeSkill('2026-07-31T00:00:00Z');
    const listed = await service.listSkills(host, engine);
    expect(listed.skills.filter((skill) => skill.slug === 'reboot-safe')).toMatchObject([
      { managed: true, sha256: expected.sha256, engine: null },
    ]);
    const fetched = await service.retrieve('reboot-safe', null, host);
    expect(fetched).toMatchObject({ status: 'updated', manifest: expected.manifest, sha256: expected.sha256 });
    expect(await service.retrieve('reboot-safe', expected.sha256, host)).toMatchObject({ status: 'unchanged' });
    await expect(service.store({ slug: 'reboot-safe', manifest: 'replacement' }, host)).rejects.toMatchObject({ code: 'managed_skill' });
    await expect(service.deleteSkill('reboot-safe', host)).rejects.toMatchObject({ code: 'managed_skill' });
  });
});

function skillRow(overrides: Record<string, unknown>): Record<string, unknown> {
  const manifest = String(overrides.manifest ?? 'Skill body');
  return {
    id: 1,
    slug: 'agentic',
    sha256: createHash('sha256').update(manifest).digest('hex'),
    displayName: 'Agentic',
    description: 'Agentic skill',
    manifest,
    sourceHostId: null,
    sourceType: null,
    sourceRepository: null,
    sourcePath: null,
    sourceRevision: null,
    sourceLicense: null,
    bundleSha256: null,
    createdAt: '2026-01-01T00:00:00Z',
    updatedAt: '2026-01-01T00:00:00Z',
    deletedAt: null,
    engine: null,
    ...overrides,
  };
}

function makeService(
  projectsEnabled: boolean,
  rows: Record<string, unknown>[] = [],
  files: Record<string, unknown>[] = [],
): HostSkillsService {
  return new HostSkillsService(makeDb(projectsEnabled, rows, files) as never);
}

function makeDb(
  projectsEnabled: boolean,
  rows: Record<string, unknown>[] = [],
  files: Record<string, unknown>[] = [],
) {
  const db = createDbFake();
  db.tables.set(versionsTable, projectsEnabled
    ? [{ name: PROJECTS_ENABLED_FLAG, version: '1', updatedAt: '2026-06-03T08:00:00Z' }]
    : [{ name: PROJECTS_ENABLED_FLAG, version: '0', updatedAt: '2026-06-03T08:00:00Z' }]);
  db.tables.set(skillsTable, rows);
  db.tables.set(skillFilesTable, files);
  return db;
}

describe('HostSkillsService retired roles skill', () => {
  it('answers missing for the retired roles slug and never lists it', async () => {
    const service = new HostSkillsService(makeDb(false, []) as never);
    expect((await service.retrieve('roles', null, host))['status']).toBe('missing');
    expect((await service.retrieve(' ROLES ', null, host))['status']).toBe('missing');
    expect((await service.listSkills(host, 'codex')).skills.map((s) => s['slug'])).not.toContain('roles');
  });
});

describe('HostSkillsService managed CoCo skill', () => {
  it('lists managed coco when Projects is enabled and hides stale stored coco rows', async () => {
    const service = makeService(true, [
      skillRow({ id: 1, slug: 'agentic' }),
      skillRow({ id: 2, slug: MANAGED_COCO_SKILL_SLUG, displayName: 'Stale CoCo Toolkit' }),
    ]);

    const out = await service.listSkills(host, 'codex');
    const coco = out.skills.filter((s) => s['slug'] === MANAGED_COCO_SKILL_SLUG);

    expect(coco).toHaveLength(1);
    expect(coco[0]).toMatchObject({
      slug: MANAGED_COCO_SKILL_SLUG,
      managed: true,
      uri: 'skill://coco',
      canonical_uri: 'skill://coco',
    });
  });

  it('retrieves managed coco over the skill surface with cache sha support', async () => {
    const service = makeService(true);

    const first = await service.retrieve(MANAGED_COCO_SKILL_SLUG, null, host);
    expect(first).toMatchObject({
      status: 'updated',
      slug: MANAGED_COCO_SKILL_SLUG,
      managed: true,
      uri: 'skill://coco',
    });
    expect(String(first['manifest'])).toContain('project_bootstrap');
    // The manifest must keep steering agents away from host-scoped memory and
    // must name all three substrates now that a fleet-wide one exists.
    expect(String(first['manifest'])).toContain('Never valid for cross-host handoffs');
    expect(String(first['manifest'])).toContain('shared_memory_list');
    expect(String(first['manifest'])).toContain('project_memory_*');

    const unchanged = await service.retrieve(MANAGED_COCO_SKILL_SLUG, String(first['sha256']), host);
    expect(unchanged).toMatchObject({ status: 'unchanged', managed: true });
    expect(unchanged).not.toHaveProperty('manifest');
  });

  it('returns missing for coco when Projects is disabled and no stored row exists', async () => {
    const service = makeService(false);

    await expect(service.retrieve(MANAGED_COCO_SKILL_SLUG, null, host)).resolves.toMatchObject({
      status: 'missing',
      slug: MANAGED_COCO_SKILL_SLUG,
    });
  });

  it('rejects host-side attempts to overwrite managed coco while Projects is enabled', async () => {
    const service = makeService(true);

    await expect(
      service.store({ slug: MANAGED_COCO_SKILL_SLUG, manifest: 'replacement' }, host),
    ).rejects.toMatchObject({ code: 'managed_skill' });
    await expect(service.deleteSkill(MANAGED_COCO_SKILL_SLUG, host)).rejects.toMatchObject({
      code: 'managed_skill',
    });
  });

  it('reserves the managed coco slug even while Projects is disabled', async () => {
    const service = makeService(false);

    await expect(
      service.store({ slug: MANAGED_COCO_SKILL_SLUG, manifest: 'replacement' }, host),
    ).rejects.toMatchObject({ code: 'managed_skill' });
    await expect(service.deleteSkill(MANAGED_COCO_SKILL_SLUG, host)).rejects.toMatchObject({
      code: 'managed_skill',
    });
  });

  it('emits managed coco as an on-disk SKILL.md in the claude bundle (name = slug)', async () => {
    const service = makeService(true, [skillRow({ id: 1, slug: 'agentic' })]);
    const out = await service.bundle(host, 'claude', {});
    const coco = out.find((s) => s.slug === MANAGED_COCO_SKILL_SLUG);
    expect(coco).toBeDefined();
    expect(coco?.status).toBe('updated');
    expect(coco?.content).toContain('name: coco');
    expect(coco?.content).toContain('CoCo Project Coordination');
    // If-None-Match: re-bundling with the rendered sha omits content.
    const again = await service.bundle(host, 'claude', { [MANAGED_COCO_SKILL_SLUG]: coco!.sha256 });
    expect(again.find((s) => s.slug === MANAGED_COCO_SKILL_SLUG)?.status).toBe('unchanged');
  });

  it('omits managed coco from the bundle when Projects is disabled', async () => {
    const service = makeService(false, [skillRow({ id: 1, slug: 'agentic' })]);
    const out = await service.bundle(host, 'claude', {});
    expect(out.find((s) => s.slug === MANAGED_COCO_SKILL_SLUG)).toBeUndefined();
  });
});

describe('HostSkillsService managed skill manager', () => {
  it('always lists and retrieves the instructions for managing fleet skills', async () => {
    const service = makeService(false);

    const listed = await service.listSkills(host, 'codex');
    expect(listed.skills.find((skill) => skill['slug'] === 'skill-manager')).toMatchObject({
      slug: 'skill-manager',
      managed: true,
      engine: null,
      uri: 'skill://skill-manager',
    });

    const retrieved = await service.retrieve('skill-manager', null, host);
    expect(retrieved).toMatchObject({
      status: 'updated',
      slug: 'skill-manager',
      managed: true,
    });
    expect(String(retrieved['manifest'])).toContain('skill_list');
    expect(String(retrieved['manifest'])).toContain('skill_retrieve');
    expect(String(retrieved['manifest'])).toContain('skill_store');
    expect(String(retrieved['manifest'])).toContain('skill_delete');
    expect(String(retrieved['manifest'])).toMatch(/how Skill management works/i);
    expect(String(retrieved['manifest'])).toContain('Codex `skill-creator`');
    expect(String(retrieved['manifest']).indexOf('skill_list')).toBeLessThan(
      String(retrieved['manifest']).indexOf('skill_retrieve'),
    );
  });

  it.each(['afk', 'context', 'skill-manager'])(
    'does not let host mutations overwrite or delete the managed %s Skill',
    async (slug) => {
      const service = makeService(false);

      await expect(
        service.store({ slug, manifest: 'replacement' }, host),
      ).rejects.toMatchObject({ code: 'managed_skill' });
      await expect(service.deleteSkill(slug, host)).rejects.toMatchObject({
        code: 'managed_skill',
      });
    },
  );
});

describe('HostSkillsService authored skill lifecycle', () => {
  it('creates, updates, soft-deletes, and revives one shared manifest', async () => {
    const db = makeDb(false);
    const service = new HostSkillsService(db as never);
    const firstManifest = '---\nname: deploy-check\ndescription: First\n---\n\nFirst\n';
    const secondManifest = '---\nname: deploy-check\ndescription: Second\n---\n\nSecond\n';

    await expect(
      service.store({ slug: 'deploy-check', manifest: firstManifest, display_name: 'Deploy Check' }, host),
    ).resolves.toMatchObject({
      status: 'created',
      slug: 'deploy-check',
      managed: false,
    });
    expect(db.tables.get(skillsTable)?.[0]).toMatchObject({
      slug: 'deploy-check',
      engine: null,
      sourceHostId: host.id,
      deletedAt: null,
    });

    await expect(
      service.store({ slug: 'deploy-check', manifest: secondManifest, description: 'Second' }, host),
    ).resolves.toMatchObject({ status: 'updated' });

    await expect(service.deleteSkill('deploy-check', host)).resolves.toMatchObject({
      status: 'deleted',
      slug: 'deploy-check',
    });
    await expect(service.retrieve('deploy-check', null, host)).resolves.toMatchObject({
      status: 'deleted',
      slug: 'deploy-check',
    });

    // Storing the same bytes must revive a tombstone instead of reporting a
    // no-op and leaving the Skill deleted.
    await expect(
      service.store({ slug: 'deploy-check', manifest: secondManifest, description: 'Second' }, host),
    ).resolves.toMatchObject({ status: 'updated' });
    await expect(service.retrieve('deploy-check', null, host)).resolves.toMatchObject({
      status: 'updated',
      slug: 'deploy-check',
      manifest: secondManifest,
    });

    await expect(service.deleteSkill('deploy-check', host)).resolves.toMatchObject({ status: 'deleted' });
    await expect(service.deleteSkill('deploy-check', host)).resolves.toMatchObject({ status: 'unchanged' });
    await expect(service.deleteSkill('missing-skill', host)).resolves.toMatchObject({
      status: 'missing',
      slug: 'missing-skill',
    });
  });

  // One upsert serves both store entry points (skill-store.ts): a blank name
  // or description now clears it to null as on the admin side, instead of
  // persisting an empty string.
  it('keeps omitted metadata and clears blank metadata to null', async () => {
    const db = makeDb(false);
    const service = new HostSkillsService(db as never);
    const manifest = '---\nname: meta-check\ndescription: Meta\n---\n\nBody\n';

    await service.store({ slug: 'meta-check', manifest, display_name: 'Meta Check', description: 'Meta' }, host);
    await expect(service.store({ slug: 'meta-check', manifest }, host)).resolves.toMatchObject({ status: 'unchanged' });
    expect(db.tables.get(skillsTable)?.[0]).toMatchObject({ displayName: 'Meta Check', description: 'Meta' });

    await expect(
      service.store({ slug: 'meta-check', manifest, display_name: ' ', description: '' }, host),
    ).resolves.toMatchObject({ status: 'updated' });
    expect(db.tables.get(skillsTable)?.[0]).toMatchObject({ displayName: null, description: null, engine: null });
  });

  it('normalizes an existing engine-scoped manifest to shared fleet scope', async () => {
    const manifest = '---\nname: legacy-skill\ndescription: Legacy\n---\n\nBody\n';
    const db = makeDb(false, [
      skillRow({
        id: 7,
        slug: 'legacy-skill',
        manifest,
        engine: 'codex',
      }),
    ]);
    const service = new HostSkillsService(db as never);

    await expect(
      service.store({ slug: 'legacy-skill', manifest }, host),
    ).resolves.toMatchObject({ status: 'updated' });
    expect(db.tables.get(skillsTable)?.[0]).toMatchObject({
      slug: 'legacy-skill',
      engine: null,
      sourceHostId: host.id,
    });
    await expect(service.retrieve('legacy-skill', null, host, 'claude')).resolves.toMatchObject({
      status: 'updated',
      slug: 'legacy-skill',
      manifest,
    });
    await expect(service.listSkills(host, 'claude')).resolves.toMatchObject({
      skills: expect.arrayContaining([expect.objectContaining({ slug: 'legacy-skill', engine: null })]),
    });
  });

  it('normalizes an existing engine-scoped tombstone to shared fleet scope', async () => {
    const deletedAt = '2026-01-02T00:00:00Z';
    const db = makeDb(false, [
      skillRow({
        id: 8,
        slug: 'legacy-deleted',
        engine: 'codex',
        deletedAt,
      }),
    ]);
    const service = new HostSkillsService(db as never);

    await expect(service.deleteSkill('legacy-deleted', host)).resolves.toMatchObject({
      status: 'deleted',
      slug: 'legacy-deleted',
      deleted_at: deletedAt,
    });
    expect(db.tables.get(skillsTable)?.[0]).toMatchObject({
      slug: 'legacy-deleted',
      engine: null,
      deletedAt,
    });
    await expect(service.retrieve('legacy-deleted', null, host, 'claude')).resolves.toMatchObject({
      status: 'deleted',
      slug: 'legacy-deleted',
      deleted_at: deletedAt,
    });
  });

  it('rejects invalid authored Skill fields instead of coercing them', async () => {
    const service = makeService(false);

    await expect(service.store({ slug: 'blank-manifest', manifest: '   ' }, host)).rejects.toMatchObject({
      extra: { errors: { manifest: ['manifest is required'] } },
    });
    await expect(service.store({ slug: 'path/slug', manifest: 'Body' }, host)).rejects.toMatchObject({
      extra: { errors: { slug: ['slug cannot include path separators'] } },
    });
    await expect(service.store({ slug: 'bad-manifest', manifest: { body: 'no' } }, host)).rejects.toMatchObject({
      extra: { errors: { manifest: ['manifest must be a string'] } },
    });
    await expect(service.store({ slug: ['bad-slug'], manifest: 'Body' }, host)).rejects.toMatchObject({
      extra: { errors: { slug: ['slug must be a string'] } },
    });
    await expect(service.store({ slug: 'bad-display', manifest: 'Body', display_name: 7 }, host)).rejects.toMatchObject({
      extra: { errors: { display_name: ['display_name must be a string'] } },
    });
    await expect(service.store({ slug: 'bad-description', manifest: 'Body', description: {} }, host)).rejects.toMatchObject({
      extra: { errors: { description: ['description must be a string'] } },
    });
  });
});

describe('HostSkillsService authored support files', () => {
  const sha = (text: string) => createHash('sha256').update(text).digest('hex');
  // No `name:` frontmatter, so the rendered SKILL.md differs from the stored
  // manifest -- exactly the case where the two bundle digests diverge.
  const manifest = '# Switch backup\n\nRun scripts/bridge.py.\n';
  const bridge = 'print("bridge")\n';

  it('stores files, reports the bundle digest everywhere and serves them over skill://', async () => {
    const db = makeDb(false);
    const service = new HostSkillsService(db as never);
    const stored = await service.store(
      { slug: 'switch-backup', manifest, files: { 'scripts/bridge.py': bridge, 'README.txt': 'notes' } },
      host,
    );
    const bundleSha = computeSkillBundleDigest([
      { path: 'SKILL.md', sha256: sha(manifest) },
      { path: 'README.txt', sha256: sha('notes') },
      { path: 'scripts/bridge.py', sha256: sha(bridge) },
    ]);
    expect(stored).toMatchObject({ status: 'created', sha256: bundleSha, manifest_sha256: sha(manifest), files: 2 });
    expect(db.tables.get(skillsTable)?.[0]).toMatchObject({ bundleSha256: bundleSha });
    expect(db.tables.get(skillFilesTable)?.map((row) => row['path']).sort()).toEqual(['README.txt', 'scripts/bridge.py']);

    expect((await service.listSkills(host, 'codex')).skills.find((s) => s['slug'] === 'switch-backup')).toMatchObject({
      sha256: bundleSha,
      manifest_sha256: sha(manifest),
      managed: false,
    });
    expect(await service.retrieve('switch-backup', bundleSha, host)).toMatchObject({ status: 'unchanged' });
    await expect(service.retrieveFile('switch-backup', 'scripts/bridge.py', host)).resolves.toMatchObject({
      content: bridge,
      sha256: sha(bridge),
    });

    const resources = new McpResourcesService({
      memories: {} as never,
      projects: { listProjects: async () => ({ projects: [] }) } as never,
      skills: service,
    });
    const uris = (await resources.list(host, 'codex')).map((r) => r.uri);
    expect(uris).toEqual(expect.arrayContaining(['skill://switch-backup', 'skill://switch-backup/scripts/bridge.py']));
    const read = (await resources.read('skill://switch-backup', host, 'codex')) as { contents: Array<{ text: string }> };
    expect(read.contents[0]!.text).toContain('skill://switch-backup/<path>');
  });

  it('reads back every accepted path, including URI-special characters, through the listed URI', async () => {
    const service = new HostSkillsService(makeDb(false) as never);
    const files = { 'notes #1.md': 'hash', 'q?a/100% done.txt': 'percent', 'ümlaut/ä b.py': 'unicode' };
    await service.store({ slug: 'switch-backup', manifest, files }, host);
    const resources = new McpResourcesService({
      memories: {} as never,
      projects: { listProjects: async () => ({ projects: [] }) } as never,
      skills: service,
    });
    const listed = (await resources.list(host, 'codex')).filter((r) => r.uri.startsWith('skill://switch-backup/'));
    expect(listed).toHaveLength(3);
    for (const resource of listed) {
      const path = resource.name.slice('switch-backup/'.length);
      const read = (await resources.read(resource.uri, host, 'codex')) as { contents: Array<{ text: string }> };
      expect(read.contents[0]!.text).toBe(files[path as keyof typeof files]);
    }
  });

  it('ships a directory bundle the wrapper can verify against the rendered SKILL.md', async () => {
    const db = makeDb(false);
    const service = new HostSkillsService(db as never);
    await service.store({ slug: 'switch-backup', manifest, files: { 'scripts/bridge.py': bridge } }, host);
    const item = (await service.bundle(host, 'grok', {})).find((entry) => entry.slug === 'switch-backup')!;
    expect(item.content).toContain('name: switch-backup');
    // The wrapper's checks: SKILL.md against manifest_sha256, the envelope
    // sha256 against the bundle digest over what it writes.
    expect(item.manifest_sha256).toBe(sha(item.content!));
    expect(item.files).toEqual([{ path: 'scripts/bridge.py', sha256: sha(bridge), content: bridge }]);
    expect(item.sha256).toBe(
      computeSkillBundleDigest([
        { path: 'SKILL.md', sha256: sha(item.content!) },
        { path: 'scripts/bridge.py', sha256: sha(bridge) },
      ]),
    );
    expect((await service.bundle(host, 'grok', { 'switch-backup': item.sha256 }))[0]).toMatchObject({
      status: 'unchanged',
    });
  });

  it('keeps files on a manifest-only store, replaces the set when sent and clears it with {}', async () => {
    const db = makeDb(false);
    const service = new HostSkillsService(db as never);
    const first = await service.store({ slug: 'switch-backup', manifest, files: { 'scripts/bridge.py': bridge } }, host);
    await expect(
      service.store({ slug: 'switch-backup', manifest, files: { 'scripts/bridge.py': bridge } }, host),
    ).resolves.toMatchObject({ status: 'unchanged', sha256: first['sha256'] });

    const second = await service.store({ slug: 'switch-backup', manifest: manifest + 'More.\n' }, host);
    expect(second).toMatchObject({ status: 'updated', files: 1 });
    expect(second['sha256']).not.toBe(first['sha256']);
    expect(db.tables.get(skillFilesTable)).toHaveLength(1);

    const third = await service.store(
      { slug: 'switch-backup', manifest: manifest + 'More.\n', files: { 'scripts/bridge.py': 'print(2)\n' } },
      host,
    );
    expect(third).toMatchObject({ status: 'updated', files: 1 });
    expect(db.tables.get(skillFilesTable)?.[0]).toMatchObject({ content: 'print(2)\n' });

    const cleared = await service.store({ slug: 'switch-backup', manifest: manifest + 'More.\n', files: {} }, host);
    expect(cleared).toMatchObject({ status: 'updated', files: 0, sha256: sha(manifest + 'More.\n') });
    expect(db.tables.get(skillFilesTable)).toHaveLength(0);
    expect(db.tables.get(skillsTable)?.[0]).toMatchObject({ bundleSha256: null });
    const item = (await service.bundle(host, 'grok', {}))[0]!;
    expect(item).not.toHaveProperty('files');
    expect(item.sha256).toBe(sha(item.content!));
  });

  it('rejects paths the wrappers would refuse and oversized or non-text files', async () => {
    const service = new HostSkillsService(makeDb(false) as never);
    const errorFor = async (files: unknown) => {
      try {
        await service.store({ slug: 'switch-backup', manifest, files }, host);
      } catch (err) {
        return JSON.stringify((err as { extra?: { errors?: unknown } }).extra?.errors ?? {});
      }
      throw new Error('expected the store to reject');
    };
    for (const path of [
      '../x', '/abs', 'a//b', './a', 'a/./b', 'a/', 'a\\b', 'nul\0x', 'tab\tx', 'SKILL.md', 'skill.MD', '',
      ' lead.txt', 'trail.txt ', 'dir /x.txt',
    ]) {
      expect(await errorFor({ [path]: 'x' })).toMatch(/files/);
    }
    expect(await errorFor({ 'A.txt': 'x', 'a.txt': 'y' })).toMatch(/duplicate/);
    expect(await errorFor({ lib: 'x', 'lib/util.py': 'y' })).toMatch(/file and a directory/);
    expect(await errorFor({ 'a.txt': 3 })).toMatch(/must be a string/);
    expect(await errorFor(['a.txt'])).toMatch(/object/);
    expect(await errorFor({ 'big.txt': 'x'.repeat(512 * 1024 + 1) })).toMatch(/exceeds/);
  });
});

describe('HostSkillsService source-owned skills', () => {
  const revision = 'a'.repeat(40);
  const sourceBase = {
    sourceType: 'github',
    sourceRepository: 'mattpocock/skills',
    sourcePath: 'skills/agentic/SKILL.md',
    sourceRevision: revision,
    sourceLicense: 'MIT',
  };

  function sourceFor(manifest: string, files: Array<{ path: string; sha256: string }> = []) {
    const manifestSha = createHash('sha256').update(manifest).digest('hex');
    return {
      ...sourceBase,
      bundleSha256: computeSkillBundleDigest([{ path: 'SKILL.md', sha256: manifestSha }, ...files]),
    };
  }

  it('Claude MCP tools read scoped manifests and bundled resources without native copies', async () => {
    const manifest = '---\nname: agentic\ndisable-model-invocation: true\n---\n\nSee references/guide.md\n';
    const supportContent = '# Claude guide';
    const supportSha = createHash('sha256').update(supportContent).digest('hex');
    const service = makeService(false, [
      skillRow({ id: 1, slug: 'agentic', engine: 'claude', manifest,
        ...sourceFor(manifest, [{ path: 'references/guide.md', sha256: supportSha }]) }),
      skillRow({ id: 2, slug: 'codex-private', engine: 'codex', manifest: 'Codex-only instructions' }),
      skillRow({ id: 3, slug: 'grok-private', engine: 'grok', manifest: 'Grok-only instructions' }),
    ], [{ id: 1, skillId: 1, path: 'references/guide.md', sha256: supportSha, content: supportContent }]);
    const resources = new McpResourcesService({ memories: {} as never, projects: {} as never, skills: service });
    const registry = new McpToolsRegistry({ memories: {} as never, projects: {} as never, skills: service, resources });
    const call = async (name: string, args: Record<string, unknown>) => {
      const result = await registry.dispatch(name, args, host, 'host', 'claude');
      expect(result.isError).toBe(false);
      const content = result.content as Array<{ text: string }>;
      return JSON.parse(content[0]!.text);
    };
    const listed = await call('skill_list', { engine: 'codex' });
    expect(listed.engine).toBe('claude');
    expect(listed.skills).toContainEqual(expect.objectContaining({ slug: 'agentic', allow_implicit_invocation: false }));
    expect(listed.skills).not.toContainEqual(expect.objectContaining({ slug: 'codex-private' }));
    expect(listed.skills).not.toContainEqual(expect.objectContaining({ slug: 'grok-private' }));
    expect(await call('skill_retrieve', { slug: 'agentic' })).toMatchObject({ manifest });
    const resource = await call('resource_read', { uri: 'skill://agentic' });
    expect(resource.contents[0].text).toContain('skill://agentic/<path>');
    expect(resource.contents[0].text).toContain('See references/guide.md');
    const support = await call('resource_read', { uri: 'skill://agentic/references/guide.md' });
    expect(support.contents[0].text).toBe(supportContent);
    for (const slug of ['codex-private', 'grok-private']) {
      expect(await call('skill_retrieve', { slug })).toMatchObject({ status: 'missing' });
      const hidden = await call('resource_read', { uri: `skill://${slug}` });
      expect(JSON.parse(hidden.contents[0].text)).toMatchObject({ status: 'missing' });
    }
    const hiddenSupport = await registry.dispatch('resource_read', { uri: 'skill://codex-private/guide.md' }, host, 'host', 'claude');
    expect(hiddenSupport.isError).toBe(true);
  });

  it('uses the bundle digest and complete support files in list, retrieve, and Claude bundle responses', async () => {
    const manifest = '---\nname: agentic\ndescription: Agentic\n---\n\nBody\n';
    const supportContent = '# Guide';
    const supportSha = createHash('sha256').update(supportContent).digest('hex');
    const source = sourceFor(manifest, [{ path: 'references/guide.md', sha256: supportSha }]);
    const bundleSha = source.bundleSha256;
    const row = skillRow({ id: 1, slug: 'agentic', manifest, ...source });
    const supportFile = {
      id: 1,
      skillId: 1,
      path: 'references/guide.md',
      sha256: supportSha,
      content: supportContent,
      createdAt: '2026-01-01T00:00:00Z',
      updatedAt: '2026-01-01T00:00:00Z',
    };
    const service = makeService(false, [row], [supportFile]);

    const listed = await service.listSkills(host, 'codex');
    expect(listed.skills.find((item) => item['slug'] === 'agentic')).toMatchObject({
      sha256: bundleSha,
      manifest_sha256: row.sha256,
      bundle_sha256: bundleSha,
      source_type: 'github',
      source_repository: 'mattpocock/skills',
      source_path: 'skills/agentic/SKILL.md',
      source_revision: revision,
      source_license: 'MIT',
      allow_implicit_invocation: true,
      managed: true,
    });

    const unchanged = await service.retrieve('agentic', bundleSha, host);
    expect(unchanged).toMatchObject({
      status: 'unchanged',
      sha256: bundleSha,
      manifest_sha256: row.sha256,
      bundle_sha256: bundleSha,
      managed: true,
    });
    expect(unchanged).not.toHaveProperty('manifest');

    const bundled = await service.bundle(host, 'claude', {});
    expect(bundled.find((item) => item.slug === 'agentic')).toMatchObject({
      sha256: bundleSha,
      status: 'updated',
      content: expect.stringContaining('name: agentic'),
      files: [
        {
          path: 'references/guide.md',
          sha256: supportSha,
          content: supportContent,
        },
      ],
    });
    const cached = await service.bundle(host, 'claude', { agentic: bundleSha });
    expect(cached.find((item) => item.slug === 'agentic')).toEqual({
      slug: 'agentic',
      sha256: bundleSha,
      status: 'unchanged',
    });
  });

  it('rejects host-side overwrite attempts', async () => {
    const manifest = 'Skill body';
    const service = makeService(false, [skillRow({ id: 1, slug: 'agentic', manifest, ...sourceFor(manifest) })]);

    await expect(service.store({ slug: 'agentic', manifest: 'replacement' }, host)).rejects.toMatchObject({
      code: 'managed_skill',
    });
    await expect(service.deleteSkill('agentic', host)).rejects.toMatchObject({
      code: 'managed_skill',
    });
  });

  it('marks disable-model-invocation skills explicit-only', async () => {
    const manifest = '---\nname: explicit\ndisable-model-invocation: true\n---\n\nBody\n';
    const service = makeService(false, [
      skillRow({
        id: 1,
        slug: 'explicit',
        manifest,
        ...sourceFor(manifest),
      }),
    ]);

    const listed = await service.listSkills(host, 'codex');
    expect(listed.skills.find((item) => item['slug'] === 'explicit')).toMatchObject({
      allow_implicit_invocation: false,
    });
    await expect(service.retrieve('explicit', null, host)).resolves.toMatchObject({
      allow_implicit_invocation: false,
    });
  });

  it('lists and retrieves exact support files without accepting traversal paths', async () => {
    const manifest = 'Skill body';
    const supportContent = '# Guide';
    const supportSha = createHash('sha256').update(supportContent).digest('hex');
    const service = makeService(
      false,
      [skillRow({
        id: 7,
        slug: 'agentic',
        manifest,
        ...sourceFor(manifest, [{ path: 'references/guide.md', sha256: supportSha }]),
      })],
      [
        {
          id: 1,
          skillId: 7,
          path: 'references/guide.md',
          sha256: supportSha,
          content: supportContent,
          createdAt: '2026-01-01T00:00:00Z',
          updatedAt: '2026-01-01T00:00:00Z',
        },
      ],
    );

    await expect(service.listFiles('agentic', host)).resolves.toEqual([
      { path: 'references/guide.md', sha256: supportSha },
    ]);
    await expect(service.retrieveFile('agentic', 'references/guide.md', host)).resolves.toEqual({
      path: 'references/guide.md',
      sha256: supportSha,
      content: supportContent,
    });
    await expect(service.retrieveFile('agentic', '../secret', host)).rejects.toMatchObject({
      param: 'path',
    });
  });

  it('takes a repeatable-read consistent snapshot before bundling rows and files', async () => {
    const db = makeDb(false, [skillRow({ id: 1, slug: 'agentic' })]);
    const service = new HostSkillsService(db as never);

    await service.bundle(host, 'claude');

    expect(db.transactions).toContainEqual({
      isolationLevel: 'repeatable read',
      withConsistentSnapshot: true,
    });
  });

  it('rechecks source ownership under a row-or-gap lock before writing', async () => {
    const manifest = 'Skill body';
    const sourceRow = skillRow({
      id: 9,
      slug: 'arrived-during-store',
      manifest,
      ...sourceFor(manifest),
    });
    const db = makeDb(false);
    const originalTransaction = db.transaction.bind(db);
    let injected = false;
    db.transaction = async (callback, config) => {
      if (!injected) {
        injected = true;
        db.tables.set(skillsTable, [sourceRow]);
      }
      return originalTransaction(callback, config);
    };
    const service = new HostSkillsService(db as never);

    await expect(service.store({ slug: 'arrived-during-store', manifest: 'replacement' }, host)).rejects.toMatchObject({
      code: 'managed_skill',
    });
    expect(db.locks.some((lock) => lock.table === skillsTable && lock.strength === 'update')).toBe(true);
    expect(db.inserts.some((insert) => insert.table === skillsTable)).toBe(false);
  });

  it('fails closed when stored source content no longer matches its bundle digest', async () => {
    const manifest = '---\nname: agentic\ndescription: Agentic\n---\n\nBody\n';
    const expectedContent = '# Guide';
    const supportSha = createHash('sha256').update(expectedContent).digest('hex');
    const row = skillRow({
      id: 4,
      slug: 'agentic',
      manifest,
      ...sourceFor(manifest, [{ path: 'guide.md', sha256: supportSha }]),
    });
    const corruptFile = {
      id: 1,
      skillId: 4,
      path: 'guide.md',
      sha256: supportSha,
      content: 'tampered',
      createdAt: '2026-01-01T00:00:00Z',
      updatedAt: '2026-01-01T00:00:00Z',
    };
    const service = makeService(false, [row], [corruptFile]);

    await expect(service.bundle(host, 'claude')).rejects.toMatchObject({ code: 'skill_bundle_invalid' });
    await expect(service.retrieve('agentic', null, host)).rejects.toMatchObject({ code: 'skill_bundle_invalid' });
    await expect(service.listFiles('agentic', host)).rejects.toMatchObject({ code: 'skill_bundle_invalid' });
  });

  it('makes cross-engine direct reads indistinguishable from a missing skill', async () => {
    const manifest = 'Skill body';
    const row = skillRow({
      id: 5,
      slug: 'claude-only',
      manifest,
      engine: 'claude',
      ...sourceFor(manifest),
    });
    const service = makeService(false, [row]);

    await expect(service.retrieve('claude-only', null, host)).resolves.toMatchObject({ status: 'missing' });
    await expect(service.listFiles('claude-only', host)).rejects.toMatchObject({ code: 'skill_not_found' });
    await expect(service.retrieveFile('claude-only', 'guide.md', host)).rejects.toMatchObject({ code: 'skill_not_found' });
    await expect(service.retrieve('claude-only', null, host, 'claude')).resolves.toMatchObject({ status: 'updated' });
    await expect(service.listFiles('claude-only', host, 'claude')).resolves.toEqual([]);
  });
});


describe('root skill manifest file alias', () => {
  it.each(['codex', 'claude', 'grok', 'kimi'] as const)('resolves source-managed SKILL.md backlinks for %s', async engine => {
    const manifest = '---\nname: backlink\ndescription: fixture\n---\n\nCanonical manifest\n';
    const service = makeService(false, [skillRow({ slug: 'backlink', manifest, engine, sourceType: 'github:mattpocock/skills',
      bundleSha256: computeSkillBundleDigest([{ path: 'SKILL.md', sha256: createHash('sha256').update(manifest).digest('hex') }]) })]);
    expect(await service.retrieveFile('backlink', 'SKILL.md', host, engine)).toEqual({
      path: 'SKILL.md', content: manifest, sha256: createHash('sha256').update(manifest).digest('hex'),
    });
    const resources = new McpResourcesService({ skills: service, memories: {} as never, projects: {} as never });
    expect((await resources.read('skill://backlink/SKILL.md', host, engine)).contents[0]).toMatchObject({
      uri: 'skill://backlink/SKILL.md', mimeType: 'text/markdown', text: manifest,
    });
  });

  it('also resolves managed root manifests while retaining engine visibility for stored skills', async () => {
    const service = makeService(false, [skillRow({ slug: 'private-skill', engine: 'claude' })]);
    const root = await service.retrieve('reboot-safe', null, host, 'codex');
    const file = await service.retrieveFile('reboot-safe', 'SKILL.md', host, 'codex');
    expect(file.content).toBe(root.manifest);
    expect(file.sha256).toBe(root.manifest_sha256);
    await expect(service.retrieveFile('private-skill', 'SKILL.md', host, 'grok')).rejects.toMatchObject({ status: 404 });
  });

  it('does not expose missing/deleted root manifests or accept traversal', async () => {
    const service = makeService(false, [skillRow({ slug: 'removed', deletedAt: '2026-10-25T00:00:00Z' })]);
    for (const slug of ['absent', 'removed']) await expect(service.retrieveFile(slug, 'SKILL.md', host)).rejects.toMatchObject({ status: 404 });
    await expect(service.retrieveFile('removed', '../SKILL.md', host)).rejects.toMatchObject({ status: 422 });
  });
});
