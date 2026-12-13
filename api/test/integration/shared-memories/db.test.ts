import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { sql } from 'drizzle-orm';
import { SharedMemoriesService } from '../../../src/services/shared-memories.js';
import { getTestDb, type TestDb } from '../../helpers/test-db.js';
import { sqlOwner, type SqlOwner } from '../../helpers/test-owner.js';
import { splitSqlStatements } from '../../../src/db/migration-sql.js';
import type { Host } from '../../../src/db/schema.js';

/**
 * The only tests that exercise shared memories against real MySQL.
 *
 * The unit suite runs on `db-fake`, which has no unique index and no foreign
 * keys, so slug uniqueness, the revision ledger and the cascade are covered
 * only here. CI runs without a database, so this file skips there. Run it with:
 *
 *   npm run test:db          (TEST_USE_DB=1 + DB_* env)
 *   TEST_USE_DB=1 TEST_DATABASE_URL=mysql://root:pw@127.0.0.1:3306/db \
 *     npx vitest run test/integration
 *
 * The suite applies `0006_add_shared_memories.sql` itself (the file is
 * idempotent), which both makes it self-sufficient and covers the migration —
 * including its backstop for tables created by `drizzle-kit push`, which cannot
 * express FULLTEXT. It splits the file with the production splitter
 * (`src/db/migration-sql.ts`) so this suite cannot pass against a cut of the SQL
 * the real runner would never produce.
 */

const MIGRATION = join(dirname(fileURLToPath(import.meta.url)), '../../../src/db/migrations/0006_add_shared_memories.sql');

const FQDN_A = 'ztest-shared-a.example';
const FQDN_B = 'ztest-shared-b.example';

const handle = await getTestDb();

