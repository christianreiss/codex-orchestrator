/**
 * The built-in browser (docs/browser.md): one BrowserOS Neo for the whole
 * fleet, which agents drive through the `browser_*` MCP tools and an operator
 * watches and takes over in the console.
 *
 * All agents share one profile and its logins. What separates them is the task:
 * a run sees only the tabs of the task it belongs to, and a task belongs to the
 * agent that opened it. Agents never get the browser's address or token.
 *
 * Slices: `browser/config.ts` (settings, where the browser is),
 * `browser/neo-client.ts` (the wire), `browser/tasks.ts`, `browser/runs.ts`,
 * `browser/files.ts`, `browser/reply.ts`.
 */
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import type WebSocket from 'ws';
import { z } from 'zod';
import type { RouteContext } from '../routes/index.js';
import type { BrowserTask, Host } from '../db/schema.js';
import type { Engine } from '../util/engine.js';
import { ApiError, ConflictError, ForbiddenError, NotFoundError, ValidationError } from '../http/errors.js';
import { mutateOwnerState, ownerRuntimeFor, withOwnerBackgroundScope } from '../control-plane/state/runtime.js';
import { adminAudit } from '../control-plane/state/admin.js';
import { wsPublisher } from '../ws/publisher.js';
import { AgentTransfersService } from './agent-transfers.js';
import { SecretsService } from './secrets.js';
import { SettingsService } from './settings.js';
import { BrowserConfig, browserUnavailable, type BrowserSource, type BrowserTarget } from './browser/config.js';
import { BrowserFiles } from './browser/files.js';
import { NeoClient, NeoNotSentError, type NeoReply, type NeoTakeover } from './browser/neo-client.js';
import { replyContent, type McpContent } from './browser/reply.js';
import { BrowserRuns, type BrowserRun, type RunResult } from './browser/runs.js';
import { BrowserTasks, browserCaller, neoTaskId, type BrowserCaller } from './browser/tasks.js';

const SWEEP_EVERY_MS = 10 * 60_000;
const MAX_WAIT_SECONDS = 25;
/** While somebody looks at a browser that does not answer yet, ask it this often … */
const WATCH_EVERY_MS = 3_000;
/** … and stop this long after the last look. */
const WATCH_FOR_MS = 10 * 60_000;
/** An operator whose page is gone gets this long to come back before the agent goes on. */
const TAKEOVER_GRACE_MS = 30_000;
/** How long a browser's settings count as checked before the next script. */
const SETTINGS_CHECK_MS = 5 * 60_000;
/** A finished download answers a repeated call for this long instead of storing a second copy. */
const DOWNLOAD_KEEP_MS = 10 * 60_000;

const waitSeconds = z.number().int().min(0).max(MAX_WAIT_SECONDS).default(20);
const runInput = z.strictObject({
  code: z.string().min(1).max(512 * 1024),
  task: z.uuid().optional(),
  name: z.string().trim().min(1).max(120).optional(),
  files: z.record(z.string().regex(/^[A-Za-z_][A-Za-z0-9_]{0,31}$/), z.uuid()).optional(),
  timeout_seconds: z.number().int().min(1).max(900).default(300),
  wait_seconds: waitSeconds,
  request_id: z.uuid().optional(),
});
const resultInput = z.strictObject({ run_id: z.uuid(), wait_seconds: waitSeconds });
const fillInput = z.strictObject({
  task: z.uuid(),
  origin: z.string().min(1).max(300),
  tab: z.number().int().positive().optional(),
  fields: z.array(z.strictObject({ ref: z.string().min(1).max(64), secret: z.string().min(1).max(191), keys: z.boolean().optional() })).min(1).max(16),
});
const downloadInput = z.strictObject({ run_id: z.uuid(), index: z.number().int().min(0).optional(), ttl_seconds: z.number().int().min(60).optional() });
const closeInput = z.strictObject({ task: z.uuid() });
export const browserStateInput = z.strictObject({
  enabled: z.boolean().optional(),
  source: z.enum(['local', 'remote']).optional(),
  remote_url: z.string().max(500).nullable().optional(),
  remote_token: z.string().max(4096).nullable().optional(),
  remote_ca: z.string().max(100_000).nullable().optional(),
});

