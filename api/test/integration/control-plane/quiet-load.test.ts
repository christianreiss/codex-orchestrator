import { randomUUID } from 'node:crypto';
import { createServer as createPortReservation } from 'node:net';
import { createRequire } from 'node:module';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import mysql from 'mysql2/promise';
import { describe, expect, it, vi } from 'vitest';
import { buildServer } from '../../../src/server.js';
import { loadBaseline } from '../../../src/db/migrator.js';
import { resetEnvCache } from '../../../src/env.js';
import { HostManagementService } from '../../../src/services/host-management.js';
import { makeAdminEventsWriter } from '../../../src/services/admin-events-writer.js';
import { requestHost } from '../../../src/control-plane/state/admission.js';
import { SettingsService } from '../../../src/services/settings.js';
import { AdminAuthService } from '../../../src/services/admin-auth.js';
import { AdminUsersService } from '../../../src/services/admin-users.js';
import { CompanionDevices } from '../../../src/services/companion/devices.js';
import { ExternalClientsService } from '../../../src/services/external-clients/index.js';
import { registerOwnedMessagingSession } from '../../../src/control-plane/state/session-registration.js';
import { trafficCensus } from '../../../src/observability/traffic-census.js';
import { ENGINES } from '../../../src/util/engine.js';
import { testKeyring } from '../../helpers/test-keyring.js';

/**
 * Opt-in wall-clock load of an idle fleet, for the "quiet server" measurements
 * (QUIET_LOAD_SECONDS=300 plus TEST_USE_DB/TEST_DATABASE_URL). Nothing changes
 * during the window; everything the server is asked and writes is chatter.
 *
 * - QUIET_LOAD_HOSTS communicator hosts (default 10), one native session each,
 *   attached over state streams, WebSocket `ping` every 15 s, and a grok/kimi
 *   style `POST /auth` retrieve every 30 s tunnelled through the communicator.
 * - One external client polling `GET /external/v1/inbox?wait=25` back to back.
 * - One companion device on `/companion/v1/ws` that answers every `changed`
 *   frame naming `agents` with `POST /companion/v1/agents`, as the app does.
 *
 * Reports the traffic census of the window, statement/commit counts from
 * performance_schema for the load database (independent of the census), the
 * companion frames by scope and the rows the candidates touched.
 */
