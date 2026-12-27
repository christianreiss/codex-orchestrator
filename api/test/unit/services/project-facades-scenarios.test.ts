import { describe, expect, it } from 'vitest';
import {
  coordProjectEvents,
  coordProjectFeedback,
  coordProjectFiles,
  coordProjectMemories,
  coordProjectNotes,
  coordProjects,
  logs,
} from '../../../src/db/schema.js';
import type { Host } from '../../../src/db/schema.js';
import { ApiError } from '../../../src/http/errors.js';
import { HostProjectsService } from '../../../src/services/host-projects.js';
import { ProjectContentService } from '../../../src/services/project-content.js';
import { ProjectsService } from '../../../src/services/projects.js';
import { createDbFake, type DbFake } from '../../helpers/db-fake.js';

/**
 * One scenario table, run through both project facades. MCP reaches projects
 * through `HostProjectsService`, the console through `ProjectsService` and
 * `ProjectContentService`; both must accept the same input as the same stored
 * value and refuse the same input on the same field. Only the error shape may
 * differ: the console names the first field as `param`, MCP lists every field
 * under `errors`.
 */

type Outcome = { accepted: unknown } | { rejected: string; status: number; code: string };

interface Facades {
  host: HostProjectsService;
  projects: ProjectsService;
  content: ProjectContentService;
}

const HOST = { id: 5, fqdn: 'scenario.example' } as unknown as Host;

function facades(): Facades {
  const db: DbFake = createDbFake();
  db.tables.set(coordProjects, [{
    id: 1,
    slug: 'demo',
    aboutJson: null,
    rosterMarkdown: '',
    latestEventSeq: 0,
    createdAt: '2026-12-01T08:00:00Z',
    updatedAt: '2026-12-01T08:00:00Z',
    archivedAt: null,
  }]);
  for (const table of [coordProjectNotes, coordProjectFiles, coordProjectFeedback, coordProjectMemories, coordProjectEvents, logs]) {
    db.tables.set(table, []);
  }
  db.syncOwner();
  const projects = new ProjectsService(db as never);
  return { host: new HostProjectsService(db as never), projects, content: new ProjectContentService(db as never, projects) };
}

/** The first field a facade's validation error names, whichever shape it has. */
function firstField(err: ApiError): string {
  const errors = (err.extra?.['errors'] ?? null) as Record<string, string[]> | null;
  return errors ? Object.keys(errors)[0]! : err.param ?? '(none)';
}

async function outcome(call: () => Promise<unknown>, pick: (result: Record<string, unknown>) => unknown): Promise<Outcome> {
  try {
    return { accepted: pick((await call()) as Record<string, unknown>) };
  } catch (err) {
    if (!(err instanceof ApiError)) throw err;
    return { rejected: firstField(err), status: err.status, code: err.code };
  }
}

interface Scenario {
  name: string;
  host: (f: Facades) => Promise<unknown>;
  console: (f: Facades) => Promise<unknown>;
  pick: (result: Record<string, unknown>) => unknown;
  /** What both facades must answer. */
  expected: Outcome;
}