export function parseBrowserInput<T extends z.ZodType>(schema: T, raw: unknown): z.output<T> {
  const parsed = schema.safeParse(raw ?? {});
  if (parsed.success) return parsed.data;
  const issue = parsed.error.issues[0];
  // Path and rule only: a value may be private.
  throw new ValidationError(`${issue?.path.join('.') || 'input'}: ${issue?.message ?? 'invalid'}`, { param: issue?.path.join('.') || undefined });
}

export interface BrowserToolReply {
  content: McpContent[];
  isError?: boolean;
}

const UNKNOWN_TEXT =
  'It is not known how far this script got: the connection to the browser broke, or the server restarted. Look at the page before you repeat anything that sends, buys or deletes.';

export class BrowserService {
  readonly config: BrowserConfig;
  private readonly tasks: BrowserTasks;
  private readonly runs = new BrowserRuns();
  private readonly files: BrowserFiles;
  private readonly secrets: SecretsService;
  private client: { key: string; neo: NeoClient; checkedAt: number } | null = null;
  private readonly starting = new Map<string, Promise<BrowserRun>>();
  private readonly downloads = new Map<string, { done: Promise<unknown>; result?: Record<string, unknown> }>();
  private sweptAt = 0;
  private watch: { until: number; timer: ReturnType<typeof setTimeout>; last: string } | null = null;
  private readonly screens = new Map<string, { open: number; timer?: ReturnType<typeof setTimeout> }>();

  constructor(private readonly ctx: Pick<RouteContext, 'db' | 'env' | 'keyring'>) {
    const settings = new SettingsService(ctx.db);
    this.config = new BrowserConfig(settings, ctx.keyring, ctx.env);
    this.tasks = new BrowserTasks(ctx.db);
    const dataRoot = ctx.env.DATA_ROOT ?? '/app/storage';
    this.files = new BrowserFiles(new AgentTransfersService({ db: ctx.db, settings, dataRoot }), this.config.filesDir, join(dataRoot, 'transfers', 'browser-incoming'));
    this.secrets = new SecretsService({ db: ctx.db, keyring: ctx.keyring });
  }

  // ── access ────────────────────────────────────────────────────────────────

  /** The host's own switch, read live: the row an MCP session carries may be older. */
  private hostAllowed(hostId: number): boolean {
    return ownerRuntimeFor(this.ctx.db).state.snapshot().hosts.get(hostId)?.browserAccess !== 0;
  }

  async toolsVisible(host: Pick<Host, 'id'>): Promise<boolean> {
    return (await this.config.enabled()) && this.hostAllowed(host.id);
  }

  private async caller(host: Host): Promise<BrowserCaller> {
    if (!(await this.config.enabled())) throw new ForbiddenError('The browser is switched off for this fleet. An operator turns it on in the console under Browser.', 'browser_disabled');
    if (!this.hostAllowed(host.id)) throw new ForbiddenError('Agents on this host may not use the browser. An operator changes that on the page of the host.', 'browser_host_disabled');
    return browserCaller(this.ctx.db, host);
  }

  /**
   * One pool of connections per configured browser; a changed setting takes
   * effect on the next call. `NeoClient.settings` also switches off the record
   * a browser elsewhere keeps, so it runs before the first script and again
   * from time to time: that browser may have been restarted.
   */
  private async neo(): Promise<NeoClient> {
    const target: BrowserTarget = await this.config.target();
    const key = JSON.stringify(target);
    // The old one is dropped, not closed: a script may still be running on it.
    if (this.client?.key !== key) this.client = { key, neo: new NeoClient(target), checkedAt: 0 };
    const client = this.client;
    if (Date.now() - client.checkedAt > SETTINGS_CHECK_MS) {
      await client.neo.settings();
      client.checkedAt = Date.now();
    }
    return client.neo;
  }

  private publish(): void {
    wsPublisher.publish('browser.changed', {});
  }

  private consoleUrl(taskId: string): string | null {
    const base = this.ctx.env.PUBLIC_BASE_URL?.replace(/\/+$/, '');
    return base ? `${base}/admin/browser?task=${taskId}` : null;
  }

