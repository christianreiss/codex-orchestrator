/** Iris Chat, docs/chat.md "Console API", for the console and, as listed in routes/companion/chat.ts, for the app. Everything is scoped to the caller. */
import { randomUUID } from 'node:crypto';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { WebSocket } from 'ws';
import { z } from 'zod';
import type { RouteContext } from '../../index.js';
import { ApiError, ConflictError, ForbiddenError, NotFoundError, ServiceUnavailableError, UnauthorizedError, ValidationError } from '../../../http/errors.js';
import { installRawBodyPassthrough } from '../../../http/gateway-dispatch.js';
import { createGatewayLifecycle } from '../../../http/gateway-lifecycle.js';
import { ok, raw } from '../../../http/reply.js';
import { AdminEventsService } from '../../../services/admin-events.js';
import {
  branchSchema,
  connectSchema,
  CHAT_ENABLED_FLAG,
  createSchema,
  decisionSchema,
  documentSchema,
  FILE_BYTES,
  handoverSchema,
  idSchema,
  importSchema,
  keepSchema,
  listSchema,
  MAX_FILES,
  memorySchema,
  moduleSchema,
  patchSchema,
  projectPatchSchema,
  projectSchema,
  retrySchema,
  sendSchema,
  pushSchema,
  settingsSchema,
  taskSchema,
  timingSchema,
  TEXT_CHARS,
  VOICE_ENABLED_FLAG,
} from '../../../services/chat/contracts.js';
import { CHAT_CREDIT_FLAG } from '../../../services/chat/credit.js';
import { fileName, IMAGE_TYPES, kindOf, newestByName, PDF_TYPE, TEXT_TYPE } from '../../../services/chat/files.js';
import type { LiveEvent } from '../../../services/chat/live.js';
import { ChatService } from '../../../services/chat/service.js';
import { answerMcp } from '../../../services/chat/tools.js';
import { startSchema, Talk } from '../../../services/chat/talk.js';
import { zip } from '../../../services/chat/zip.js';
import { upcoming } from '../../../services/chat/tasks.js';
import { PRODUCT_NAME } from '../../../util/product.js';
import { SettingsService } from '../../../services/settings.js';
import { sameOrigin, whileSignedIn, whileThere, whileValid } from '../../../ws/guard.js';
import { registerWebsocketTransport } from '../../../ws/transport.js';
import { appCaller, appDoor, mirrorChatForApp } from '../../companion/chat.js';

function parse<S extends z.ZodTypeAny>(schema: S, value: unknown): z.output<S> {
  const result = schema.safeParse(value);
  if (result.success) return result.data;
  const issue = result.error.issues[0];
  throw new ValidationError(issue?.message ?? 'Invalid input', { param: issue?.path.join('.') });
}
const user = (req: FastifyRequest) => appCaller(req)?.userId ?? req.admin!.user.id;
const id = (req: FastifyRequest) => parse(idSchema, req.params).id;
/** One part of an import. */
const IMPORT_BYTES = 40 * 1024 * 1024;
/** Microphones and loudspeakers of one user at the same time. */
const MAX_TALKS = 3;
/** Open live answers of one user over all tabs, and of each paired device. */
const MAX_STREAMS = 12;

