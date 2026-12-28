/** Iris Chat, docs/chat.md "Console API". Everything is scoped to the caller. */
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { RouteContext } from '../../index.js';
import { ApiError, NotFoundError, ServiceUnavailableError, UnauthorizedError, ValidationError } from '../../../http/errors.js';
import { ok, raw } from '../../../http/reply.js';
import { AdminEventsService } from '../../../services/admin-events.js';
import {
  branchSchema,
  CHAT_ENABLED_FLAG,
  createSchema,
  decisionSchema,
  documentSchema,
  FILE_BYTES,
  idSchema,
  listSchema,
  MAX_FILES,
  memorySchema,
  moduleSchema,
  patchSchema,
  retrySchema,
  sendSchema,
  settingsSchema,
  TEXT_CHARS,
} from '../../../services/chat/contracts.js';
import { IMAGE_TYPES, newestByName, PDF_TYPE, TEXT_TYPE } from '../../../services/chat/files.js';
import type { LiveEvent } from '../../../services/chat/live.js';
import { ChatService } from '../../../services/chat/service.js';
import { answerMcp } from '../../../services/chat/tools.js';
import { zip } from '../../../services/chat/zip.js';
import { SettingsService } from '../../../services/settings.js';

function parse<S extends z.ZodTypeAny>(schema: S, value: unknown): z.output<S> {
  const result = schema.safeParse(value);
  if (result.success) return result.data;
  const issue = result.error.issues[0];
  throw new ValidationError(issue?.message ?? 'Invalid input', { param: issue?.path.join('.') });
}
const user = (req: FastifyRequest) => req.admin!.user.id;
const id = (req: FastifyRequest) => parse(idSchema, req.params).id;
/** Open live answers of one user, over all tabs. */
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

  app.get('/admin/chat/status', { preHandler: app.requireAdmin }, async (req) => {
    const on = store.enabled();
    const engines = on ? await chat.engines.status() : [];
    const chosen = on ? await chat.engines.preferred(engines, (await store.settings(user(req))).selection) : null;
    const reason = !on ? 'disabled' : !engines.length ? 'no_engine' : chosen ? null : (engines[0]!.reason ?? 'no_engine');
    return ok({
      enabled: on, available: !reason, reason, engines, default: chosen,
      limits: { text_chars: TEXT_CHARS, files: MAX_FILES, file_bytes: FILE_BYTES, accept: (await chat.workspace.sandbox.available()) ? ['*/*'] : [...IMAGE_TYPES, PDF_TYPE, TEXT_TYPE] },
    });
  });
  app.get('/admin/chat/module', { preHandler: app.requireAdmin }, async () =>
    ok({ enabled: await new SettingsService(ctx.db).getFlag(CHAT_ENABLED_FLAG, true) }));
  app.put('/admin/chat/module', { preHandler: app.requireAdmin }, async (req) => {
    const { enabled } = parse(moduleSchema, req.body);
    await new SettingsService(ctx.db).set(CHAT_ENABLED_FLAG, enabled ? '1' : '0');
    await new AdminEventsService(ctx.db).record({ type: 'chat.module', payload: { user_id: user(req), enabled } });
    return ok({ enabled });
  });

  app.get('/admin/chat/conversations', { preHandler: [app.requireAdmin, enabled] }, async (req) => {
    const { archived, ...filter } = parse(listSchema, req.query);
    return ok(await store.list(user(req), { ...filter, archived: archived === '1' }));
  });
  app.post('/admin/chat/conversations', { preHandler: [app.requireAdmin, enabled] }, async (req) => {
    const input = parse(createSchema, req.body);
    return ok(await store.create(user(req), input.id, input.selection ? await chat.engines.resolve(input.selection) : null));
  });
  app.get('/admin/chat/conversations/:id', { preHandler: [app.requireAdmin, enabled] }, async (req) =>
    ok({ ...(await store.detail(user(req), id(req))), documents: await chat.documents.of({ userId: user(req), conversationId: id(req) }) }));
  app.patch('/admin/chat/conversations/:id', { preHandler: [app.requireAdmin, enabled] }, async (req) => {
    const change = parse(patchSchema, req.body);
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

  app.post('/admin/chat/conversations/:id/seen', { preHandler: [app.requireAdmin, enabled] }, async (req) => {
    await store.seen(user(req), id(req));
    return ok({ seen: true });
  });
  app.post('/admin/chat/actions/:id/decision', { preHandler: [app.requireAdmin, enabled] }, async (req) =>
    ok(await chat.decide(user(req), id(req), parse(decisionSchema, req.body).approve)));

  app.post('/admin/chat/runs/:id/stop', { preHandler: [app.requireAdmin, enabled] }, async (req) => {
    const run = store.ownRun(user(req), id(req));
    if (run) await chat.stop(run);
    return ok({ stopped: true });
  });
  const perUser = new Map<number, number>();
  app.get('/admin/chat/runs/:id/events', { preHandler: [app.requireAdmin, enabled] }, async (req, reply) => {
    const userId = user(req), runId = id(req), sessionId = req.admin!.session.id;
    const open = perUser.get(userId) ?? 0;
    if (open >= MAX_STREAMS) throw new ApiError('Too many open chat tabs', { status: 429 });
    const run = store.ownRun(userId, runId);
    // An answer that ended before this process started, or a minute ago, is its stored message.
    const stored = run ? null : await store.message(userId, runId);
    const live = chat.live.get(runId) ?? (run ? chat.live.open(runId) : undefined);
    if (!live && !stored) throw new NotFoundError('Answer not found');
    const after = Number(req.headers['last-event-id'] ?? 0) || 0;
    perUser.set(userId, open + 1);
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
      perUser.set(userId, Math.max(0, (perUser.get(userId) ?? 1) - 1));
      reply.raw.end();
    };
    const write = (text: string) => {
      if (closed) return;
      // The answer outlives the login that asked for it; reading it does not.
      const session = store.owner.state.snapshot().table('adminSessions').get(sessionId);
      if (!session || Date.parse(session.expiresAt) <= Date.now() || !store.allowed(userId)) return close();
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
    reply.raw.once('close', close);
    if (live) {
      unfollow = live.follow(after, send);
      if (closed) unfollow();
    } else send({ id: after + 1, event: 'done', data: { message: stored } });
  });

  // The file is the body itself, whatever its type; `sniff` decides what it is.
  await app.register(async (app) => {
    app.removeAllContentTypeParsers();
    app.addContentTypeParser('*', { parseAs: 'buffer', bodyLimit: FILE_BYTES }, (_req, body, done) => done(null, body));
    app.post('/admin/chat/files', { preHandler: [app.requireAdmin, enabled], bodyLimit: FILE_BYTES }, async (req) => {
      const { name } = parse(z.object({ name: z.string().max(500).optional() }), req.query);
      if (!Buffer.isBuffer(req.body)) throw new ValidationError('Send the file as the request body');
      return ok(await chat.workspace.add(user(req), null, name ?? '', req.body));
    });
  });
  app.get('/admin/chat/files/:id', { preHandler: [app.requireAdmin, enabled] }, async (req, reply) => {
    const [file] = await store.files(user(req), [id(req)]);
    const bytes = await chat.bytes.read(file!.id).catch(() => {
      throw new NotFoundError('File not found');
    });
    const image = (IMAGE_TYPES as readonly string[]).includes(file!.media_type);
    return raw(reply)
      .header('content-type', file!.media_type === TEXT_TYPE ? 'text/plain; charset=utf-8' : file!.media_type)
      .header('content-disposition', `${image ? 'inline' : 'attachment'}; filename*=UTF-8''${encodeURIComponent(file!.name)}`)
      .header('content-security-policy', "default-src 'none'; sandbox")
      .header('x-content-type-options', 'nosniff')
      .header('cache-control', 'private, max-age=3600')
      .send(bytes);
  });
  app.get('/admin/chat/files/:id/preview', { preHandler: [app.requireAdmin, enabled] }, async (req) => {
    const [file] = await store.files(user(req), [id(req)]);
    return ok(await chat.workspace.preview(file!));
  });
  app.get('/admin/chat/files/:id/pages/:page', { preHandler: [app.requireAdmin, enabled] }, async (req, reply) => {
    const { page } = parse(z.object({ page: z.coerce.number().int().min(1).max(1000) }).passthrough(), req.params);
    const [file] = await store.files(user(req), [id(req)]);
    const drawn = await chat.workspace.page(file!, page);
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
  app.get('/admin/chat/documents/:id/view', { preHandler: [app.requireAdmin, enabled] }, async (req, reply) => {
    // Only as the frame of the console, which keeps it from navigating elsewhere (`frame-src`).
    if ((req.headers['sec-fetch-dest'] ?? 'iframe') !== 'iframe') throw new NotFoundError('Document not found');
    const { html, policy } = await chat.documents.view(user(req), id(req), version(req));
    return raw(reply)
      .header('content-type', 'text/html; charset=utf-8')
      .header('content-security-policy', policy)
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
  app.get('/admin/chat/settings', { preHandler: [app.requireAdmin, enabled] }, async (req) => ok(await store.settings(user(req))));
  app.put('/admin/chat/settings', { preHandler: [app.requireAdmin, enabled] }, async (req) => {
    const settings = parse(settingsSchema, req.body);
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
}