  // ── agent tools ───────────────────────────────────────────────────────────

  async run(args: Record<string, unknown>, host: Host): Promise<BrowserToolReply> {
    const input = parseBrowserInput(runInput, args);
    const caller = await this.caller(host);
    const id = input.request_id ?? randomUUID();
    // A repeat joins the first call, also while that one is still getting ready.
    // No await between looking and `starting.set`, or two calls at once would both find nothing.
    const pending = this.starting.get(id);
    const known = this.runs.get(id) ?? (pending ? await pending : undefined);
    if (known) await this.tasks.owned(known.taskId, caller);
    let run = known;
    if (!run) {
      const start = this.begin(input, caller, id);
      this.starting.set(id, start);
      run = await start.finally(() => this.starting.delete(id));
      this.publish();
    }
    await this.runs.wait(run, input.wait_seconds);
    return this.view(run, input.task ? null : this.consoleUrl(run.taskId));
  }

  private async begin(input: z.output<typeof runInput>, caller: BrowserCaller, id: string): Promise<BrowserRun> {
    await this.sweep();
    const neo = await this.neo();
    const source = neo.target.source;
    // A new task takes the id of the call that opens it. Neo runs a request once per task, so a call
    // repeated after a restart of this server has to name the same task, or it would act twice.
    const taskId = input.task ?? id;
    const existing = input.task || input.request_id ? await this.tasks.byId(taskId) : null;
    if (input.task || existing) {
      const task = await this.tasks.owned(taskId, caller);
      if (task.source !== source) throw new NotFoundError('This task belongs to the browser that was configured before. Leave `task` out to open a new one.', 'browser_task_closed');
    }
    // Before the task exists: a wrong transfer id must not leave a task behind that nobody knows.
    const prelude = input.files ? await this.files.forScript(taskId, input.files, caller.host, caller.agentName, source === 'local') : '';
    const task = existing ?? (await this.tasks.create(caller, taskId, input.name ?? 'Browser task', source));
    return this.runs.start(id, task.id, () =>
      // The script outlives the call that started it, so its bookkeeping must not depend on that request.
      withOwnerBackgroundScope(() => this.execute(neo, task, caller, id, prelude + input.code, input.timeout_seconds * 1000)));
  }

  private async execute(neo: NeoClient, task: BrowserTask, caller: BrowserCaller, id: string, code: string, timeoutMs: number): Promise<RunResult> {
    let result: RunResult;
    try {
      const reply = await neo.run({
        code, timeoutMs, requestId: id, taskId: neoTaskId(task.id),
        hostData: { host: caller.host.fqdn, ...(caller.agentName ? { agent: caller.agentName } : {}) },
      });
      result = await this.converted(neo, reply, caller);
    } catch (error) {
      if (error instanceof NeoNotSentError)
        result = { status: 'error', content: [{ type: 'text', text: `The browser cannot be reached (${error.message}). Nothing was run. Tell the operator; do not switch to another browser on your own.` }] };
      else if (error instanceof ApiError && error.status < 500) result = { status: 'error', content: [{ type: 'text', text: error.message }] };
      else result = { status: 'unknown', content: [{ type: 'text', text: UNKNOWN_TEXT }] };
    }
    await this.tasks.ran(task, id, result.status).catch(() => {
      // The script has run; a missed counter must not turn its result into a failure.
    });
    this.publish();
    return result;
  }

  private async converted(neo: NeoClient, reply: NeoReply, caller: BrowserCaller): Promise<RunResult> {
    if (reply.status === 'error') {
      const text = reply.text.length ? reply.text : [reply.error?.message ?? 'The script failed'];
      return { status: 'error', content: text.map((t) => ({ type: 'text' as const, text: t })) };
    }
    try {
      return {
        status: 'ok',
        content: await replyContent(reply, {
          blob: (blobId) => neo.blob(reply.neoRunId ?? '', blobId),
          store: (name, mime, bytes) => this.files.storeBytes(name, mime, bytes, caller.host, caller.agentName),
        }),
      };
    } catch {
      // The script itself succeeded: say so, or the agent would run it twice.
      return { status: 'ok', content: [{ type: 'text', text: 'The script ran to its end, but a picture or file it returned could not be stored. Do not repeat actions; fetch the picture or file again on its own.' }] };
    }
  }

