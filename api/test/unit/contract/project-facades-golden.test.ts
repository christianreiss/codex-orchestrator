import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  logs,
  coordProjectEvents,
  coordProjectFeedback,
  coordProjectFiles,
  coordProjectMemories,
  coordProjectNotes,
  coordProjects,
} from '../../../src/db/schema.js';
import type { Host } from '../../../src/db/schema.js';
import { HostProjectsService } from '../../../src/services/host-projects.js';
import { ProjectContentService } from '../../../src/services/project-content.js';
import { ProjectsService } from '../../../src/services/projects.js';
import { wsPublisher } from '../../../src/ws/publisher.js';
import { createDbFake, type DbFake } from '../../helpers/db-fake.js';

/**
 * Golden wire output of the two project facades.
 *
 * MCP reaches projects through `HostProjectsService`; the console, Chatty and
 * connectors through `ProjectsService` + `ProjectContentService`. Both write
 * the same rows, each with its own wire shape, events and error shape. This
 * records, for one fixed script per facade, every return value, every thrown
 * error, every WS event and the project event and audit rows left behind, so a
 * refactor that moves their shared parts has to leave both answers identical.
 *
 * Timestamps are replaced; ids come from the fake's counters and are stable.
 * The duplicate-slug answer is left out on purpose: its code is aligned in a
 * separate, deliberate change.
 */

const TS = /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z?/g;

function scrub(value: unknown): unknown {
  return JSON.parse(JSON.stringify(value ?? null).replace(TS, '<ts>'));
}

function makeDb(): DbFake {
  const db = createDbFake();
  for (const table of [coordProjects, coordProjectNotes, coordProjectFiles, coordProjectFeedback, coordProjectMemories, coordProjectEvents, logs]) {
    db.tables.set(table, []);
  }
  db.syncOwner();
  return db;
}

interface Step {
  step: string;
  result?: unknown;
  error?: unknown;
}

async function run(steps: Step[], step: string, call: () => Promise<unknown>): Promise<unknown> {
  try {
    const result = await call();
    steps.push({ step, result: scrub(result) });
    return result;
  } catch (err) {
    const e = err as { status?: number; toJSON?: () => unknown; message?: string };
    steps.push({ step, error: scrub({ status: e.status ?? null, body: e.toJSON ? e.toJSON() : String(e.message) }) });
    return null;
  }
}

let published: Array<[string, unknown]> = [];
beforeEach(() => {
  published = [];
  vi.spyOn(wsPublisher, 'publish').mockImplementation(((type: string, payload: unknown) => {
    published.push([type, scrub(payload)]);
  }) as never);
});
afterEach(() => {
  vi.restoreAllMocks();
});

function render(db: DbFake, steps: Step[]): string {
  return JSON.stringify(
    {
      steps,
      ws: published,
      events: scrub(db.tables.get(coordProjectEvents)),
      audit: scrub(db.tables.get(logs)),
    },
    null,
    2,
  ) + '\n';
}

const LONG_ROSTER = 'r'.repeat(65536);

