import { afterEach, describe, expect, it } from 'vitest';
import diagnosticsChannel from 'node:diagnostics_channel';
import Fastify from 'fastify';
import {
  classifyStatement,
  clientKind,
  startTrafficCensus,
  timerName,
  TrafficCensus,
  trafficCensus,
} from '../../../src/observability/traffic-census.js';
import { makeTrafficCensusPlugin } from '../../../src/http/plugins/traffic-census.js';
import { envelopePlugin } from '../../../src/http/plugins/envelope.js';
import { NotFoundError } from '../../../src/http/errors.js';
import { DeadlineQueue } from '../../../src/control-plane/deadlines.js';

// mysql2 publishes every statement here (lib/tracing.js); the census only reads `query`.
const publish = (query: string) => diagnosticsChannel.channel('tracing:mysql2:query:start').publish({ query });
const statementCount = (census: TrafficCensus, key: string) =>
  census.snapshot().db.statements.find((entry) => entry.key === key)?.count ?? 0;

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});

describe('classifyStatement', () => {
  it('names verb, first table and class', () => {
    expect(classifyStatement('select `id`, `name` from `hosts` where `hosts`.`id` = ?')).toEqual({
      verb: 'SELECT', table: 'hosts', kind: 'read',
    });
    expect(classifyStatement('update `agent_sessions` set `heartbeat_at` = ?')).toEqual({
      verb: 'UPDATE', table: 'agent_sessions', kind: 'write',
    });
    expect(classifyStatement('INSERT INTO control_plane_outbox (id) VALUES (?)')).toMatchObject({ table: 'control_plane_outbox', kind: 'write' });
    expect(classifyStatement('insert ignore into `t` values (1)')).toMatchObject({ table: 't' });
    expect(classifyStatement('delete from `provider_account_sessions` where 1')).toMatchObject({ verb: 'DELETE', table: 'provider_account_sessions' });
    expect(classifyStatement('START TRANSACTION')).toMatchObject({ verb: 'BEGIN', kind: 'begin' });
    expect(classifyStatement('begin')).toMatchObject({ kind: 'begin' });
    expect(classifyStatement('COMMIT')).toMatchObject({ kind: 'commit' });
    expect(classifyStatement('ROLLBACK')).toMatchObject({ kind: 'rollback' });
    expect(classifyStatement('select count(*) from (select 1) x')).toMatchObject({ table: '(subquery)' });
    expect(classifyStatement('SET SESSION wait_timeout = 1')).toMatchObject({ verb: 'SET', kind: 'other' });
  });
});

describe('clientKind', () => {
  const req = (headers: Record<string, string>) => ({ headers });
  it('tells the fleet clients apart by headers', () => {
    expect(clientKind(req({ 'user-agent': 'clx/wrapper-v2', 'x-cxx-version': '0.9.248' }), '/auth')).toBe('cxx clx 0.9.248');
    expect(clientKind(req({ 'user-agent': 'cdx/wrapper-v2', 'x-wrapper-version': 'nonsense; drop table' }), '/auth')).toBe('cxx cdx');
    expect(clientKind(req({ 'user-agent': 'cxx-startup-update' }), '/x')).toBe('cxx cxx-startup-update');
    expect(clientKind(req({ 'user-agent': 'okhttp/5.1.0' }), '/companion/v1/agents')).toBe('android');
    expect(clientKind(req({ 'user-agent': 'Mozilla/5.0', authorization: 'Bearer x' }), '/companion/v1/rooms')).toBe('plasmoid');
    expect(clientKind(req({ 'user-agent': 'Mozilla/5.0 (X11; Linux x86_64) Firefox/140.0' }), '/admin/hosts')).toBe('browser');
    expect(clientKind(req({ 'user-agent': 'python-httpx/0.28.1' }), '/external/v1/inbox')).toBe('external');
    expect(clientKind(req({ 'user-agent': 'Wget' }), '/healthz')).toBe('healthcheck');
    expect(clientKind(req({}), '/versions')).toBe('none');
    expect(clientKind(req({ 'user-agent': 'OpenAI/Python 1.2.3' }), '/v1/responses')).toBe('ua:OpenAI');
  });
});