  private view(run: BrowserRun, consoleUrl: string | null = null): BrowserToolReply {
    const head = {
      task: run.taskId,
      run_id: run.id,
      status: run.result?.status ?? 'running',
      ...(consoleUrl ? { console_url: consoleUrl } : {}),
      ...(run.result ? {} : { next: 'Call browser_result with this run_id.' }),
    };
    return {
      content: [{ type: 'text', text: JSON.stringify(head) }, ...(run.result?.content ?? [])],
      ...(run.result && run.result.status !== 'ok' ? { isError: true } : {}),
    };
  }

  async result(args: Record<string, unknown>, host: Host): Promise<BrowserToolReply> {
    const input = parseBrowserInput(resultInput, args);
    const caller = await this.caller(host);
    const run = this.runs.get(input.run_id);
    if (!run) throw new NotFoundError(`No result for this run: it ended more than ten minutes ago, or the server restarted. ${UNKNOWN_TEXT}`, 'browser_run_not_found');
    const task = await this.tasks.byId(run.taskId);
    if (!task || !this.tasks.owns(task, caller)) throw new NotFoundError('No such browser run of yours.', 'browser_run_not_found');
    await this.runs.wait(run, input.wait_seconds);
    return this.view(run);
  }

  /** Types stored secrets into a page. The values pass from the store to the browser and appear in no answer. */
  async fill(args: Record<string, unknown>, host: Host, engine: Engine | null) {
    const input = parseBrowserInput(fillInput, args);
    const caller = await this.caller(host);
    const task = await this.tasks.owned(input.task, caller);
    let origin: string;
    try {
      origin = new URL(input.origin).origin;
    } catch {
      throw new ValidationError('origin must be the address of the page, such as https://example.org', { param: 'origin' });
    }
    if (origin === 'null') throw new ValidationError('origin must be an http or https address', { param: 'origin' });
    const neo = await this.neo();
    const tabs = (await neo.tabs()).filter((tab) => tab.taskId === neoTaskId(task.id));
    const tab = input.tab === undefined ? (tabs.length === 1 ? tabs[0] : undefined) : tabs.find((t) => t.tabId === input.tab);
    if (!tab)
      throw new ConflictError(
        tabs.length ? 'This task has several tabs. Pass `tab` with the page.tabId of the right one.' : 'This task has no open tab.',
        tabs.length ? 'browser_tab_ambiguous' : 'browser_tab_not_found',
        { tabs: tabs.map((t) => t.tabId) },
      );
    const fields = [];
    for (const field of input.fields) {
      const { value } = await this.secrets.getForHost(field.secret, host, engine);
      // Neo's own rule; its message would not say which secret is meant.
      if (value.length > 256 || [...value].some((c) => c < ' ' || c === '\u007f'))
        throw new ValidationError(`The secret ${field.secret} cannot be typed into a field: it is longer than 256 characters or has several lines`, { param: 'fields' });
      fields.push({ ref: field.ref, value, ...(field.keys ? { keys: true } : {}), expect: { origin } });
    }
    const result = await neo.fill(tab.tabId, { requestId: randomUUID(), taskId: neoTaskId(task.id), fields });
    return {
      task: task.id,
      outcome: result.outcome,
      delivery: result.delivery,
      ...(result.at === undefined ? {} : { stopped_at_field: result.at }),
      ...(result.error ? { error: { code: result.error.code, message: result.error.message } } : {}),
      next: result.outcome === 'entered' ? 'The fields hold the values. Submit the form with browser_run and look at the page.' : 'Take a new snapshot before you try again.',
    };
  }