const projectFields = (r: Record<string, unknown>) => {
  const project = r['project'] as Record<string, unknown>;
  return { slug: project['slug'], about: project['about'], roster: project['roster_markdown'] };
};
const create = (payload: Record<string, unknown>): Pick<Scenario, 'host' | 'console' | 'pick'> => ({
  host: (f) => f.host.createProject(payload, HOST),
  console: (f) => f.projects.create(payload),
  pick: projectFields,
});
const about = (value: unknown): Pick<Scenario, 'host' | 'console' | 'pick'> => ({
  host: (f) => f.host.updateProject('demo', { about: value, replace: true }, HOST),
  console: (f) => f.projects.updateAbout('demo', { about: value, replace: true }),
  pick: (r) => r['about'],
});
/** Two writes in a row: what the first one stored must survive the second. */
const aboutTwice = (first: unknown, second: unknown): Pick<Scenario, 'host' | 'console' | 'pick'> => ({
  host: async (f) => { await f.host.updateProject('demo', { about: first }, HOST); return f.host.updateProject('demo', { about: second }, HOST); },
  console: async (f) => { await f.projects.updateAbout('demo', { about: first }); return f.projects.updateAbout('demo', { about: second }); },
  pick: (r) => r['about'],
});
const roster = (value: unknown): Pick<Scenario, 'host' | 'console' | 'pick'> => ({
  host: (f) => f.host.updateProject('demo', { roster_markdown: value }, HOST),
  console: (f) => f.projects.updateRoster('demo', { roster_markdown: value }),
  pick: (r) => r['roster_markdown'],
});
const note = (payload: Record<string, unknown>): Pick<Scenario, 'host' | 'console' | 'pick'> => ({
  host: (f) => f.host.upsertNote('demo', null, payload, HOST),
  console: (f) => f.content.upsertNote('demo', null, payload),
  pick: (r) => {
    const n = r['note'] as Record<string, unknown>;
    return { header: n['header'], body: n['body'] };
  },
});
const file = (payload: Record<string, unknown>): Pick<Scenario, 'host' | 'console' | 'pick'> => ({
  host: (f) => f.host.upsertFile('demo', payload, HOST),
  console: (f) => f.content.upsertFile('demo', payload),
  pick: (r) => {
    const v = r['file'] as Record<string, unknown>;
    return { name: v['stored_name'], description: v['description'], mime: v['mime_type'], encoding: v['content_encoding'] };
  },
});
const feedback = (payload: Record<string, unknown>): Pick<Scenario, 'host' | 'console' | 'pick'> => ({
  host: (f) => f.host.createFeedback('demo', payload, HOST),
  console: (f) => f.content.createFeedback('demo', payload),
  pick: (r) => {
    const v = r['feedback'] as Record<string, unknown>;
    return { type: v['type'], title: v['title'], body: v['body'] };
  },
});
const triage = (payload: Record<string, unknown>): Pick<Scenario, 'host' | 'console' | 'pick'> => ({
  host: async (f) => {
    await f.host.createFeedback('demo', { type: 'bug', title: 'T', body: 'B' }, HOST);
    return f.host.updateFeedback('demo', 1, payload, HOST);
  },
  console: async (f) => {
    await f.content.createFeedback('demo', { type: 'bug', title: 'T', body: 'B' });
    return f.content.updateFeedback('demo', 1, payload);
  },
  pick: (r) => {
    const v = r['feedback'] as Record<string, unknown>;
    return { status: v['status'], type: v['type'], title: v['title'] };
  },
});

const invalid = (field: string): Outcome => ({ rejected: field, status: 422, code: 'validation_failed' });