const seconds = Number(process.env.QUIET_LOAD_SECONDS ?? 0);
const hostCount = Number(process.env.QUIET_LOAD_HOSTS ?? 10);
describe.skipIf(!seconds || process.env.TEST_USE_DB !== '1' || !process.env.TEST_DATABASE_URL)('quiet idle-fleet load', () => {
  it(
    'measures what an idle fleet asks and writes',
    async () => {
      const url = new URL(process.env.TEST_DATABASE_URL!);
      const database = `${url.pathname.slice(1) || 'quiet'}_load`;
      const control = await mysql.createConnection({
        host: url.hostname,
        port: Number(url.port || 3306),
        user: decodeURIComponent(url.username),
        password: decodeURIComponent(url.password),
      });
      const root = await mkdtemp(join(tmpdir(), 'quiet-load-'));
      const sockets: Array<{ send(data: string): void; terminate(): void; on(event: string, listener: (data: Buffer) => void): void }> = [];
      const timers: Array<ReturnType<typeof setInterval>> = [];
      let app: Awaited<ReturnType<typeof buildServer>> | undefined;
      let stopped = false;
      const progress = (stage: string) => process.stderr.write(`[quiet-load] ${new Date().toISOString()} ${stage}\n`);
      try {
        await control.query(`DROP DATABASE IF EXISTS \`${database}\``);
        await control.query(`CREATE DATABASE \`${database}\``);
        await control.query(`USE \`${database}\``);
        for (const sql of await loadBaseline()) await control.query(sql);
        testKeyring();
        const reservation = createPortReservation();
        await new Promise<void>((resolve) => reservation.listen(0, '127.0.0.1', resolve));
        const reserved = reservation.address();
        if (!reserved || typeof reserved === 'string') throw new Error('No local port');
        const port = reserved.port;
        await new Promise<void>((resolve, reject) => reservation.close((error) => (error ? reject(error) : resolve())));
        for (const [key, value] of Object.entries({
          DB_HOST: url.hostname,
          DB_PORT: url.port || '3306',
          DB_USERNAME: decodeURIComponent(url.username),
          DB_PASSWORD: decodeURIComponent(url.password),
          DB_DATABASE: database,
          DATA_ROOT: root,
          AUTH_RUNNER_URL: '',
          AUTH_RUNNER_SHARED_SECRET: '',
          PUBLIC_BASE_URL: 'https://quiet.fixture.test', // companion pairing needs HTTPS; only URLs use it
          RUN_MIGRATIONS_ON_BOOT: '1',
          MIGRATIONS_DIR: join(process.cwd(), 'src/db/migrations'),
          CXX_COMMUNICATOR_ENABLED: '1',
          ADMIN_WS_ENABLED: '1',
          TRAFFIC_CENSUS_INTERVAL_SECONDS: '0',
          LOG_LEVEL: 'silent',
        }))
          vi.stubEnv(key, value);
        resetEnvCache();
        app = await buildServer();
        await app.listen({ host: '127.0.0.1', port });
        progress('server listening');
        const base = `http://127.0.0.1:${port}`;
        const settings = new SettingsService(app.db);
        await settings.set('agent_messaging_enabled', '1');
        await settings.set('agent_portal_enabled', '1');
        const hosts = new HostManagementService({ db: app.db, keyring: app.keyring, env: app.env, events: makeAdminEventsWriter(app.db) });
        const runtime = app.controlPlane.runtime;
        const WebSocket = createRequire(import.meta.url)('ws');
        let authCalls = 0;
        const authStatuses: Record<string, number> = {};

        // Communicator hosts with one attached native session each.
        for (let n = 0; n < hostCount; n++) {
          const engine = ENGINES[n % ENGINES.length]!;
          const registered = await hosts.register({ fqdn: `quiet-${n}.fixture.test`, secure: true, engines: [...ENGINES], reverse_dns_mode: 'disabled' });
          const host = requestHost(runtime.state.snapshot().hosts.get(registered.host.id)!, registered.apiKeyPlain);
          const sessionId = randomUUID(), bridgeToken = randomUUID() + randomUUID(), streamId = randomUUID();
          await registerOwnedMessagingSession(runtime, host, {
            sessionId, bridgeToken, engine, username: 'fixture', cwd: `/fixture/${n}`, invocationKind: 'interactive',
            upstreamSessionId: randomUUID(), adapterProtocol: 'fixture-v1',
            adapterCapabilities: { launch_identity_version: 1, control_state_protocol: 1, execution_contract_version: 2, suspend_recovery_version: 1 },
          }, app.env);
          const socket = new WebSocket(`ws://127.0.0.1:${port}/host/communicator/connect`, { headers: { 'x-api-key': registered.apiKeyPlain } });
          sockets.push(socket);
          await new Promise<void>((resolve, reject) => {
            const timeout = setTimeout(() => reject(new Error('state attachment timed out')), 15000);
            socket.on('error', (error: unknown) => { clearTimeout(timeout); reject(error as Error); });
            socket.on('open', () => socket.send(JSON.stringify({ type: 'hello', protocol: 1, username: 'fixture', version: 'quiet-fixture' })));
            socket.on('message', (raw: Buffer) => {
              const frame = JSON.parse(raw.toString());
              if (frame.type === 'ready')
                socket.send(JSON.stringify({ type: 'state_open', protocol: 1, stream_id: streamId,
                  scope: { topic: 'session', session_id: sessionId, binding_generation: 1 },
                  auth: { bridge_token: bridgeToken }, payload: { authorization_refresh: 1 } }));
              if (frame.type === 'state_snapshot' || frame.type === 'state_delta') {
                socket.send(JSON.stringify({ type: 'state_ack', protocol: 1, stream_id: frame.stream_id, owner_epoch: frame.owner_epoch, revision: frame.revision }));
                clearTimeout(timeout);
                resolve();
              }
              if (frame.type === undefined && typeof frame.status === 'number')
                authStatuses[frame.status] = (authStatuses[frame.status] ?? 0) + 1;
              if (frame.type === 'state_ping')
                socket.send(JSON.stringify({ type: 'state_pong', protocol: 1, stream_id: frame.stream_id, owner_epoch: frame.owner_epoch }));
            });
          });
          timers.push(setInterval(() => socket.send(JSON.stringify({ type: 'ping' })), 15000));
          // grok/kimi readiness (cxx accessonly.ReadinessInterval): POST /auth every 30 s.
          const authEngine = (['grok', 'kimi', 'codex', 'claude'] as const)[n % 4]!;
          const persona = { grok: 'cgx', kimi: 'ckx', codex: 'cdx', claude: 'clx' }[authEngine];
          timers.push(setInterval(() => {
            authCalls++;
            socket.send(JSON.stringify({
              type: 'request', id: randomUUID(), method: 'POST', path: '/auth',
              headers: { 'content-type': 'application/json', 'user-agent': `${persona}/wrapper-v2`, 'x-cxx-version': '0.9.248', 'x-engine': authEngine },
              body: Buffer.from(JSON.stringify({ command: 'retrieve', engine: authEngine })).toString('base64'),
            }));
          }, 30000));
        }
        progress(`${hostCount} communicators attached`);

        // External client polling back to back.
        const external = await new ExternalClientsService(app.db, app.env, app.keyring).create({ name: 'Quiet probe', trust: 'trusted' });
        let externalPolls = 0;
        void (async () => {
          while (!stopped) {
            const response = await fetch(`${base}/external/v1/inbox?wait=25`, { headers: { authorization: `Bearer ${external.key}`, 'user-agent': 'python-httpx/0.28.1' } }).catch(() => null);
            externalPolls++;
            if (!response || response.status !== 200) await new Promise((resolve) => setTimeout(resolve, 1000));
            else await response.arrayBuffer();
          }
        })();

        // Companion device, answering `changed[agents]` like the app.
        const auth = new AdminAuthService(app.db, app.env);
        const admin = await new AdminUsersService(app.db, auth).create({ name: 'Quiet owner', username: 'quiet-owner', email: 'quiet@example.invalid', password: 'test-password-quiet-123', access_level: 'owner' });
        const pairing = await new CompanionDevices({ db: app.db, env: app.env, keyring: app.keyring }).pair((admin as { id: number }).id);
        const exchanged = await (await fetch(`${base}/companion/v1/pair`, { method: 'POST', headers: { 'content-type': 'application/json', 'user-agent': 'okhttp/5.1.0' },
          body: JSON.stringify({ token: JSON.parse(pairing.qr).token, name: 'Quiet phone' }) })).json() as { data?: { token?: string }; token?: string };
        const credential = exchanged.data?.token ?? exchanged.token;
        if (!credential) throw new Error(`pairing failed: ${JSON.stringify(exchanged)}`);
        const frames: Record<string, number> = {};
        let agentFetches = 0;
        const companion = new WebSocket(`ws://127.0.0.1:${port}/companion/v1/ws`, { headers: { authorization: `Bearer ${credential}`, 'user-agent': 'okhttp/5.1.0' } });
        sockets.push(companion);
        let measuring = false;
        companion.on('message', (raw: Buffer) => {
          const frame = JSON.parse(raw.toString());
          if (!measuring) return;
          if (frame.type === 'changed') for (const scope of frame.scopes as string[]) frames[scope] = (frames[scope] ?? 0) + 1;
          else frames[frame.type] = (frames[frame.type] ?? 0) + 1;
          if (frame.type === 'changed' && (frame.scopes as string[]).includes('agents')) {
            agentFetches++;
            void fetch(`${base}/companion/v1/agents`, { method: 'POST', headers: { authorization: `Bearer ${credential}`, 'content-type': 'application/json', 'user-agent': 'okhttp/5.1.0' }, body: '{}' })
              .then((response) => response.arrayBuffer()).catch(() => {});
          }
        });
        await new Promise((resolve) => setTimeout(resolve, 5000));

        // Per-thread statement counters of the server's own connections (the digest
        // table is shared with other databases and may be full).
        const digest = async () => {
          const [rows] = await control.query<mysql.RowDataPacket[]>(
            `SELECT e.THREAD_ID AS thread, e.EVENT_NAME AS text, e.COUNT_STAR AS n
               FROM performance_schema.threads t
               JOIN performance_schema.events_statements_summary_by_thread_by_event_name e ON e.THREAD_ID = t.THREAD_ID
              WHERE t.PROCESSLIST_DB = ? AND t.PROCESSLIST_ID <> CONNECTION_ID() AND e.COUNT_STAR > 0`, [database]);
          const totals = new Map<string, number>();
          for (const row of rows) totals.set(`${row.thread}|${row.text}`, Number(row.n));
          return totals;
        };
        const before = await digest();
        trafficCensus.rotate();
        authCalls = 0;
        externalPolls = 0;
        for (const key of Object.keys(authStatuses)) delete authStatuses[key];
        measuring = true;
        progress('window started');
        await new Promise((resolve) => setTimeout(resolve, seconds * 1000));
        measuring = false;
        const census = trafficCensus.snapshot();
        const after = await digest();
        progress('window ended');
        const byEvent = new Map<string, number>();
        for (const [key, n] of after) {
          const event = key.split('|')[1]!;
          byEvent.set(event, (byEvent.get(event) ?? 0) + n - (before.get(key) ?? 0));
        }
        const deltas = [...byEvent].map(([text, n]) => ({ text, n })).filter((row) => row.n > 0).sort((a, b) => b.n - a.n);
        const sum = (match: (text: string) => boolean) => deltas.filter((row) => match(row.text)).reduce((total, row) => total + row.n, 0);
        const result = {
          seconds: census.seconds,
          hosts: hostCount,
          load: { auth_statuses: authStatuses, auth_calls: authCalls, external_polls: externalPolls, companion_agent_fetches: agentFetches },
          companion_frames: frames,
          performance_schema: {
            statements: sum(() => true),
            commits: sum((text) => text === 'statement/sql/commit'),
            begins: sum((text) => text === 'statement/sql/begin'),
            writes: sum((text) => /^statement\/sql\/(insert|update|delete|replace)/.test(text)),
            top: deltas.slice(0, 40),
          },
          census,
        };
        if (process.env.QUIET_LOAD_RESULT) await writeFile(process.env.QUIET_LOAD_RESULT, JSON.stringify(result, null, 2));
        progress(JSON.stringify({ load: result.load, companion_frames: frames, db: census.db.total, ps: { statements: result.performance_schema.statements, commits: result.performance_schema.commits, writes: result.performance_schema.writes, top: result.performance_schema.top.slice(0, 12) } }));
        expect(census.seconds).toBeGreaterThan(0);
      } finally {
        stopped = true;
        for (const timer of timers) clearInterval(timer);
        for (const socket of sockets) socket.terminate();
        await app?.close();
        vi.unstubAllEnvs();
        resetEnvCache();
        await control.query(`DROP DATABASE IF EXISTS \`${database}\``);
        await control.end();
        await rm(root, { recursive: true, force: true });
      }
    },
    (seconds + 300) * 1000,
  );
});