  async download(args: Record<string, unknown>, host: Host) {
    const input = parseBrowserInput(downloadInput, args);
    const caller = await this.caller(host);
    const neo = await this.neo();
    // Neo knows our run id as the request id, also after a restart of this server.
    let summary = await neo.runByRequest(input.run_id);
    const taskId = (summary as { taskId?: string } | null)?.taskId?.replace(/^iris-/, '');
    const task = taskId ? await this.tasks.byId(taskId) : null;
    if (!summary || !task || !this.tasks.owns(task, caller)) throw new NotFoundError('No such browser run of yours.', 'browser_run_not_found');
    // Neo writes a run's record shortly after its answer.
    for (let i = 0; summary?.status === 'running' && !this.runs.running(task.id).length && i < 12; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 250));
      summary = await neo.runByRequest(input.run_id);
    }
    if (!summary || summary.status === 'running') throw new ConflictError('This script is still running. Fetch its result first.', 'browser_task_busy');
    const files = (await neo.runRecord(summary.id)).downloads ?? [];
    const listed = files.map((f) => ({ index: f.index, name: f.suggestedFilename, state: f.state, ...(f.size === undefined ? {} : { size_bytes: f.size }) }));
    const pick = input.index === undefined ? (files.length === 1 ? files[0] : undefined) : files.find((f) => f.index === input.index);
    if (!pick) {
      if (files.length && input.index === undefined) return { run_id: input.run_id, downloads: listed, next: 'Pass `index` to fetch one of them.' };
      throw new NotFoundError('This run downloaded no such file. In the script, wait for the `download` event and `await download.path()` before you return.', 'browser_download_not_found', { downloads: listed });
    }
    if (pick.state !== 'completed') throw new ConflictError('The download was not finished when the script ended. `await download.path()` in the script before you return.', 'browser_download_incomplete', { downloads: listed });
    return this.fetchOnce(`${input.run_id}/${pick.index}`, { run_id: input.run_id, index: pick.index }, async () => {
      const response = await neo.download(summary!.id, pick.index);
      return this.files.storeStream(pick.suggestedFilename || 'download', response.body, host, caller.agentName, input.ttl_seconds);
    });
  }

  /** A large file outlasts a tool call. The server goes on, and the same call again joins it instead of starting over. */
  private async fetchOnce(key: string, head: Record<string, unknown>, work: () => Promise<Record<string, unknown>>) {
    let job = this.downloads.get(key);
    if (!job) {
      const mine: { done: Promise<unknown>; result?: Record<string, unknown> } = { done: Promise.resolve() };
      mine.done = withOwnerBackgroundScope(work).then(
        (result) => {
          mine.result = result;
          setTimeout(() => this.downloads.delete(key), DOWNLOAD_KEEP_MS).unref?.();
        },
        (error: unknown) => {
          this.downloads.delete(key);
          throw error;
        },
      );
      // Whoever waits gets the error; when nobody does any more it must not end the process.
      mine.done.catch(() => {});
      this.downloads.set(key, mine);
      job = mine;
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([job.done, new Promise<void>((resolve) => { timer = setTimeout(resolve, MAX_WAIT_SECONDS * 1000); })]).finally(() => clearTimeout(timer));
    return job.result ? { ...head, ...job.result } : { ...head, status: 'running', next: 'The file is large and still on its way. Call browser_download again with the same arguments.' };
  }

  async close(args: Record<string, unknown>, host: Host) {
    const input = parseBrowserInput(closeInput, args);
    const caller = await this.caller(host);
    const task = await this.tasks.owned(input.task, caller);
    await this.closeTask(task);
    return { task: task.id, closed: true };
  }

  private async closeTask(task: BrowserTask): Promise<void> {
    if (this.runs.running(task.id).length) throw new ConflictError('A script is still running in this task.', 'browser_task_busy');
    const neo = await this.neo();
    if (neo.target.source === task.source) {
      const reply = await neo
        .run({ code: 'for (const p of context.pages()) await p.close(); return true', timeoutMs: 30_000, requestId: randomUUID(), taskId: neoTaskId(task.id), hostData: {} })
        .catch((error: unknown) => {
          throw browserUnavailable('The browser did not confirm that the tabs are closed', error instanceof NeoNotSentError ? error.message : 'unreachable');
        });
      if (reply.status === 'error') throw new ConflictError('The browser could not close every tab of this task', 'browser_close_failed');
    }
    await this.tasks.close(task.id);
    await this.files.drop(task.id);
    this.publish();
  }

  /** On use, not on a timer: a browser nobody calls has nothing new to clean up. */
  private async sweep(): Promise<void> {
    if (Date.now() - this.sweptAt < SWEEP_EVERY_MS) return;
    this.sweptAt = Date.now();
    await this.tasks.sweep();
    const open = new Set((await this.tasks.list(1000)).filter((task) => task.status === 'open').map((task) => task.id));
    await this.files.dropExcept(open);
  }

  // ── console ───────────────────────────────────────────────────────────────

  private async probe(): Promise<{ reachable: boolean; reason: string | null }> {
    try {
      const neo = await this.neo();
      await neo.settings();
      return { reachable: true, reason: null };
    } catch (error) {
      return { reachable: false, reason: error instanceof ApiError ? String(error.extra?.['reason'] ?? error.code) : 'unreachable' };
    }
  }

  async adminState() {
    const [view, probe] = await Promise.all([this.config.view(), this.probe()]);
    if (!probe.reachable) this.watchFrom(probe.reason ?? '');
    return { ...view, ...probe, running: this.runs.running().length };
  }

  /** For whoever may only look: whether it works, not where it is. */
  async publicState() {
    return { ...(await this.adminState()), remote_url: null };
  }

  /**
   * An installation or a restart happens outside this process and sends no event.
   * So the server looks for whoever has the page open, and says so when it changes.
   */
  private watchFrom(reason: string): void {
    const until = Date.now() + WATCH_FOR_MS;
    if (this.watch) {
      this.watch.until = until;
      this.watch.last = reason;
      return;
    }
    const arm = () => {
      const timer = setTimeout(() => void withOwnerBackgroundScope(async () => {
        const watch = this.watch;
        if (!watch) return;
        const now = await this.probe();
        if (now.reachable || Date.now() > watch.until) this.watch = null;
        else watch.timer = arm();
        if (now.reachable || (now.reason ?? '') !== watch.last) {
          watch.last = now.reason ?? '';
          this.publish();
        }
      }).catch(() => { this.watch = null; }), WATCH_EVERY_MS);
      timer.unref?.();
      return timer;
    };
    this.watch = { until, last: reason, timer: arm() };
  }

  async setState(raw: unknown, adminUserId: number) {
    const input = parseBrowserInput(browserStateInput, raw);
    const remote = { url: input.remote_url, token: input.remote_token, ca: input.remote_ca };
    if (Object.values(remote).some((value) => value !== undefined)) await this.config.setRemote(remote);
    if (input.source) await this.config.setSource(input.source satisfies BrowserSource);
    if (input.enabled !== undefined) await this.config.setEnabled(input.enabled);
    await this.audit('admin.browser.settings', {
      admin_user_id: adminUserId,
      ...(input.enabled === undefined ? {} : { enabled: input.enabled }),
      ...(input.source ? { source: input.source } : {}),
      ...(input.remote_url === undefined ? {} : { remote_url_changed: true }),
      ...(input.remote_token === undefined ? {} : { remote_token_changed: true }),
      ...(input.remote_ca === undefined ? {} : { remote_ca_changed: true }),
    });
    wsPublisher.publish('settings.changed', { kind: 'browser' });
    this.publish();
    return this.adminState();
  }

  private async audit(type: string, payload: Record<string, unknown>): Promise<void> {
    await mutateOwnerState(ownerRuntimeFor(this.ctx.db), {
      kind: type,
      payload: {},
      prepare(ctx) {
        adminAudit(ctx, type, payload);
        return null;
      },
    });
  }

  async adminTasks() {
    const hosts = ownerRuntimeFor(this.ctx.db).state.snapshot().hosts;
    const [rows, tabs] = await Promise.all([this.tasks.list(), this.neo().then((neo) => neo.tabs()).catch(() => [])]);
    const view = (task: BrowserTask) => ({
      id: task.id,
      name: task.name,
      host_id: task.hostId,
      host: hosts.get(task.hostId)?.fqdn ?? null,
      agent: task.agentName,
      status: task.status,
      running: this.runs.running(task.id).length > 0,
      run_count: task.runCount,
      last_run_status: task.lastRunStatus,
      created_at: task.createdAt,
      updated_at: task.updatedAt,
      closed_at: task.closedAt,
      tabs: tabs.filter((tab) => tab.taskId === neoTaskId(task.id)).map((tab) => ({ tab_id: tab.tabId, title: tab.title, url: tab.url })),
    });
    const known = new Set(rows.map((task) => neoTaskId(task.id)));
    return {
      tasks: rows.map(view),
      // Tabs an operator opened by hand, which belong to no agent.
      other_tabs: tabs.filter((tab) => tab.owner !== 'neo' && !(tab.taskId && known.has(tab.taskId))).map((tab) => ({ tab_id: tab.tabId, title: tab.title, url: tab.url })),
    };
  }

  async adminCloseTask(id: string, adminUserId: number) {
    const task = await this.tasks.byId(id);
    if (!task || task.status !== 'open') throw new NotFoundError('No such open browser task', 'browser_task_not_found');
    await this.closeTask(task);
    await this.audit('admin.browser.task_closed', { admin_user_id: adminUserId, task_id: id });
    return { id, closed: true };
  }

  private takeoverView(takeover: NeoTakeover) {
    return { id: takeover.id, tab_id: takeover.tabId, state: takeover.state, release_reason: takeover.releaseReason ?? null, expires_at: new Date(takeover.expiresAt).toISOString() };
  }

  /** Locks the agent out of one tab until the operator gives it back, or for 20 minutes at most. */
  async startTakeover(tabId: number, adminUserId: number) {
    const takeover = await (await this.neo()).startTakeover(tabId);
    await this.audit('admin.browser.takeover', { admin_user_id: adminUserId, tab_id: tabId, takeover_id: takeover.id });
    this.publish();
    return this.takeoverView(takeover);
  }

  /**
   * A closed laptop must not keep an agent locked out for 20 minutes: when the
   * last screen of a takeover is gone and none returns, it is given back.
   */
  private screenOf(takeoverId: string): () => void {
    const screen = this.screens.get(takeoverId) ?? { open: 0 };
    this.screens.set(takeoverId, screen);
    screen.open += 1;
    clearTimeout(screen.timer);
    let left = false;
    return () => {
      if (left) return;
      left = true;
      screen.open -= 1;
      if (screen.open > 0) return;
      screen.timer = setTimeout(() => {
        this.screens.delete(takeoverId);
        void withOwnerBackgroundScope(async () => {
          // Already given back or ended is the usual case, and no error.
          await (await this.neo()).releaseTakeover(takeoverId).catch(() => null);
          this.publish();
        }).catch(() => {});
      }, TAKEOVER_GRACE_MS);
      screen.timer.unref?.();
    };
  }

  async releaseTakeover(id: string, adminUserId: number) {
    const takeover = await (await this.neo()).releaseTakeover(id);
    await this.audit('admin.browser.takeover_released', { admin_user_id: adminUserId, takeover_id: id });
    this.publish();
    return this.takeoverView(takeover);
  }

  /** The operator's screen. Control is audited here, because the socket is the act. */
  async openDisplay(query: { mode: 'view' | 'control'; task?: string; takeover?: string }, adminUserId: number): Promise<WebSocket> {
    const neo = await this.neo();
    if (query.mode === 'control') await this.audit('admin.browser.control', { admin_user_id: adminUserId, takeover_id: query.takeover ?? null });
    const screen = neo.openDisplay({
      mode: query.mode,
      ...(query.mode === 'view' && query.task ? { followTask: neoTaskId(query.task) } : {}),
      ...(query.mode === 'control' && query.takeover ? { release: query.takeover } : {}),
    });
    if (query.mode === 'control' && query.takeover) screen.once('close', this.screenOf(query.takeover));
    return screen;
  }
}

let shared: { db: unknown; service: BrowserService } | null = null;
/** One instance per database handle: MCP and the console share the runs in memory. */
export function browserService(ctx: Pick<RouteContext, 'db' | 'env' | 'keyring'>): BrowserService {
  if (!shared || shared.db !== ctx.db) shared = { db: ctx.db, service: new BrowserService(ctx) };
  return shared.service;
}