export async function registerAdminChatRoutes(app: FastifyInstance, ctx: RouteContext): Promise<void> {
  const chat = new ChatService(ctx, app.log);
  const { store } = chat;
  const streams = new Set<() => void>();
  app.addHook('onReady', async () => chat.start());
  app.addHook('preClose', async () => {
    await chat.close();
    for (const close of [...streams]) close();
  });
  /** Behind `app.requireAdmin` on every route that needs the module. */
  const enabled = async () => {
    if (!store.enabled()) throw new ServiceUnavailableError('The chat is switched off', 'chat_disabled');
  };
  const door = appDoor(ctx);
  mirrorChatForApp(app, door, enabled);

  const saveTask = async (req: FastifyRequest, taskId: string, existing: boolean) => {
    const input = parse(taskSchema, req.body);
    if (input.selection) input.selection = await chat.engines.resolve(input.selection);
    return chat.tasks.save(user(req), taskId, input, existing);
  };

  app.get('/admin/chat/status', { preHandler: app.requireAdmin }, async (req) => {
    const on = store.enabled();
    const engines = on ? await chat.engines.status() : [];
    const chosen = on ? await chat.engines.preferred(engines, (await store.settings(user(req))).selection) : null;
    const reason = !on ? 'disabled' : !engines.length ? 'no_engine' : chosen ? null : (engines[0]!.reason ?? 'no_engine');
    return ok({
      enabled: on, available: !reason, reason, engines, default: chosen,
      voice: await chat.voice.state(), fleet_admin: chat.admin.offered(user(req)),
      limits: { text_chars: TEXT_CHARS, files: MAX_FILES, file_bytes: FILE_BYTES, accept: (await chat.workspace.sandbox.available()) ? ['*/*'] : [...IMAGE_TYPES, PDF_TYPE, TEXT_TYPE] },
    });
  });
  const switches = async () => {
    const settings = new SettingsService(ctx.db);
    const { state, renewsAt } = await chat.credit.credit();
    return ok({ enabled: await settings.getFlag(CHAT_ENABLED_FLAG, true), voice: await settings.getFlag(VOICE_ENABLED_FLAG, true), credit: chat.credit.enabled(), credit_state: state, credit_renews_at: renewsAt });
  };
  app.get('/admin/chat/module', { preHandler: app.requireAdmin }, switches);
  app.put('/admin/chat/module', { preHandler: app.requireAdmin }, async (req) => {
    const { enabled, voice, credit } = parse(moduleSchema, req.body), settings = new SettingsService(ctx.db);
    await settings.set(CHAT_ENABLED_FLAG, enabled ? '1' : '0');
    if (voice !== undefined) await settings.set(VOICE_ENABLED_FLAG, voice ? '1' : '0');
    if (credit !== undefined) await settings.set(CHAT_CREDIT_FLAG, credit ? '1' : '0');
    await new AdminEventsService(ctx.db).record({ type: 'chat.module', payload: { user_id: user(req), enabled, ...(voice === undefined ? {} : { voice }), ...(credit === undefined ? {} : { credit }) } });
    return switches();
  });

  app.get('/admin/chat/conversations', { preHandler: [app.requireAdmin, enabled] }, async (req) => {
    const { archived, ...filter } = parse(listSchema, req.query);
    return ok(await store.list(user(req), { ...filter, archived: archived === '1' }));
  });
  app.post('/admin/chat/conversations', { preHandler: [app.requireAdmin, enabled] }, async (req) => {
    const input = parse(createSchema, req.body);
    if (input.fleet_admin) chat.admin.assertOffered(user(req));
    return ok(await store.create(user(req), input.id, input.selection ? await chat.engines.resolve(input.selection) : null, { projectId: input.project_id, temporary: input.temporary, fleetAdmin: input.fleet_admin, memoryOff: input.memory_off }));
  });
  app.get('/admin/chat/conversations/:id', { preHandler: [app.requireAdmin, enabled] }, async (req) =>
    ok({ ...(await store.detail(user(req), id(req))), documents: await chat.documents.of({ userId: user(req), conversationId: id(req) }) }));
  app.patch('/admin/chat/conversations/:id', { preHandler: [app.requireAdmin, enabled] }, async (req) => {
    const change = parse(patchSchema, req.body);
    if (change.fleet_admin) chat.admin.assertOffered(user(req));
    if (change.selection) change.selection = await chat.engines.resolve(change.selection);
    return ok(await store.patch(user(req), id(req), change));
  });
  app.delete('/admin/chat/conversations/:id', { preHandler: [app.requireAdmin, enabled] }, async (req) => {
    await chat.remove(user(req), id(req));
    return ok({ deleted: true });
  });
  app.post('/admin/chat/conversations/:id/messages', { preHandler: [app.requireAdmin, enabled] }, async (req, reply) => {
    const input = parse(sendSchema, req.body);
    input.selection = await chat.engines.resolve(input.selection);
    return reply.code(202).send(ok(await store.send(user(req), id(req), input)));
  });
  app.post('/admin/chat/conversations/:id/messages/:mid/retry', { preHandler: [app.requireAdmin, enabled] }, async (req, reply) => {
    const input = parse(retrySchema, req.body);
    input.selection = await chat.engines.resolve(input.selection);
    const { mid } = parse(z.object({ mid: z.guid() }).passthrough(), req.params);
    return reply.code(202).send(ok(await store.retry(user(req), id(req), mid.toLowerCase(), input)));
  });
  app.post('/admin/chat/conversations/:id/branch', { preHandler: [app.requireAdmin, enabled] }, async (req) =>
    ok(await store.show(user(req), id(req), parse(branchSchema, req.body).message_id)));

  app.get('/admin/chat/conversations/:id/export', { preHandler: [app.requireAdmin, enabled] }, async (req, reply) => {
    const { format } = parse(z.object({ format: z.enum(['md', 'docx', 'pdf']).default('md') }).passthrough(), req.query);
    const { title, markdown } = await chat.export(user(req), id(req)), bytes = format === 'md' ? Buffer.from(markdown) : await chat.workspace.sandbox.export(markdown, format);
    if (!bytes) throw new ConflictError('The conversation could not be converted', 'chat_document_export');
    return raw(reply)
      .header('content-type', format === 'md' ? 'text/markdown; charset=utf-8' : 'application/octet-stream')
      .header('content-disposition', `attachment; filename*=UTF-8''${encodeURIComponent(`${fileName(title).slice(0, 120)}.${format}`)}`)
      .header('x-content-type-options', 'nosniff')
      .send(bytes);
  });
  app.get('/admin/chat/search', { preHandler: [app.requireAdmin, enabled] }, async (req) => {
    const { query, project } = parse(z.object({ query: z.string().trim().min(2).max(300), project: z.guid().optional() }).passthrough(), req.query);
    const { hits, complete } = await store.search(user(req), query, { limit: 40, projectId: project?.toLowerCase() });
    return ok({ results: hits, complete });
  });
  // The page reads the export file itself and sends what the user picked, in parts.
  app.post('/admin/chat/import', { preHandler: [app.requireAdmin, enabled], bodyLimit: IMPORT_BYTES }, async (req) => {
    const input = parse(importSchema, req.body), written: string[] = [];
    try {
      const known = new Set(store.imported(user(req), input.source, input.conversations.map((conversation) => conversation.key)));
      const fresh = await Promise.all(input.conversations.filter((conversation) => !known.has(conversation.key)).map(async (conversation) => ({
        ...conversation,
        messages: await Promise.all(conversation.messages.map(async (message) => ({
          ...message,
          files: await Promise.all(message.files.filter((file) => file.text).map(async (file) => {
            const bytes = Buffer.from(file.text), name = fileName(file.name), ref = { id: randomUUID(), name, media_type: TEXT_TYPE, size_bytes: bytes.length, kind: kindOf(name, TEXT_TYPE) };
            await chat.bytes.write(ref.id, bytes);
            written.push(ref.id);
            return ref;
          })),
        }))),
      })));
      const result = await store.import(user(req), input.source, fresh);
      return ok({ imported: result.imported, skipped: input.conversations.length - result.imported });
    } catch (error) {
      await chat.bytes.remove(written);
      throw error;
    }
  });
  app.post('/admin/chat/import/known', { preHandler: [app.requireAdmin, enabled] }, async (req) => {
    const { source, keys } = parse(z.object({ source: importSchema.shape.source, keys: z.array(z.string().max(200)).max(25_000) }).strict(), req.body);
    return ok({ keys: store.imported(user(req), source, keys) });
  });

  app.get('/admin/chat/projects', { preHandler: [app.requireAdmin, enabled] }, async (req) =>
    ok({ projects: await chat.projects.list(user(req)), can_connect: chat.connection.offered(user(req)) }));
  app.post('/admin/chat/projects', { preHandler: [app.requireAdmin, enabled] }, async (req) => ok(await chat.projects.create(user(req), parse(projectSchema, req.body))));
  app.get('/admin/chat/projects/:id', { preHandler: [app.requireAdmin, enabled] }, async (req) =>
    ok({ project: await chat.projects.get(user(req), id(req)), files: await chat.projects.store(user(req), id(req)).files(), memories: await store.memories(user(req), id(req)) }));
  app.patch('/admin/chat/projects/:id', { preHandler: [app.requireAdmin, enabled] }, async (req) => ok(await chat.projects.patch(user(req), id(req), parse(projectPatchSchema, req.body))));
  app.delete('/admin/chat/projects/:id', { preHandler: [app.requireAdmin, enabled] }, async (req) => {
    await chat.bytes.remove(await chat.projects.delete(user(req), id(req)));
    return ok({ deleted: true });
  });
  app.delete('/admin/chat/projects/:id/files/:file', { preHandler: [app.requireAdmin, enabled] }, async (req) => {
    const { file } = parse(z.object({ file: z.guid() }).passthrough(), req.params);
    await chat.projects.store(user(req), id(req)).drop(file.toLowerCase());
    return ok({ deleted: true });
  });
  app.post('/admin/chat/projects/:id/fleet', { preHandler: [app.requireAdmin, enabled] }, async (req) => {
    const renamed = await chat.connection.connect(user(req), id(req), parse(connectSchema, req.body));
    return ok({ project: await chat.projects.get(user(req), id(req)), renamed });
  });
  app.delete('/admin/chat/projects/:id/fleet', { preHandler: [app.requireAdmin, enabled] }, async (req) => {
    await chat.connection.disconnect(user(req), id(req));
    return ok({ project: await chat.projects.get(user(req), id(req)) });
  });

  app.get('/admin/chat/tasks', { preHandler: [app.requireAdmin, enabled] }, async (req) => ok({ tasks: await chat.tasks.list(user(req)) }));
  app.post('/admin/chat/tasks', { preHandler: [app.requireAdmin, enabled] }, async (req) => ok(await saveTask(req, randomUUID(), false)));
  app.put('/admin/chat/tasks/:id', { preHandler: [app.requireAdmin, enabled] }, async (req) => ok(await saveTask(req, id(req), true)));
  app.delete('/admin/chat/tasks/:id', { preHandler: [app.requireAdmin, enabled] }, async (req) => {
    await chat.tasks.delete(user(req), id(req));
    return ok({ deleted: true });
  });
  app.post('/admin/chat/tasks/:id/run', { preHandler: [app.requireAdmin, enabled] }, async (req) => {
    const ran = await chat.tasks.run(id(req), { userId: user(req), key: randomUUID() });
    return ok({ conversation_id: ran!.conversationId });
  });
  app.post('/admin/chat/tasks/preview', { preHandler: [app.requireAdmin, enabled] }, async (req) => {
    const timing = parse(timingSchema, req.body);
    return ok({ next: upcoming(timing, timing.kind === 'once' ? 1 : 5) });
  });

  app.get('/admin/chat/push', { preHandler: [app.requireAdmin, enabled] }, async (req) => ok(await chat.push.state(user(req))));
  app.post('/admin/chat/push', { preHandler: [app.requireAdmin, enabled] }, async (req) => {
    await chat.push.subscribe(user(req), parse(z.object({ subscription: pushSchema }).strict(), req.body).subscription);
    return ok(await chat.push.state(user(req)));
  });
  app.delete('/admin/chat/push', { preHandler: [app.requireAdmin, enabled] }, async (req) => {
    await chat.push.unsubscribe(user(req), parse(z.object({ endpoint: z.string().max(2000) }).strict(), req.body).endpoint);
    return ok(await chat.push.state(user(req)));
  });
  app.post('/admin/chat/push/test', { preHandler: [app.requireAdmin, enabled] }, async (req) =>
    ok({ sent: await chat.push.notify(user(req), { title: `${PRODUCT_NAME} Chat`, body: 'Notifications work', event: 'answer', conversation_id: '' }) }));

  app.post('/admin/chat/conversations/:id/seen', { preHandler: [app.requireAdmin, enabled] }, async (req) => {
    await store.seen(user(req), id(req));
    chat.saw(id(req));
    return ok({ seen: true });
  });
  app.post('/admin/chat/actions/:id/decision', { preHandler: [app.requireAdmin, enabled] }, async (req) => {
    const { approve, confirm_text } = parse(decisionSchema, req.body);
    return ok(await chat.decide(user(req), id(req), approve, confirm_text, appCaller(req)?.deviceId));
  });

  app.post('/admin/chat/runs/:id/stop', { preHandler: [app.requireAdmin, enabled] }, async (req) => {
    const run = store.ownRun(user(req), id(req));
    if (run) await chat.stop(run);
    return ok({ stopped: true });
  });
  const open = new Map<number | string, number>();
  /** The stream each device holds of an answer. When it asks again, the old one is dead, and nothing else would say so. */
  const onDevice = new Map<string, () => void>();
  app.get('/admin/chat/runs/:id/events', { preHandler: [app.requireAdmin, enabled] }, async (req, reply) => {
    const userId = user(req), runId = id(req), sessionId = req.admin?.session.id, device = appCaller(req);
    /** Until when the login that asks holds: the app's pairing or the console's session. */
    const until = device?.until ?? (() => Date.parse(store.owner.state.snapshot().table('adminSessions').get(sessionId!)?.expiresAt ?? ''));
    const holder = device?.deviceId ?? userId, again = device && `${device.deviceId}:${runId}`;
    if (again) onDevice.get(again)?.();
    if ((open.get(holder) ?? 0) >= MAX_STREAMS) throw new ApiError('Too many open chat tabs', { status: 429 });
    const run = store.ownRun(userId, runId);
    // An answer that ended before this process started, or a minute ago, is its stored message.
    const stored = run ? null : await store.message(userId, runId);
    const live = chat.live.get(runId) ?? (run ? chat.live.open(runId) : undefined);
    if (!live && !stored) throw new NotFoundError('Answer not found');
    const after = Number(req.headers['last-event-id'] ?? 0) || 0;
    open.set(holder, (open.get(holder) ?? 0) + 1);
    reply.hijack();
    reply.raw.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store, no-transform', 'X-Accel-Buffering': 'no' });
    reply.raw.write('retry: 1000\n\n');
    let closed = false, unfollow = () => {};
    const close = () => {
      if (closed) return;
      closed = true;
      unfollow();
      clearInterval(keepalive);
      streams.delete(close);
      if (again && onDevice.get(again) === close) onDevice.delete(again);
      const left = (open.get(holder) ?? 1) - 1;
      if (left > 0) open.set(holder, left);
      else open.delete(holder);
      reply.raw.end();
    };
    const write = (text: string) => {
      if (closed) return;
      // The answer outlives the login that asked for it; reading it does not.
      if (!(until() > Date.now()) || !store.allowed(userId)) return close();
      // A reader that cannot keep up reconnects and continues after its last event.
      if (!reply.raw.write(text) && reply.raw.writableLength > 4 * 1024 * 1024) close();
    };
    const send = (event: LiveEvent) => {
      write(`id: ${event.id}\nevent: ${event.event}\ndata: ${JSON.stringify(event.data)}\n\n`);
      if (event.event === 'done') close();
    };
    const keepalive = setInterval(() => write(': keepalive\n\n'), 15_000);
    keepalive.unref();
    streams.add(close);
    if (again) onDevice.set(again, close);
    reply.raw.once('close', close);
    if (live) {
      unfollow = live.follow(after, send);
      if (closed) unfollow();
    } else send({ id: after + 1, event: 'done', data: { message: stored } });
  });

  app.post('/admin/chat/voice/prepare', { preHandler: [app.requireAdmin, enabled] }, async () => ok(await chat.voice.prepare()));
  await registerWebsocketTransport(app);
  const talks = new Map<number, number>();
  const voiceSession = (socket: WebSocket, req: FastifyRequest) => {
    const userId = user(req);
    let talk: Talk | undefined, unwatch: (() => void) | null = null, closed = false;
    const end = (code = 1000, reason = '') => {
      if (closed) return;
      closed = true;
      unping();
      unwatch?.();
      streams.delete(end);
      talks.set(userId, Math.max(0, (talks.get(userId) ?? 1) - 1));
      talk?.end();
      try { socket.close(code, reason.slice(0, 120)); } catch { /* already gone */ }
    };
    const failed = (error: unknown) => {
      if (!(error instanceof ApiError)) req.log.error({ err: error }, 'chat voice failed');
      end(4003, error instanceof ApiError ? error.code : 'voice_failed');
    };
    const unping = whileThere(socket, () => end());
    talks.set(userId, (talks.get(userId) ?? 0) + 1);
    streams.add(end);
    socket.on('close', () => end());
    socket.on('error', () => end());
    const over = () => (store.voiceEnabled() ? end(4001, 'signed out') : end(4003, 'voice_off')), device = appCaller(req);
    unwatch = device
      ? whileValid(ctx, () => (store.allowed(userId) && store.voiceEnabled() ? device.until() : NaN), over)
      : whileSignedIn(ctx, req, 'chat.use', over, () => store.voiceEnabled());
    if (!unwatch) return;
    if (talks.get(userId)! > MAX_TALKS) return end(4003, 'voice_busy');
    socket.on('message', (data: Buffer, binary: boolean) => {
      try {
        if (binary) return talk?.microphone(data);
        const order: unknown = JSON.parse(data.toString('utf8'));
        if (talk) return talk.order(order);
        talk = new Talk(chat, userId, parse(startSchema, order), {
          json: (event) => { if (!closed) socket.send(JSON.stringify(event)); },
          sound: (bytes) => { if (!closed) socket.send(bytes, { binary: true }); },
          close: (code, reason) => (code === 1000 ? end() : end(4003, reason)),
        }, failed);
        talk.open().catch(failed);
      } catch (error) {
        failed(error instanceof SyntaxError ? new ValidationError('Not JSON') : error);
      }
    });
  };
  app.get('/admin/chat/voice/session', {
    websocket: true,
    preHandler: [app.requireAdmin, enabled, async (req: FastifyRequest) => {
      if (!sameOrigin(req.headers.origin, req.headers.host, ctx.env.PUBLIC_BASE_URL)) throw new ForbiddenError('Origin not allowed', 'origin_not_allowed');
    }],
  }, voiceSession);
  app.get('/companion/v1/chat/voice/session', { websocket: true, preHandler: [door, enabled] }, voiceSession);

  // The file is the body itself, whatever its type; `sniff` decides what it is.
  await app.register(async (app) => {
    app.removeAllContentTypeParsers();
    app.addContentTypeParser('*', { parseAs: 'buffer', bodyLimit: FILE_BYTES }, (_req, body, done) => done(null, body));
    app.post('/admin/chat/files', { preHandler: [app.requireAdmin, enabled], bodyLimit: FILE_BYTES }, async (req) => {
      const { name, project, replaces } = parse(z.object({ name: z.string().max(500).optional(), project: z.guid().optional(), replaces: z.string().max(64).optional() }), req.query);
      if (!Buffer.isBuffer(req.body)) throw new ValidationError('Send the file as the request body');
      if (project) return ok(await chat.workspace.addTo(chat.projects.store(user(req), project.toLowerCase()), name ?? '', req.body, replaces));
      return ok(await chat.workspace.add(user(req), null, name ?? '', req.body));
    });
  });
  app.get('/admin/chat/files/:id', { preHandler: [app.requireAdmin, enabled] }, async (req, reply) => {
    const file = await chat.file(user(req), id(req));
    const bytes = await chat.bytes.read(file.id).catch(() => {
      throw new NotFoundError('File not found');
    });
    const image = (IMAGE_TYPES as readonly string[]).includes(file.media_type);
    return raw(reply)
      .header('content-type', file.media_type === TEXT_TYPE ? 'text/plain; charset=utf-8' : file.media_type)
      .header('content-disposition', `${image ? 'inline' : 'attachment'}; filename*=UTF-8''${encodeURIComponent(fileName(file.name))}`)
      .header('content-security-policy', "default-src 'none'; sandbox")
      .header('x-content-type-options', 'nosniff')
      .header('cache-control', 'private, max-age=3600')
      .send(bytes);
  });
  app.get('/admin/chat/files/:id/preview', { preHandler: [app.requireAdmin, enabled] }, async (req) => {
    return ok(await chat.workspace.preview(await chat.file(user(req), id(req))));
  });
  app.get('/admin/chat/files/:id/pages/:page', { preHandler: [app.requireAdmin, enabled] }, async (req, reply) => {
    const { page } = parse(z.object({ page: z.coerce.number().int().min(1).max(1000) }).passthrough(), req.params);
    const drawn = await chat.workspace.page(await chat.file(user(req), id(req)), page);
    if (!drawn) throw new NotFoundError('Page not found');
    return raw(reply).header('content-type', 'image/png').header('cache-control', 'private, max-age=3600').send(drawn.bytes);
  });
  app.get('/admin/chat/conversations/:id/files.zip', { preHandler: [app.requireAdmin, enabled] }, async (req, reply) => {
    const { message } = parse(z.object({ message: z.guid().optional() }).passthrough(), req.query);
    const files = await store.madeFiles(user(req), id(req), message?.toLowerCase());
    if (!files.length) throw new NotFoundError('No files');
    const bytes = zip(await Promise.all(newestByName(files).map(async (file) => ({ name: file.name, bytes: await chat.bytes.read(file.id) }))));
    return raw(reply).header('content-type', 'application/zip').header('content-disposition', 'attachment; filename="files.zip"').header('cache-control', 'no-store').send(bytes);
  });
  app.delete('/admin/chat/files/:id', { preHandler: [app.requireAdmin, enabled] }, async (req) => {
    await chat.bytes.remove(await store.dropUnsent(user(req), id(req)));
    return ok({ deleted: true });
  });

  const version = (req: FastifyRequest) => parse(z.object({ version: z.coerce.number().int().min(1).optional() }).passthrough(), req.query).version;
  app.get('/admin/chat/documents/:id', { preHandler: [app.requireAdmin, enabled] }, async (req) => ok(await chat.documents.get(user(req), id(req), version(req))));
  app.put('/admin/chat/documents/:id', { preHandler: [app.requireAdmin, enabled] }, async (req) => {
    const { base_version, ...change } = parse(documentSchema, req.body);
    await chat.documents.change(user(req), id(req), base_version, 'user', { ...change, trusted: true });
    return ok(await chat.documents.get(user(req), id(req)));
  });
  app.post('/admin/chat/documents/:id/handover', { preHandler: [app.requireAdmin, enabled] }, async (req) => ok(await chat.handOver(user(req), id(req), parse(handoverSchema, req.body))));
  app.get('/admin/chat/agents', { preHandler: [app.requireAdmin, enabled] }, async (req) => ok(await chat.takers(user(req))));
  app.post('/admin/chat/documents/:id/project', { preHandler: [app.requireAdmin, enabled] }, async (req) => ok(await chat.keep(user(req), id(req), parse(keepSchema, req.body))));
  app.get('/admin/chat/documents/:id/view', { preHandler: [app.requireAdmin, enabled] }, async (req, reply) => {
    // Only as the frame of the console, which keeps it from navigating elsewhere (`frame-src`).
    if ((req.headers['sec-fetch-dest'] ?? 'iframe') !== 'iframe') throw new NotFoundError('Document not found');
    const { html, policy } = await chat.documents.view(user(req), id(req), version(req));
    return raw(reply)
      .header('content-type', 'text/html; charset=utf-8')
      .header('content-security-policy', policy)
      // The policy has no word for WebRTC, `preconnect` and name lookups. Which browser obeys these two: docs/chat.md, "Documents".
      .header('connection-allowlist', '()')
      .header('x-dns-prefetch-control', 'off')
      .header('referrer-policy', 'no-referrer')
      .header('x-content-type-options', 'nosniff')
      .header('cache-control', 'private, no-store')
      .send(html);
  });
  app.get('/admin/chat/documents/:id/download', { preHandler: [app.requireAdmin, enabled] }, async (req, reply) => {
    const { format } = parse(z.object({ format: z.enum(['source', 'docx', 'pdf']).default('source') }).passthrough(), req.query);
    const { name, bytes, type } = await chat.documents.download(user(req), id(req), version(req), format);
    return raw(reply)
      .header('content-type', type)
      .header('content-disposition', `attachment; filename*=UTF-8''${encodeURIComponent(name)}`)
      .header('content-security-policy', "default-src 'none'; sandbox")
      .header('x-content-type-options', 'nosniff')
      .send(bytes);
  });

  app.get('/admin/chat/memories', { preHandler: [app.requireAdmin, enabled] }, async (req) => ok({ memories: await store.memories(user(req)) }));
  app.post('/admin/chat/memories', { preHandler: [app.requireAdmin, enabled] }, async (req) => {
    await store.remember(user(req), [parse(memorySchema, req.body).text], 'user');
    return ok({ memories: await store.memories(user(req)) });
  });
  app.patch('/admin/chat/memories/:id', { preHandler: [app.requireAdmin, enabled] }, async (req) => {
    await store.rewriteMemory(user(req), id(req), parse(memorySchema, req.body).text);
    return ok({ memories: await store.memories(user(req)) });
  });
  app.delete('/admin/chat/memories/:id', { preHandler: [app.requireAdmin, enabled] }, async (req) => {
    await store.forget(user(req), id(req));
    return ok({ memories: await store.memories(user(req)) });
  });
  app.get('/admin/chat/recaps', { preHandler: [app.requireAdmin, enabled] }, async (req) =>
    ok(await store.listRecaps(user(req), parse(z.object({ cursor: z.coerce.number().int().min(0).default(0) }).passthrough(), req.query).cursor)));
  app.delete('/admin/chat/recaps/:id', { preHandler: [app.requireAdmin, enabled] }, async (req) => {
    await store.dropRecap(user(req), id(req));
    return ok({ deleted: true });
  });
  app.get('/admin/chat/settings', { preHandler: [app.requireAdmin, enabled] }, async (req) => ok(await store.settings(user(req))));
  app.put('/admin/chat/settings', { preHandler: [app.requireAdmin, enabled] }, async (req) => {
    const settings = parse(settingsSchema, req.body);
    // An app from before this switch sends the record without it and must not turn it back on.
    if ((req.body as { recaps_enabled?: unknown }).recaps_enabled === undefined) settings.recaps_enabled = (await store.settings(user(req))).recaps_enabled;
    if (settings.selection) settings.selection = await chat.engines.resolve(settings.selection);
    await store.saveSettings(user(req), settings);
    return ok(settings);
  });

  // The short address; the page checks the login itself.
  app.get('/chat', async (_req, reply) => reply.redirect('/admin/chat', 302));
  app.get('/chat/:id', async (req, reply) => reply.redirect(`/admin/chat/${id(req)}`, 302));

  // The tools of a running answer. Not a console route: the token of that answer is the only way in.
  app.post('/internal/chat/mcp', async (req, reply) => {
    const session = chat.tools.session(/^Bearer (\S+)$/.exec(req.headers.authorization ?? '')?.[1] ?? '');
    if (!session) throw new UnauthorizedError('Unknown chat token');
    const answer = await answerMcp(chat.tools, session, req.body);
    // Bare JSON-RPC: an MCP client drops a message that carries the envelope's fields.
    return answer === null ? raw(reply).code(202).send() : raw(reply).header('content-type', 'application/json').send(answer);
  });

  // The provider of an answer that the API credit pays (credit.ts). The CLI's body passes unread.
  await app.register(async (app) => {
    installRawBodyPassthrough(app);
    const run = createGatewayLifecycle(app);
    const forward = async (req: FastifyRequest, reply: FastifyReply) => {
      await run(reply, (signal) => chat.credit.forward(req, reply, signal));
      return reply;
    };
    app.post('/internal/chat/provider/anthropic/v1/messages', forward);
    app.post('/internal/chat/provider/anthropic/v1/messages/count_tokens', forward);
  });
}