describe('timerName', () => {
  it('folds ids out of deadline keys', () => {
    expect(timerName('worker:quota-pace')).toBe('worker:quota-pace');
    expect(timerName('outbox:3f2b1a40-1111-4222-8333-444455556666')).toBe('outbox:*');
    expect(timerName('credentials:bridge:12')).toBe('credentials:bridge:*');
  });
});

describe('TrafficCensus', () => {
  it('bills statements to the work whose async context issued them', async () => {
    const census = new TrafficCensus();
    census.attachDatabase();
    census.attachDatabase(); // idempotent: one subscription
    cleanups.push(() => census.detachDatabase());
    publish('select 1 from `hosts`');
    await census.run('http', 'http GET /x', async () => {
      await Promise.resolve();
      publish('START TRANSACTION');
      publish('update `hosts` set `api_calls` = 1');
      publish('COMMIT');
    });
    const snapshot = census.snapshot();
    expect(snapshot.db.total).toEqual({ statements: 4, reads: 1, writes: 1, begins: 1, commits: 1, rollbacks: 0 });
    expect(snapshot.db.by_source.find((row) => row.source === 'http GET /x')).toMatchObject({ statements: 3, commits: 1, writes: 1 });
    expect(statementCount(census, 'unattributed | SELECT hosts')).toBe(1);
    expect(statementCount(census, 'http GET /x | UPDATE hosts')).toBe(1);
    census.detachDatabase();
    publish('select 1 from `hosts`');
    expect(census.snapshot().db.total.statements).toBe(4);
  });

  it('rotate ends the interval and keeps it as the last one', () => {
    let now = 1_000_000;
    const census = new TrafficCensus(() => now);
    census.http('GET', '/healthz', 'healthcheck');
    now += 15_000;
    const done = census.rotate();
    expect(done.seconds).toBe(15);
    expect(done.http).toEqual([{ key: 'GET /healthz | healthcheck', count: 1 }]);
    expect(census.snapshot().http).toEqual([]);
    expect(census.last()).toBe(done);
  });

  it('a fired deadline counts as its own timer, not as the request that armed it', async () => {
    // DeadlineQueue reports to the process-wide census: arm inside a request
    // scope of that census and compare its bill before and after.
    trafficCensus.attachDatabase();
    cleanups.push(() => trafficCensus.detachDatabase());
    const before = trafficCensus.snapshot();
    const fired = new Promise<void>((resolve) => {
      const queue = new DeadlineQueue(() => {});
      trafficCensus.run('http', 'http POST /arming', () => {
        queue.schedule('worker:example', Date.now(), () => {
          publish('select 1 from `slop_jobs`');
          resolve();
        });
      });
    });
    await fired;
    const after = trafficCensus.snapshot();
    const count = (snapshot: typeof after, key: string) => snapshot.db.statements.find((entry) => entry.key === key)?.count ?? 0;
    expect(count(after, 'timer worker:example | SELECT slop_jobs') - count(before, 'timer worker:example | SELECT slop_jobs')).toBe(1);
    expect(count(after, 'http POST /arming | SELECT slop_jobs')).toBe(count(before, 'http POST /arming | SELECT slop_jobs'));
    expect(after.timers.find((entry) => entry.key === 'worker:example')?.count).toBeGreaterThan(0);
  });

  it('caps the number of keys per table', () => {
    const census = new TrafficCensus();
    for (let i = 0; i < 450; i++) census.http('GET', `/r${i}`, 'none');
    const http = census.snapshot().http;
    expect(http).toHaveLength(401);
    expect(http.find((entry) => entry.key === 'OTHER (table full)')?.count).toBe(50);
  });

  it('writes one bounded log line per interval and the partial one on stop', () => {
    const lines: Array<Record<string, unknown>> = [];
    const census = new TrafficCensus();
    for (let i = 0; i < 60; i++) census.http('GET', `/r${i}`, 'none');
    const stop = startTrafficCensus({ info: (object, message) => { expect(message).toBe('traffic census'); lines.push(object); } }, 900, census);
    stop();
    expect(lines).toHaveLength(1);
    expect((lines[0]!.census as { http: unknown[] }).http).toHaveLength(40);
    expect(census.last()?.http).toHaveLength(60);
  });
});