describe.skipIf(!handle)('shared memories against a real database', () => {
  let db: TestDb;
  let owner: SqlOwner;
  let svc: SharedMemoriesService;
  let hostA: Host;
  let hostB: Host;

  const exec = async (q: string) => db.execute(sql.raw(q));
  const rowsOf = (res: unknown): Array<Record<string, unknown>> => {
    const first = Array.isArray(res) ? (res[0] as unknown) : res;
    return Array.isArray(first) ? (first as Array<Record<string, unknown>>) : [];
  };
  const cleanup = async () => {
    await exec(`DELETE FROM shared_memories WHERE slug LIKE 'ztest-%'`);
    await exec(`DELETE FROM hosts WHERE fqdn IN ('${FQDN_A}', '${FQDN_B}')`);
  };

  beforeAll(async () => {
    db = handle!.db;
    for (const stmt of splitSqlStatements(readFileSync(MIGRATION, 'utf8'))) await exec(stmt);
    await cleanup();

    const now = new Date().toISOString();
    for (const fqdn of [FQDN_A, FQDN_B]) {
      await exec(
        `INSERT INTO hosts (fqdn, api_key, status, created_at, updated_at)
         VALUES ('${fqdn}', SHA2('${fqdn}', 256), 'active', '${now}', '${now}')`,
      );
    }
    const hostRows = rowsOf(await exec(`SELECT id, fqdn FROM hosts WHERE fqdn IN ('${FQDN_A}', '${FQDN_B}') ORDER BY fqdn`));
    hostA = hostRows.find((r) => r['fqdn'] === FQDN_A) as unknown as Host;
    hostB = hostRows.find((r) => r['fqdn'] === FQDN_B) as unknown as Host;

    owner = await sqlOwner(db);
    svc = new SharedMemoriesService(owner.db);
  });

  afterAll(async () => {
    await cleanup();
    owner?.close();
    await handle?.pool.end();
  });

  it('derives chunks from the document', async () => {
    const slug = 'ztest-derived-index';
    const created = await svc.write({ slug, content: 'Legacy searchable tokens.' }, hostA);
    const digest = (created.memory as { sha256: string }).sha256;
    await svc.write({ slug, expected_sha256: digest, content: '# Repair\n\nquartzfreighter operations' }, hostA);
    expect((await svc.search({ query: 'quartzfreighter' })).matches).toMatchObject([{ slug }]);
    expect((await svc.read({ slug, chunk: 0 })).content).toContain('quartzfreighter');
  });

  describe('migration', () => {
    it('is idempotent — re-running changes nothing', async () => {
      const before = rowsOf(
        await exec(
          `SELECT COUNT(*) AS c FROM information_schema.STATISTICS
            WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME LIKE 'shared_memor%'`,
        ),
      );
      for (const stmt of splitSqlStatements(readFileSync(MIGRATION, 'utf8'))) await exec(stmt);
      const after = rowsOf(
        await exec(
          `SELECT COUNT(*) AS c FROM information_schema.STATISTICS
            WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME LIKE 'shared_memor%'`,
        ),
      );
      expect(Number(after[0]!['c'])).toBe(Number(before[0]!['c']));
    });

  });

  describe('storage', () => {
    it('enforces one row per slug across hosts', async () => {
      await svc.write({ slug: 'ztest-unique', content: 'written by alpha' }, hostA);
      await svc.write({ slug: 'ztest-unique', content: 'written by beta' }, hostB);

      const rows = rowsOf(await exec(`SELECT id, content, revision, source_host_id FROM shared_memories WHERE slug = 'ztest-unique'`));
      expect(rows).toHaveLength(1);
      expect(rows[0]!['content']).toBe('written by beta');
      expect(Number(rows[0]!['revision'])).toBe(2);
      expect(Number(rows[0]!['source_host_id'])).toBe(Number((hostB as unknown as { id: number }).id));
    });

    it('treats slugs case-insensitively the same way the unique index does', async () => {
      await svc.write({ slug: 'ztest-Case', content: 'first' }, hostA);
      await svc.write({ slug: 'ZTEST-case', content: 'second' }, hostA);
      const rows = rowsOf(await exec(`SELECT slug, content FROM shared_memories WHERE slug LIKE 'ztest-case'`));
      expect(rows).toHaveLength(1);
      expect(rows[0]!['slug']).toBe('ztest-case');
      expect(rows[0]!['content']).toBe('second');
    });

    it('tiles the document exactly when it is read chunk by chunk', async () => {
      // `write` trims the body, so compare against the trimmed form — that is
      // what was stored and what the chunks must reproduce.
      const body = Array.from({ length: 12 }, (_, i) => `## Section ${i}\n\n${'sentence about the fleet. '.repeat(40)}`)
        .join('\n\n')
        .trim();
      await svc.write({ slug: 'ztest-chunks', content: body, tags: ['ops'] }, hostA);

      const doc = rowsOf(await exec(`SELECT chunk_count, content_length FROM shared_memories WHERE slug = 'ztest-chunks'`))[0]!;
      const count = Number(doc['chunk_count']);
      expect(count).toBeGreaterThan(1);
      const chunks = await Promise.all(Array.from({ length: count }, (_, chunk) => svc.read({ slug: 'ztest-chunks', chunk })));
      expect(chunks[0]!['offset']).toBe(0);
      expect(chunks.map((c) => String(c['content'])).join('')).toBe(body);
      expect(Number(doc['content_length'])).toBe(body.length);
      await expect(svc.read({ slug: 'ztest-chunks', chunk: count })).rejects.toMatchObject({ status: 422 });
    });

    // The FK cascade only exists because 0006 backfills it: `drizzle-kit push`
    // builds these tables from schema.ts, which cannot express a foreign key.
    it('cascades revision rows on hard delete', async () => {
      await svc.write({ slug: 'ztest-cascade', content: 'body text here' }, hostA);
      const id = Number(rowsOf(await exec(`SELECT id FROM shared_memories WHERE slug = 'ztest-cascade'`))[0]!['id']);
      await exec(`DELETE FROM shared_memories WHERE id = ${id}`);

      expect(rowsOf(await exec(`SELECT id FROM shared_memory_revisions WHERE memory_id = ${id}`))).toHaveLength(0);
      await owner.sync();
    });

    // Regression: a soft delete advances the revision ledger, so it must advance
    // the row's own counter too. When it did not, the revive below recomputed a
    // revision the ledger already held and the write died on
    // uniq_shared_memory_revision. db-fake enforces no unique keys, so only a
    // real database can catch this.
    it('survives write -> soft delete -> write on the same slug', async () => {
      await svc.write({ slug: 'ztest-revive', content: 'first body' }, hostA);
      await svc.delete({ slug: 'ztest-revive' }, hostA);
      const revived = (await svc.write({ slug: 'ztest-revive', content: 'second body' }, hostB)) as Record<string, unknown>;

      expect(revived['status']).toBe('created');
      const rows = rowsOf(await exec(`SELECT id, content, revision, deleted_at FROM shared_memories WHERE slug = 'ztest-revive'`));
      expect(rows).toHaveLength(1);
      expect(rows[0]!['content']).toBe('second body');
      expect(rows[0]!['deleted_at']).toBeNull();

      const ledger = rowsOf(await exec(`SELECT revision, op FROM shared_memory_revisions WHERE memory_id = ${Number(rows[0]!['id'])} ORDER BY revision`));
      expect(ledger.map((r) => r['op'])).toEqual(['create', 'delete', 'create']);
      expect(ledger.map((r) => Number(r['revision']))).toEqual([1, 2, 3]);

      // And the revived document is searchable again, with only its new body.
      const found = (await svc.search({ query: 'body', limit: 50 })) as { matches: Array<Record<string, unknown>> };
      expect(found.matches.filter((m) => m['slug'] === 'ztest-revive').map((m) => m['excerpt'])).toEqual(['second body']);
    });

    // Listings must not select the 1 MiB body — they select LEFT(content, n)
    // instead. db-fake ignores projections and returns whole rows, so a
    // projection mistake is invisible to the unit suite: only a real query can
    // show an empty preview for a document that has no summary.
    it('previews a summary-less document without selecting its body', async () => {
      const body = ('PREVIEWMARKER opening sentence. ' + 'filler text. '.repeat(20_000)).trim();
      await svc.write({ slug: 'ztest-preview', content: body }, hostA);

      const out = (await svc.list({ prefix: 'ztest-preview', limit: 5 })) as { memories: Array<Record<string, unknown>> };
      const found = out.memories.find((m) => m['slug'] === 'ztest-preview')!;
      expect(String(found['preview'])).toContain('PREVIEWMARKER');
      expect(found).not.toHaveProperty('content');
      expect(found['content_length']).toBe(body.length);

      // resources/list uses the same projection.
      const recent = await svc.listRecent(200);
      const viaResource = recent.find((m) => m.slug === 'ztest-preview')!;
      expect(viaResource.preview).toContain('PREVIEWMARKER');
    });

    it('returns bodies only for the requested page when include_content is set', async () => {
      await svc.write({ slug: 'ztest-inline', content: 'inline body text' }, hostA);
      const out = (await svc.list({ prefix: 'ztest-inline', limit: 5, include_content: true })) as {
        limit: number;
        memories: Array<Record<string, unknown>>;
      };
      expect(out.memories[0]!['content']).toBe('inline body text');
      // include_content clamps the page size hard.
      const clamped = (await svc.list({ prefix: 'ztest-', limit: 200, include_content: true })) as { limit: number };
      expect(clamped.limit).toBe(20);
    });

    // `append` promises multi-writer safety in its tool description, the skill
    // text and the docs. Read-modify-write without a lock quietly breaks that:
    // both writers read the same base, both merge, and the second UPDATE wins
    // with no error and one writer's text simply gone.
    it('keeps both writers’ text when two appends race', async () => {
      await svc.write({ slug: 'ztest-race', content: 'base body' }, hostA);
      const results = await Promise.allSettled([
        svc.append({ slug: 'ztest-race', content: 'alpha addition' }, hostA),
        svc.append({ slug: 'ztest-race', content: 'beta addition' }, hostB),
      ]);
      expect(results.filter((r) => r.status === 'rejected')).toHaveLength(0);

      const body = String(rowsOf(await exec(`SELECT content FROM shared_memories WHERE slug = 'ztest-race'`))[0]!['content']);
      expect(body).toContain('alpha addition');
      expect(body).toContain('beta addition');
    });

    it.each([
      ['codex', 'claude'],
      ['claude', 'grok'],
      ['grok', 'kimi'],
      ['kimi', 'codex'],
    ] as const)('rejects one of two same-digest replacements from %s and %s', async (engineA, engineB) => {
      const slug = `ztest-cas-${engineA}-${engineB}`;
      const created = await svc.write({ slug, content: 'base body', title: 'Keep this title', tags: ['ops'] }, hostA);
      const expected = (created['memory'] as { sha256: string }).sha256;
      const results = await Promise.allSettled([
        svc.write({ slug, content: 'alpha replacement', expected_sha256: expected }, hostA, engineA),
        svc.write({ slug, content: 'beta replacement', expected_sha256: expected }, hostB, engineB),
      ]);
      expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
      const rejected = results.find((result) => result.status === 'rejected');
      expect(rejected?.status === 'rejected' && rejected.reason).toMatchObject({ code: 'shared_memory_conflict' });

      const doc = rowsOf(await exec(`SELECT id, content, revision, title FROM shared_memories WHERE slug = '${slug}'`))[0]!;
      expect(['alpha replacement', 'beta replacement']).toContain(doc['content']);
      expect(Number(doc['revision'])).toBe(2);
      expect(doc['title']).toBe('Keep this title');
      expect(await svc.read({ slug, chunk: 0 })).toMatchObject({ content: doc['content'], memory: { revision: 2 } });
      const ledger = rowsOf(await exec(`SELECT revision, op, prev_content FROM shared_memory_revisions WHERE memory_id = ${Number(doc['id'])} ORDER BY revision`));
      expect(ledger).toHaveLength(2);
      expect(ledger[1]).toMatchObject({ revision: 2, op: 'replace', prev_content: 'base body' });
    });

    it('serializes an append against a replacement with an expected digest', async () => {
      const slug = 'ztest-append-replace';
      const created = await svc.write({ slug, content: 'base body' }, hostA);
      const expected = (created['memory'] as { sha256: string }).sha256;
      const [append, replace] = await Promise.allSettled([
        svc.append({ slug, content: 'appended text' }, hostA),
        svc.write({ slug, content: 'replacement body', expected_sha256: expected }, hostB),
      ]);
      expect(append.status).toBe('fulfilled');
      const doc = rowsOf(await exec(`SELECT content, revision FROM shared_memories WHERE slug = '${slug}'`))[0]!;
      if (replace.status === 'fulfilled') {
        expect(doc['content']).toBe('replacement body\n\nappended text');
        expect(Number(doc['revision'])).toBe(3);
      } else {
        expect(replace.reason).toMatchObject({ code: 'shared_memory_conflict' });
        expect(doc['content']).toBe('base body\n\nappended text');
        expect(Number(doc['revision'])).toBe(2);
      }
    });

    it('preserves last-writer-wins for concurrent replacements without a digest', async () => {
      await svc.write({ slug: 'ztest-unconditional', content: 'base body' }, hostA);
      const results = await Promise.allSettled([
        svc.write({ slug: 'ztest-unconditional', content: 'alpha body' }, hostA),
        svc.write({ slug: 'ztest-unconditional', content: 'beta body' }, hostB),
      ]);
      expect(results.every((result) => result.status === 'fulfilled')).toBe(true);
      const doc = rowsOf(await exec(`SELECT id, content, revision FROM shared_memories WHERE slug = 'ztest-unconditional'`))[0]!;
      expect(['alpha body', 'beta body']).toContain(doc['content']);
      expect(Number(doc['revision'])).toBe(3);
      expect(await svc.read({ slug: 'ztest-unconditional', chunk: 0 })).toMatchObject({ content: doc['content'], memory: { revision: 3 } });
    });

    it('retries concurrent creates of a new slug without losing an append', async () => {
      const results = await Promise.allSettled([
        svc.append({ slug: 'ztest-create-race', content: 'alpha body' }, hostA),
        svc.append({ slug: 'ztest-create-race', content: 'beta body' }, hostB),
      ]);
      expect(results.filter((result) => result.status === 'rejected')).toHaveLength(0);
      const doc = rowsOf(await exec(`SELECT content, revision FROM shared_memories WHERE slug = 'ztest-create-race'`))[0]!;
      expect(doc['content']).toContain('alpha body');
      expect(doc['content']).toContain('beta body');
      expect(Number(doc['revision'])).toBe(2);
    });

    // Reusing a revision the ledger already holds collides on
    // uniq_shared_memory_revision and would fail EVERY later write to the slug.
    // The owner learns the ledger when it starts.
    it('recovers a slug with revisions ahead of the document', async () => {
      const slug = 'ztest-wedge';
      await svc.write({ slug, content: 'body one' }, hostA);
      await exec(
        `INSERT INTO shared_memory_revisions (memory_id, revision, op, content_sha256, content_length, delta_length, created_at)
         SELECT id, 4, 'delete', content_sha256, 0, 0, '2026-07-27T00:00:00Z' FROM shared_memories WHERE slug = '${slug}'`,
      );
      await owner.sync();

      expect(await svc.write({ slug, content: 'body two' }, hostA)).toMatchObject({ status: 'updated', revision: 5 });
      expect((await svc.read({ slug })).content).toBe('body two');
    });

    // A heading-dense document is legal (under 1 MiB) but produces far more than
    // the structural chunk budget. The chunker used to hand the whole remainder
    // back as one final, oversized chunk.
    it('stores a heading-dense document that overruns the structural chunk budget', async () => {
      const body = Array.from({ length: 2016 }, () => '## S\n' + 'y'.repeat(515))
        .join('\n')
        .slice(0, 1_048_576)
        .trim();
      const out = (await svc.write({ slug: 'ztest-dense', content: body }, hostA)) as Record<string, unknown>;
      expect(out['status']).toBe('created');

      const count = (out['memory'] as { chunk_count: number }).chunk_count;
      expect(count).toBeGreaterThan(1000);
      const last = await svc.read({ slug: 'ztest-dense', chunk: count - 1 });
      expect(String(last['content']).length).toBeLessThanOrEqual(4000);
      expect(body.endsWith(String(last['content']))).toBe(true);
    });

    it('stores a 1 MiB document and reads a window out of it', async () => {
      const body = 'lorem ipsum dolor sit amet consectetur. '.repeat(27_000).slice(0, 1_048_576);
      expect(body).toHaveLength(1_048_576);
      await svc.write({ slug: 'ztest-big', content: body }, hostA);

      const out = (await svc.read({ slug: 'ztest-big', offset: 500_000, max_chars: 1000 })) as Record<string, unknown>;
      expect(out['content']).toBe(body.slice(500_000, 501_000));
      expect(out['truncated']).toBe(true);
      expect((out['memory'] as Record<string, unknown>)['content_length']).toBe(1_048_576);
    });
  });

  describe('search', () => {
    beforeAll(async () => {
      await svc.write(
        {
          slug: 'ztest-search-crane',
          title: 'Crane deployment',
          content: '# Crane\n\nDeployment to crane uses explicit paths.\n\n## Rollback\n\nRollback restores the previous image tag.',
          tags: ['deployment', 'crane'],
        },
        hostA,
      );
      await svc.write(
        {
          slug: 'ztest-search-auth',
          title: 'Auth bootstrap',
          content: '# Bootstrap\n\nCanonical authentication payload validation happens before storage.',
          tags: ['authentication'],
        },
        hostB,
      );
    });

    it('ranks chunk hits by score and points at the matching passage', async () => {
      const out = (await svc.search({ query: 'rollback', limit: 5 })) as {
        matches: Array<Record<string, unknown>>;
      };

      expect(out.matches.length).toBeGreaterThan(0);
      const top = out.matches[0]!;
      expect(top['slug']).toBe('ztest-search-crane');
      expect(Number(top['score'])).toBeGreaterThan(0);
      expect(String(top['excerpt']).toLowerCase()).toContain('rollback');
      expect(String(top['uri'])).toMatch(/^shared:\/\/ztest-search-crane#\d+$/);
    });

    it('finds a document written by another host — nothing is host-scoped', async () => {
      const out = (await svc.search({ query: 'authentication', limit: 5 })) as { matches: Array<Record<string, unknown>> };
      expect(out.matches.map((m) => m['slug'])).toContain('ztest-search-auth');
    });

    it('AND-filters by tag', async () => {
      const out = (await svc.search({ query: 'deployment', tags: ['crane'], limit: 5 })) as {
        matches: Array<Record<string, unknown>>;
      };
      expect(out.matches.every((m) => m['slug'] === 'ztest-search-crane')).toBe(true);
    });

    it('folds hits into documents in documents mode', async () => {
      const out = (await svc.search({ query: 'crane rollback deployment', mode: 'documents', limit: 5 })) as {
        matches: Array<Record<string, unknown>>;
      };
      const slugs = out.matches.map((m) => m['slug']);
      expect(new Set(slugs).size).toBe(slugs.length);
      expect(slugs).toContain('ztest-search-crane');
    });

    it('never returns a soft-deleted document', async () => {
      await svc.write({ slug: 'ztest-search-gone', content: 'transient vocabulary marker zqxjv', title: 'gone' }, hostA);
      const before = (await svc.search({ query: 'zqxjv', limit: 5 })) as { matches: unknown[] };
      expect(before.matches.length).toBeGreaterThan(0);

      await svc.delete({ slug: 'ztest-search-gone' }, hostA);
      const after = (await svc.search({ query: 'zqxjv', limit: 5 })) as { matches: unknown[] };
      expect(after.matches).toHaveLength(0);
    });

  });

  describe('listing', () => {
    it('lists the corpus with no query and reports a total', async () => {
      const out = (await svc.list({ prefix: 'ztest-', limit: 100 })) as {
        count: number;
        total: number;
        memories: Array<Record<string, unknown>>;
      };
      expect(out.count).toBeGreaterThan(0);
      expect(out.total).toBeGreaterThanOrEqual(out.count);
      expect(out.memories.every((m) => String(m['slug']).startsWith('ztest-'))).toBe(true);
    });

    it('orders by recency', async () => {
      await svc.write({ slug: 'ztest-order-old', content: 'older document' }, hostA);
      await new Promise((r) => setTimeout(r, 1100)); // updated_at has second precision
      await svc.write({ slug: 'ztest-order-new', content: 'newer document' }, hostA);

      const out = (await svc.list({ prefix: 'ztest-order-', limit: 10 })) as { memories: Array<Record<string, unknown>> };
      expect(out.memories.map((m) => m['slug'])).toEqual(['ztest-order-new', 'ztest-order-old']);
    });
  });
});
