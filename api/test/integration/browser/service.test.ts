import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { adminEvents, browserTasks, hosts, versions, type Host } from '../../../src/db/schema.js';
import type { RouteContext } from '../../../src/routes/index.js';
import { AgentTransfersService } from '../../../src/services/agent-transfers.js';
import { BrowserService } from '../../../src/services/browser.js';
import { McpToolsRegistry } from '../../../src/services/mcp-tools.js';
import { SecretsService } from '../../../src/services/secrets.js';
import { SettingsService } from '../../../src/services/settings.js';
import { seedHosts } from '../../helpers/host-rows.js';
import { connectNativeAgent } from '../../helpers/native-agent.js';
import { createIsolatedTestDb, isolatedDbSetupTimeoutMs, isolatedDbTeardownTimeoutMs, readDbConfig } from '../../helpers/test-db.js';
import { loadTestEnv, testKeyring } from '../../helpers/test-keyring.js';
import { sqlOwner, type SqlOwner } from '../../helpers/test-owner.js';

const TOKEN = 'a-host-token-of-more-than-32-characters';
const PASSWORD = 'correct horse battery';
const HOST = 9301;
const OTHER_HOST = 9302;

/** A Neo that records nothing: what the bundled one starts with. */
const QUIET = { tabs: { scope: 'task' }, trace: { values: 'off', screenshots: 'off' } };

interface Call { path: string; method: string; body: Record<string, unknown> }

/** A Neo with the two doors the service uses: `/mcp` over TCP and `/v1` over a Unix socket. */
class FakeNeo {
  calls: Call[] = [];
  runs: Array<{ code: string; meta: Record<string, unknown> }> = [];
  tabs: Array<Record<string, unknown>> = [];
  record: Record<string, unknown> | null = null;
  /** Answers a run; the default returns the string `ok`. */
  onRun: (code: string) => Promise<Record<string, unknown> | 'hang-up' | 'bad-gateway'> = async () => value('ok');
  settings: Record<string, unknown> = QUIET;
  private servers: http.Server[] = [];

  private async read(req: IncomingMessage): Promise<Record<string, unknown>> {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    return chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : {};
  }
  private mcp = async (req: IncomingMessage, res: ServerResponse) => {
    if (req.headers.host !== '127.0.0.1:9010') return res.writeHead(403).end('Forbidden: Host header is not allowed');
    const body = await this.read(req);
    const params = body['params'] as { arguments: { code: string }; _meta: Record<string, Record<string, unknown>> };
    this.runs.push({ code: params.arguments.code, meta: params._meta['com.browseros.neo/run']! });
    const result = await this.onRun(params.arguments.code);
    if (result === 'bad-gateway') return res.writeHead(502).end('Bad Gateway');
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    if (result === 'hang-up') return res.destroy();
    res.end(`: ping\n\ndata: ${JSON.stringify({ jsonrpc: '2.0', id: 1, result })}\n\n`);
  };
  private host = async (req: IncomingMessage, res: ServerResponse) => {
    const json = (status: number, body: unknown) => res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body));
    if (req.headers.authorization !== `Bearer ${TOKEN}`) return json(401, { code: 'unauthorized', message: 'wrong bearer token' });
    const path = req.url ?? '';
    const body = await this.read(req);
    this.calls.push({ path, method: req.method ?? '', body });
    if (path === '/v1/settings') {
      if (req.method === 'PATCH') this.settings = body;
      return json(200, { settings: this.settings });
    }
    if (path === '/v1/tabs') return json(200, { items: this.tabs });
    if (path.startsWith('/v1/runs?requestId=')) return json(200, { items: this.record ? [this.record] : [] });
    if (/^\/v1\/runs\/[^/]+$/.test(path)) return json(200, this.record);
    if (/\/downloads\/0$/.test(path)) return res.writeHead(200, { 'content-type': 'application/octet-stream' }).end('file bytes');
    if (/\/fill$/.test(path)) return json(200, { runId: 'n', outcome: 'entered', delivery: 'done', typed: [PASSWORD.length] });
    if (path === '/v1/takeovers') return json(200, { id: 'take-1', tabId: body['tabId'], state: 'active', expiresAt: Date.now() + 60_000 });
    if (path === '/v1/takeovers/take-1/release') return json(200, { id: 'take-1', tabId: 5, state: 'released', releaseReason: 'done', expiresAt: Date.now() });
    return json(404, { code: 'not_found', message: 'nothing here' });
  };
  async listen(socket: string): Promise<string> {
    const tcp = http.createServer((req, res) => void this.mcp(req, res));
    const unix = http.createServer((req, res) => void this.host(req, res));
    this.servers = [tcp, unix];
    await Promise.all([new Promise<void>((r) => tcp.listen(0, '127.0.0.1', r)), new Promise<void>((r) => unix.listen(socket, r))]);
    return `http://127.0.0.1:${(tcp.address() as AddressInfo).port}`;
  }
  reset() { this.calls = []; this.runs = []; this.tabs = []; this.record = null; this.settings = QUIET; this.onRun = async () => value('ok'); }
  async close() { await Promise.all(this.servers.map((s) => new Promise((r) => { s.closeAllConnections(); s.close(r); }))); }
}
function value(v: unknown): Record<string, unknown> {
  return { content: [{ type: 'text', text: typeof v === 'string' ? v : JSON.stringify(v) }], structuredContent: { value: v }, isError: false, _meta: { 'com.browseros.neo/run': { id: 'neo-run', effects: 'none' } } };
}
const head = (reply: { content: Array<{ type: string; text?: string }> }) => JSON.parse(reply.content[0]!.text!) as { task: string; run_id: string; status: string; console_url?: string };