describe('project facades golden', () => {
  it('records the host (MCP) facade', async () => {
    const db = makeDb();
    const host = { id: 5, fqdn: 'golden.example' } as unknown as Host;
    const svc = new HostProjectsService(db as never);
    const steps: Step[] = [];

    await run(steps, 'create', () =>
      svc.createProject({ slug: 'golden', about: { title: ' Golden ', n: 1, keep: true }, roster_markdown: ' # Roster ' }, host),
    );
    await run(steps, 'update about (merge)', () => svc.updateProject('golden', { about: { description: ' d ' } }, host));
    await run(steps, 'update about (replace)', () => svc.updateProject('golden', { about: { title: 'T' }, replace: true }, host));
    await run(steps, 'update roster', () => svc.updateProject('golden', { roster_markdown: ' # R2 ' }, host));
    await run(steps, 'update nothing', () => svc.updateProject('golden', {}, host));
    await run(steps, 'archive', () => svc.archiveProject('golden', { reason: 'done' }, host));
    await run(steps, 'archive again', () => svc.archiveProject('golden', {}, host));
    await run(steps, 'unarchive', () => svc.unarchiveProject('golden', host));
    await run(steps, 'note create', () => svc.upsertNote('golden', null, { header: ' H ', body: ' B ' }, host));
    await run(steps, 'note update', () => svc.upsertNote('golden', 1, { header: 'H2', body: 'B2' }, host));
    await run(steps, 'note list', () => svc.listNotes('golden'));
    await run(steps, 'note delete', () => svc.deleteNote('golden', 1, host));
    await run(steps, 'note delete missing', () => svc.deleteNote('golden', 1, host));
    await run(steps, 'file upsert', () =>
      svc.upsertFile('golden', { stored_name: 'docs//a\\b.txt', content: 'hello', description: ' desc ' }, host),
    );
    await run(steps, 'file read by name', () => svc.readFile('golden', { storedName: 'docs/a/b.txt' }));
    await run(steps, 'file read window', () => svc.readFile('golden', { id: 1, offset: 1, limit: 2 }));
    await run(steps, 'file delete', () => svc.deleteFile('golden', 1, host));
    await run(steps, 'feedback create', () => svc.createFeedback('golden', { type: 'Bug', title: ' T ', body: ' B ' }, host));
    await run(steps, 'feedback update', () => svc.updateFeedback('golden', 1, { status: 'resolved' }, host));
    await run(steps, 'feedback list', () => svc.listFeedback('golden'));
    await run(steps, 'changes', () => svc.listChanges('golden', 0));
    await run(steps, 'changes preview', () => svc.listChanges('golden', 0, { payloads: 'preview' }));

    await run(steps, 'reject empty slug', () => svc.createProject({ slug: '' }, host));
    await run(steps, 'reject bad slug', () => svc.createProject({ slug: '-bad slug' }, host));
    await run(steps, 'reject about array', () => svc.createProject({ slug: 'other', about: [1] }, host));
    await run(steps, 'reject long roster', () => svc.updateProject('golden', { roster_markdown: LONG_ROSTER }, host));
    await run(steps, 'reject note header', () => svc.upsertNote('golden', null, { header: ' ', body: 'B' }, host));
    await run(steps, 'reject note body', () => svc.upsertNote('golden', null, { header: 'H' }, host));
    await run(steps, 'reject file name', () => svc.upsertFile('golden', { stored_name: ' ', content: 'x' }, host));
    await run(steps, 'reject file dot segment', () => svc.upsertFile('golden', { stored_name: 'a/../b', content: 'x' }, host));
    await run(steps, 'reject file content', () => svc.upsertFile('golden', { stored_name: 'a.txt' }, host));
    await run(steps, 'reject file encoding', () => svc.upsertFile('golden', { stored_name: 'a.txt', content: 'x', encoding: 'rot13' }, host));
    await run(steps, 'reject feedback type', () => svc.createFeedback('golden', { type: 'wish', title: 'T', body: 'B' }, host));
    await run(steps, 'reject feedback title', () => svc.createFeedback('golden', { type: 'bug', body: 'B' }, host));
    await run(steps, 'reject feedback status', () => svc.updateFeedback('golden', 1, { status: 'later' }, host));
    await run(steps, 'reject feedback empty patch', () => svc.updateFeedback('golden', 1, {}, host));
    await run(steps, 'reject todo title', () => svc.createTodo('golden', { title: ' ' }, host));
    await run(steps, 'missing project', () => svc.listNotes('nope'));

    await expect(render(db, steps)).toMatchFileSnapshot('golden/project-facade.host.json');
  });

  it('records the console facade', async () => {
    const db = makeDb();
    const projects = new ProjectsService(db as never);
    const content = new ProjectContentService(db as never, projects);
    const steps: Step[] = [];

    await run(steps, 'create', () =>
      projects.create({ slug: 'golden', about: { title: ' Golden ', n: 1, keep: true }, roster_markdown: ' # Roster ' }),
    );
    await run(steps, 'update about', () => projects.updateAbout('golden', { about: { description: ' d ' } }));
    await run(steps, 'update about (bare body)', () => projects.updateAbout('golden', { title: 'T' }));
    await run(steps, 'update roster', () => projects.updateRoster('golden', { roster_markdown: ' # R2 ' }));
    await run(steps, 'update roster (markdown alias)', () => projects.updateRoster('golden', { markdown: '# R3' }));
    await run(steps, 'archive', () => projects.setArchived('golden', true));
    await run(steps, 'archive again', () => projects.setArchived('golden', true));
    await run(steps, 'unarchive', () => projects.setArchived('golden', false));
    await run(steps, 'note create', () => content.upsertNote('golden', null, { header: ' H ', body: ' B ' }));
    await run(steps, 'note update', () => content.upsertNote('golden', 1, { header: 'H2', body: 'B2' }));
    await run(steps, 'note list', () => content.listNotes('golden'));
    await run(steps, 'note delete', () => content.deleteNote('golden', 1));
    await run(steps, 'note delete missing', () => content.deleteNote('golden', 1));
    await run(steps, 'file upsert', () =>
      content.upsertFile('golden', { stored_name: 'docs//a\\b.txt', content: 'hello', description: ' desc ' }),
    );
    await run(steps, 'file list', () => content.listFiles('golden'));
    await run(steps, 'file delete', () => content.deleteFile('golden', 1));
    await run(steps, 'feedback create', () => content.createFeedback('golden', { type: 'Bug', title: ' T ', body: ' B ' }));
    await run(steps, 'feedback update', () => content.updateFeedback('golden', 1, { status: 'resolved', title: ' T2 ' }));
    await run(steps, 'feedback list', () => content.listFeedback('golden'));
    await run(steps, 'changes', () => projects.listChanges('golden', 0));

    await run(steps, 'reject empty slug', () => projects.create({ slug: '' }));
    await run(steps, 'reject bad slug', () => projects.create({ slug: '-bad slug' }));
    await run(steps, 'reject about array', () => projects.create({ slug: 'other', about: [1] }));
    await run(steps, 'reject long roster', () => projects.updateRoster('golden', { roster_markdown: LONG_ROSTER }));
    await run(steps, 'reject note header', () => content.upsertNote('golden', null, { header: ' ', body: 'B' }));
    await run(steps, 'reject note body', () => content.upsertNote('golden', null, { header: 'H' }));
    await run(steps, 'reject file name', () => content.upsertFile('golden', { stored_name: ' ', content: 'x' }));
    await run(steps, 'reject file dot segment', () => content.upsertFile('golden', { stored_name: 'a/../b', content: 'x' }));
    await run(steps, 'reject file content', () => content.upsertFile('golden', { stored_name: 'a.txt' }));
    await run(steps, 'reject file encoding', () => content.upsertFile('golden', { stored_name: 'a.txt', content: 'x', encoding: 'rot13' }));
    await run(steps, 'reject feedback type', () => content.createFeedback('golden', { type: 'wish', title: 'T', body: 'B' }));
    await run(steps, 'reject feedback title', () => content.createFeedback('golden', { type: 'bug', body: 'B' }));
    await run(steps, 'reject feedback status', () => content.updateFeedback('golden', 1, { status: 'later' }));
    await run(steps, 'reject feedback empty patch', () => content.updateFeedback('golden', 1, {}));
    await run(steps, 'reject feedback blank title', () => content.updateFeedback('golden', 1, { title: ' ' }));
    await run(steps, 'missing project', () => content.listNotes('nope'));

    await expect(render(db, steps)).toMatchFileSnapshot('golden/project-facade.console.json');
  });
});