describe('fleet guidance counts (proposal M0)', () => {
  it('counts MCP tools, Skill reads and typed errors, and rotates and trims them with the rest', () => {
    const census = new TrafficCensus();
    census.mcpTool('git_list', 'claude');
    census.mcpTool('git_list', 'claude');
    census.mcpTool('git_list', null);
    census.skillRead('fleet-reflect', 'codex');
    census.error('mcp', 'claim_connection_required');
    census.error('http', 'FST_ERR_CTP_INVALID_MEDIA_TYPE');
    census.error('http', 'not a code; drop table');
    const snapshot = census.snapshot();
    expect(snapshot.mcp.tools).toEqual([{ key: 'git_list | claude', count: 2 }, { key: 'git_list | unknown', count: 1 }]);
    expect(snapshot.mcp.skill_reads).toEqual([{ key: 'fleet-reflect | codex', count: 1 }]);
    expect(snapshot.errors.map((entry) => entry.key).sort()).toEqual(['http FST_ERR_CTP_INVALID_MEDIA_TYPE', 'http other', 'mcp claim_connection_required']);
    const done = census.rotate();
    expect(done.mcp.tools).toHaveLength(2);
    expect(census.snapshot().mcp).toEqual({ tools: [], skill_reads: [] });
    expect(census.snapshot().errors).toEqual([]);
    for (let i = 0; i < 60; i++) census.mcpTool(`tool_${i}`, 'codex');
    const lines: Array<Record<string, unknown>> = [];
    const stop = startTrafficCensus({ info: (object) => { lines.push(object); } }, 900, census);
    stop();
    expect((lines[0]!.census as { mcp: { tools: unknown[] } }).mcp.tools).toHaveLength(40);
    expect(census.last()?.mcp.tools).toHaveLength(60);
  });

  it('counts every typed error the HTTP error handler renders, by code', async () => {
    const app = Fastify();
    await app.register(envelopePlugin);
    app.get('/missing', async () => { throw new NotFoundError('gone', 'claim_not_found'); });
    await app.ready();
    const count = () => trafficCensus.snapshot().errors.find((entry) => entry.key === 'http claim_not_found')?.count ?? 0;
    const before = count();
    expect((await app.inject({ method: 'GET', url: '/missing' })).statusCode).toBe(404);
    expect(count() - before).toBe(1);
    await app.close();
  });
});

describe('traffic census plugin', () => {
  it('counts requests by route pattern and client kind, and bills the handler SQL after body parsing', async () => {
    const census = new TrafficCensus();
    census.attachDatabase();
    cleanups.push(() => census.detachDatabase());
    const app = Fastify();
    await app.register(makeTrafficCensusPlugin(census));
    app.post('/companion/v1/agents/:id', async () => {
      publish('select `id` from `agent_sessions`');
      return { ok: true };
    });
    await app.ready();
    const response = await app.inject({
      method: 'POST',
      url: '/companion/v1/agents/42',
      headers: { 'user-agent': 'okhttp/5.1.0', 'content-type': 'application/json' },
      payload: JSON.stringify({ hint: 'x' }),
    });
    expect(response.statusCode).toBe(200);
    // Injected from inside counted WebSocket work: the request names its channel.
    // (inject is a lazy thenable: await it inside the scope, as the communicator does)
    await census.run('ws', 'ws communicator request', async () =>
      await app.inject({ method: 'POST', url: '/companion/v1/agents/7', headers: { 'user-agent': 'clx/wrapper-v2' }, payload: {} }),
    );
    await app.close();
    const snapshot = census.snapshot();
    expect(snapshot.http).toEqual(
      expect.arrayContaining([
        { key: 'POST /companion/v1/agents/:id | android', count: 1 },
        { key: 'POST /companion/v1/agents/:id | cxx clx | via communicator', count: 1 },
      ]),
    );
    expect(statementCount(census, 'http POST /companion/v1/agents/:id | SELECT agent_sessions')).toBe(2);
  });
});