describe.skipIf(!readDbConfig())('the built-in browser on MySQL', () => {
  let handle: Awaited<ReturnType<typeof createIsolatedTestDb>>;
  let owner: SqlOwner;
  let root: string;
  let ctx: RouteContext;
  let browser: BrowserService;
  let host: Host;
  let other: Host;
  const neo = new FakeNeo();

  const settings = () => new SettingsService(owner.db);
  const code = (promise: Promise<unknown>) => promise.then(() => 'no error', (error: { code?: string }) => error.code);

  beforeAll(async () => {
    handle = await createIsolatedTestDb('browser');
    root = await mkdtemp(join(tmpdir(), 'iris-browser-'));
    await mkdir(join(root, 'browser'), { recursive: true });
    await writeFile(join(root, 'browser', 'host-token'), `${TOKEN}\n`);
    await seedHosts(handle.db, HOST, OTHER_HOST);
    const at = new Date().toISOString();
    for (const name of ['browser_enabled', 'agent_messaging_enabled', 'transfers_module_enabled', 'secrets_module_enabled'])
      await handle.db.insert(versions).values({ name, version: '1', updatedAt: at }).onDuplicateKeyUpdate({ set: { version: '1' } });
    owner = await sqlOwner(handle.db);
    const url = await neo.listen(join(root, 'host.sock'));
    ctx = { db: owner.db, keyring: testKeyring(), env: { ...loadTestEnv(), DATA_ROOT: root, PUBLIC_BASE_URL: 'https://iris.example.org/', BROWSER_LOCAL_URL: url, BROWSER_HOST_SOCKET: join(root, 'host.sock') } } as RouteContext;
    host = owner.runtime.state.snapshot().hosts.get(HOST) as unknown as Host;
    other = owner.runtime.state.snapshot().hosts.get(OTHER_HOST) as unknown as Host;
  }, isolatedDbSetupTimeoutMs);
  beforeEach(() => {
    neo.reset();
    browser = new BrowserService(ctx);
  });
  afterAll(async () => {
    await neo.close();
    owner?.close();
    await handle?.close();
    if (root) await rm(root, { recursive: true, force: true });
  }, isolatedDbTeardownTimeoutMs);

  it('opens a task, binds every run to it and tells Neo whose run it is', async () => {
    const first = head(await browser.run({ code: 'return 1', name: 'Invoices' }, host));
    expect(first).toMatchObject({ status: 'ok', console_url: `https://iris.example.org/admin/browser?task=${first.task}` });
    const second = head(await browser.run({ code: 'return 2', task: first.task }, host));
    expect(second.task).toBe(first.task);
    expect(second).not.toHaveProperty('console_url');
    expect(neo.runs.map((run) => run.meta)).toEqual([
      { requestId: first.run_id, taskId: `iris-${first.task}`, hostData: { host: host.fqdn } },
      { requestId: second.run_id, taskId: `iris-${first.task}`, hostData: { host: host.fqdn } },
    ]);
    const [row] = await handle.db.select().from(browserTasks).where(eq(browserTasks.id, first.task));
    expect(row).toMatchObject({ name: 'Invoices', hostId: HOST, runCount: 2, lastRunId: second.run_id, lastRunStatus: 'ok', status: 'open' });
  });

  it('refuses the tasks and runs of another host or another agent', async () => {
    const mine = head(await browser.run({ code: 'return 1' }, host));
    expect(await code(browser.run({ code: 'return 1', task: mine.task }, other))).toBe('browser_task_not_found');
    expect(await code(browser.result({ run_id: mine.run_id }, other))).toBe('browser_run_not_found');
    expect(await code(browser.close({ task: mine.task }, other))).toBe('browser_task_not_found');

    const anna = await connectNativeAgent(handle.db, owner, { hostId: HOST, engine: 'claude', username: 'anna', worktree: '/a' });
    const bert = await connectNativeAgent(handle.db, owner, { hostId: HOST, engine: 'codex', username: 'bert', worktree: '/b' });
    const hers = head(await anna.as(() => browser.run({ code: 'return 1' }, host)));
    expect(await code(bert.as(() => browser.run({ code: 'return 1', task: hers.task }, host)))).toBe('browser_task_not_found');
    expect(await code(anna.as(() => browser.run({ code: 'return 1', task: hers.task }, host)))).toBe('no error');
  });

  it('gives a long script a run id, runs it once, and hands the result out later', async () => {
    let finish!: () => void;
    const gate = new Promise<void>((resolve) => { finish = resolve; });
    neo.onRun = async () => { await gate; return value({ done: true }); };
    const request_id = randomUUID();
    const started = head(await browser.run({ code: 'slow', wait_seconds: 0, request_id }, host));
    expect(started).toMatchObject({ status: 'running', run_id: request_id });
    expect(head(await browser.run({ code: 'slow', wait_seconds: 0, request_id }, host)).status).toBe('running');
    expect(await code(browser.run({ code: 'next', task: started.task }, host))).toBe('browser_task_busy');
    finish();
    const result = await browser.result({ run_id: request_id, wait_seconds: 5 }, host);
    expect(head(result).status).toBe('ok');
    expect(result.content[1]).toEqual({ type: 'text', text: '{"done":true}' });
    expect(neo.runs).toHaveLength(1);
  });

  it('says unknown when the connection breaks after the script was sent, and not when it never arrived', async () => {
    neo.onRun = async () => 'hang-up';
    const broken = await browser.run({ code: 'buy()' }, host);
    expect(head(broken).status).toBe('unknown');
    expect(broken.isError).toBe(true);
    expect((broken.content[1] as { text: string }).text).toMatch(/not known how far/);

    const away = new BrowserService({ ...ctx, env: { ...ctx.env, BROWSER_LOCAL_URL: 'http://127.0.0.1:1' } });
    const never = await away.run({ code: 'buy()' }, host);
    expect(head(never).status).toBe('error');
    expect((never.content[1] as { text: string }).text).toMatch(/Nothing was run/);
  });

  it('does not claim that nothing ran when a proxy gave up on a script it had passed on', async () => {
    neo.onRun = async () => 'bad-gateway';
    expect(head(await browser.run({ code: 'buy()' }, host)).status).toBe('unknown');
  });

  it('runs a repeated call once, also when it comes twice at the same time or after a restart', async () => {
    const request_id = randomUUID();
    const [a, b] = await Promise.all([browser.run({ code: 'order()', request_id }, host), browser.run({ code: 'order()', request_id }, host)]);
    expect([head(a).run_id, head(b).run_id, head(b).task]).toEqual([request_id, request_id, head(a).task]);
    expect(neo.runs).toHaveLength(1);
    // A restarted server has forgotten the run. It names the same request in the same task, which Neo runs only once.
    const restarted = new BrowserService(ctx);
    const again = head(await restarted.run({ code: 'order()', request_id }, host));
    expect(again.task).toBe(head(a).task);
    expect(neo.runs[1]!.meta).toMatchObject({ requestId: neo.runs[0]!.meta['requestId'], taskId: neo.runs[0]!.meta['taskId'] });
    expect(await code(restarted.run({ code: 'order()', request_id }, other))).toBe('browser_task_not_found');
  });

  it('leaves no task behind when a file for the script does not exist', async () => {
    const before = (await handle.db.select().from(browserTasks)).length;
    expect(await code(browser.run({ code: 'return 1', files: { cv: randomUUID() } }, host))).not.toBe('no error');
    expect(await handle.db.select().from(browserTasks)).toHaveLength(before);
    expect(neo.runs).toHaveLength(0);
  });

  it('switches off the record a browser elsewhere keeps before the first script runs in it', async () => {
    neo.settings = { tabs: { scope: 'browser' }, trace: { values: 'on', screenshots: 'perOperation' } };
    await browser.run({ code: 'return 1' }, host);
    expect(neo.settings).toEqual(QUIET);
    expect(neo.calls.map((c) => c.method)).toEqual(['GET', 'PATCH']);
    await browser.run({ code: 'return 1' }, host);
    expect(neo.calls).toHaveLength(2);
  });

  it('honours the fleet switch and the host switch on every call and in the tool list', async () => {
    const tools = new McpToolsRegistry({ browser } as never);
    const listed = async (h: Host) => (await tools.listAvailable('host', h)).map((t) => t.name).filter((name) => name.startsWith('browser_'));
    expect(await listed(host)).toEqual(['browser_run', 'browser_result', 'browser_fill', 'browser_download', 'browser_close']);
    await handle.db.update(hosts).set({ browserAccess: 0 }).where(eq(hosts.id, OTHER_HOST));
    await owner.sync();
    expect(await listed(other)).toEqual([]);
    expect(await code(browser.run({ code: 'return 1' }, other))).toBe('browser_host_disabled');
    await handle.db.update(hosts).set({ browserAccess: 1 }).where(eq(hosts.id, OTHER_HOST));
    await owner.sync();
    await settings().setFlag('browser_enabled', false);
    try {
      expect(await listed(host)).toEqual([]);
      expect(await code(browser.run({ code: 'return 1' }, host))).toBe('browser_disabled');
    } finally {
      await settings().setFlag('browser_enabled', true);
    }
    expect(neo.runs).toHaveLength(0);
  });

  it('types a secret into the task\'s own tab and shows it to nobody', async () => {
    const secrets = new SecretsService({ db: ctx.db, keyring: ctx.keyring });
    await secrets.create({ slug: 'shop.login', name: 'Shop', value: PASSWORD });
    await secrets.create({ slug: 'shop.key', name: 'Key', value: 'line one\nline two' });
    const { task } = head(await browser.run({ code: 'return 1' }, host));
    neo.tabs = [{ tabId: 7, taskId: `iris-${task}`, url: 'https://shop.example/login', title: 'Login' }, { tabId: 8, taskId: 'iris-other', url: 'x', title: 'x' }];
    const fields = [{ ref: 'e6', secret: 'shop.login' }];
    const answer = await browser.fill({ task, origin: 'https://shop.example/login?x=1', fields }, host, 'claude');
    expect(answer).toMatchObject({ outcome: 'entered', delivery: 'done' });
    expect(JSON.stringify(answer)).not.toContain(PASSWORD);
    const call = neo.calls.find((c) => c.path === '/v1/tabs/7/fill')!;
    expect(call.body).toMatchObject({ taskId: `iris-${task}`, fields: [{ ref: 'e6', value: PASSWORD, expect: { origin: 'https://shop.example' } }] });

    const refused = await browser.fill({ task, origin: 'https://shop.example', fields: [{ ref: 'e6', secret: 'shop.key' }] }, host, 'claude').catch((e: Error) => e.message);
    expect(refused).toMatch(/shop\.key cannot be typed/);
    expect(refused).not.toContain('line one');
    expect(await code(browser.fill({ task, origin: 'about:blank', fields }, host, 'claude'))).toBe('validation_failed');
    neo.tabs = [];
    expect(await code(browser.fill({ task, origin: 'https://shop.example', fields }, host, 'claude'))).toBe('browser_tab_not_found');
    const stored = JSON.stringify([await handle.db.select().from(browserTasks), await handle.db.select().from(adminEvents)]);
    expect(stored).not.toContain(PASSWORD);
  });

  it('hands files over through the transfer pool, in and out', async () => {
    const pool = new AgentTransfersService({ db: ctx.db, settings: settings(), dataRoot: root });
    const { transfer } = await pool.put({ name: 'résumé "final".txt'.replaceAll('"', ''), content_b64: Buffer.from('hello').toString('base64'), ttl_seconds: 600 }, host);
    const first = head(await browser.run({ code: 'return files.cv', files: { cv: transfer.id } }, host));
    const sent = /const files=\{"cv":"\/run\/iris\/files\/([^"]+)"\};return files\.cv/.exec(neo.runs[0]!.code);
    expect(sent).not.toBeNull();
    const onDisk = join(root, 'browser', 'files', sent![1]!);
    expect(await readFile(onDisk, 'utf8')).toBe('hello');
    expect((await stat(onDisk)).mode & 0o777).toBe(0o640);
    // Passable, not listable: a script cannot find what other agents upload.
    expect((await stat(join(root, 'browser', 'files'))).mode & 0o777).toBe(0o710);

    neo.record = { id: 'neo-run', taskId: `iris-${first.task}`, status: 'ok', downloads: [{ index: 0, suggestedFilename: '../../bill.pdf', size: 10, state: 'completed' }] };
    const got = await browser.download({ run_id: first.run_id }, host) as { transfer_id: string; name: string; size_bytes: number };
    expect(got).toMatchObject({ name: 'bill.pdf', size_bytes: 10 });
    expect(Buffer.from((await pool.get(got.transfer_id)).content_b64, 'base64').toString()).toBe('file bytes');
    expect(await browser.download({ run_id: first.run_id }, host)).toMatchObject({ transfer_id: got.transfer_id });
    expect(await code(browser.download({ run_id: first.run_id }, other))).toBe('browser_run_not_found');

    await browser.close({ task: first.task }, host);
    await expect(stat(join(root, 'browser', 'files', first.task))).rejects.toThrow();
    expect(await code(browser.run({ code: 'return 1', task: first.task }, host))).toBe('browser_task_closed');
  });

  it('records who took the screen over and never returns the stored token', async () => {
    expect(await browser.startTakeover(5, 1)).toMatchObject({ id: 'take-1', tab_id: 5, state: 'active' });
    // The viewer size makes Neo bring the locked tab to the front.
    expect(neo.calls.at(-1)!.body).toEqual({ tabId: 5, viewer: { width: 1600, height: 1000 } });
    expect(await browser.releaseTakeover('take-1', 1)).toMatchObject({ state: 'released', release_reason: 'done' });
    const secret = 'remote-token-0123456789-0123456789-abc';
    const state = await browser.setState({ source: 'remote', remote_url: 'https://neo.example.invalid', remote_token: secret }, 1);
    expect(state).toMatchObject({ source: 'remote', remote_url: 'https://neo.example.invalid', remote_token_set: true, reachable: false });
    expect(JSON.stringify(state)).not.toContain(secret);
    expect(await browser.publicState()).toMatchObject({ source: 'remote', remote_url: null });
    expect(await code(browser.setState({ remote_url: 'https://other.example.invalid' }, 1))).toBe('validation_failed');
    const events = await handle.db.select().from(adminEvents);
    expect(events.map((e) => e.type)).toEqual(expect.arrayContaining(['admin.browser.takeover', 'admin.browser.takeover_released', 'admin.browser.settings']));
    expect(JSON.stringify(events)).not.toContain(secret);
    expect(String(await settings().getRaw('browser_remote_token'))).toMatch(/^sbox:v1:/);
    await browser.setState({ source: 'local', remote_url: null, remote_token: null }, 1);
    expect(await browser.adminState()).toMatchObject({ source: 'local', reachable: true, reason: null, remote_token_set: false });
  });
});