const SCENARIOS: Scenario[] = [
  { name: 'project: trimmed about and roster', ...create({ slug: 'p1', about: { title: ' T ', '': 'dropped' }, roster_markdown: ' # R ' }), expected: { accepted: { slug: 'p1', about: { title: 'T' }, roster: '# R' } } },
  { name: 'project: numeric slug', ...create({ slug: 42 }), expected: { accepted: { slug: '42', about: null, roster: '' } } },
  { name: 'project: missing slug', ...create({}), expected: invalid('slug') },
  { name: 'project: slug with a space', ...create({ slug: 'a b' }), expected: invalid('slug') },
  { name: 'project: object slug', ...create({ slug: { s: 1 } }), expected: invalid('slug') },
  { name: 'project: about array', ...create({ slug: 'p2', about: ['x'] }), expected: invalid('about') },
  // The messages differ (`Project already exists` over MCP, `slug already exists` in
  // the console); the code is what callers branch on.
  { name: 'project: slug taken', ...create({ slug: 'demo' }), expected: { rejected: '(none)', status: 409, code: 'project_slug_taken' } },
  { name: 'project: missing', host: (f) => f.host.updateProject('nope', { roster_markdown: 'x' }, HOST), console: (f) => f.projects.updateRoster('nope', { roster_markdown: 'x' }), pick: (r) => r, expected: { rejected: '(none)', status: 404, code: 'project_not_found' } },
  { name: 'note: missing project', host: (f) => f.host.upsertNote('nope', null, { header: 'H', body: 'B' }, HOST), console: (f) => f.content.upsertNote('nope', null, { header: 'H', body: 'B' }), pick: (r) => r, expected: { rejected: '(none)', status: 404, code: 'project_not_found' } },
  { name: 'about: replaced', ...about({ purpose: ' x ', n: 2 }), expected: { accepted: { purpose: 'x', n: 2 } } },
  { name: 'about: merged', ...aboutTwice({ purpose: 'x', owner: 'ops' }, { purpose: ' y ' }), expected: { accepted: { purpose: 'y', owner: 'ops' } } },
  { name: 'about: string', ...about('text'), expected: invalid('about') },
  { name: 'roster: trimmed', ...roster('  # Team  '), expected: { accepted: '# Team' } },
  { name: 'roster: numeric', ...roster(7), expected: { accepted: '7' } },
  { name: 'roster: too long', ...roster('r'.repeat(65536)), expected: invalid('roster_markdown') },
  { name: 'note: trimmed', ...note({ header: ' H ', body: ' B ' }), expected: { accepted: { header: 'H', body: 'B' } } },
  { name: 'note: numeric header', ...note({ header: 5, body: 'B' }), expected: { accepted: { header: '5', body: 'B' } } },
  { name: 'note: object header', ...note({ header: { h: 1 }, body: 'B' }), expected: invalid('header') },
  { name: 'note: nothing', ...note({}), expected: invalid('header') },
  { name: 'note: no body', ...note({ header: 'H' }), expected: invalid('body') },
  { name: 'file: normalized path', ...file({ stored_name: 'a//b\\c.md', content: 'x', description: ' d ' }), expected: { accepted: { name: 'a/b/c.md', description: 'd', mime: 'text/markdown', encoding: 'utf8' } } },
  { name: 'file: REST aliases', ...file({ name: 'n.txt', text: 't' }), expected: { accepted: { name: 'n.txt', description: null, mime: 'text/plain', encoding: 'utf8' } } },
  { name: 'file: base64', ...file({ stored_name: 'b.bin', content: 'AAEC', encoding: 'base64', mime_type: 'application/x-test' }), expected: { accepted: { name: 'b.bin', description: null, mime: 'application/x-test', encoding: 'base64' } } },
  { name: 'file: dot segment', ...file({ stored_name: 'a/../b', content: 'x' }), expected: invalid('stored_name') },
  { name: 'file: no name', ...file({ content: 'x' }), expected: invalid('stored_name') },
  { name: 'file: no content', ...file({ stored_name: 'a.txt' }), expected: invalid('content') },
  { name: 'file: bad base64', ...file({ stored_name: 'a.bin', content: '!!', encoding: 'base64' }), expected: invalid('content') },
  { name: 'file: unknown encoding', ...file({ stored_name: 'a.txt', content: 'x', encoding: 'rot13' }), expected: invalid('encoding') },
  { name: 'feedback: folded type', ...feedback({ type: ' Bug ', title: ' T ', body: ' B ' }), expected: { accepted: { type: 'bug', title: 'T', body: 'B' } } },
  { name: 'feedback: empty type defaults', ...feedback({ type: '', title: 'T', body: 'B' }), expected: { accepted: { type: 'feature', title: 'T', body: 'B' } } },
  { name: 'feedback: unknown type', ...feedback({ type: 'wish', title: 'T', body: 'B' }), expected: invalid('type') },
  { name: 'feedback: no title', ...feedback({ type: 'bug', body: 'B' }), expected: invalid('title') },
  { name: 'feedback: no body', ...feedback({ title: 'T' }), expected: invalid('body') },
  { name: 'triage: status', ...triage({ status: ' Resolved ' }), expected: { accepted: { status: 'resolved', type: 'bug', title: 'T' } } },
  { name: 'triage: retitle', ...triage({ title: ' New ' }), expected: { accepted: { status: 'open', type: 'bug', title: 'New' } } },
  { name: 'triage: unknown status', ...triage({ status: 'later' }), expected: invalid('status') },
  { name: 'triage: blank title', ...triage({ title: ' ' }), expected: invalid('title') },
  { name: 'triage: nothing', ...triage({}), expected: invalid('status') },
];

describe('both project facades agree', () => {
  it.each(SCENARIOS.map((s) => [s.name, s] as const))('%s', async (_name, scenario) => {
    const viaHost = await outcome(() => scenario.host(facades()), scenario.pick);
    const viaConsole = await outcome(() => scenario.console(facades()), scenario.pick);
    expect({ host: viaHost, console: viaConsole }).toEqual({ host: scenario.expected, console: scenario.expected });
  });
});
