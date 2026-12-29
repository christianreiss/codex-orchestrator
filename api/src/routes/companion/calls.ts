/**
 * Calls of agents, for the app (docs/calls.md). The socket is the call: opening
 * it answers, and `{type:'hangup'}` ends it. It carries the microphone up and the
 * agent's voice down, in the messages of docs/chat.md, "Speaking".
 */
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { WebSocket } from 'ws';
import { z } from 'zod';
import { ApiError, ValidationError } from '../../http/errors.js';
import type { Capability } from '../../security/capabilities.js';
import type { CompanionDevices } from '../../services/companion/devices.js';
import type { Call } from '../../services/calls/call.js';
import type { Caller, CallService } from '../../services/calls/service.js';
import type { Browser } from '../../services/chat/line.js';

/** A phone sends its microphone all the time, muted or not. So much silence on the wire means that it is gone. */
const GONE_MS = 8000;

export function registerCompanionCalls(app: FastifyInstance, calls: CallService, auth: (req: FastifyRequest, capability: Capability) => ReturnType<CompanionDevices['authenticate']>): void {
  const caller = async (req: FastifyRequest): Promise<Caller> => {
    await auth(req, 'agent_portal.reveal_transcript');
    const { device, user } = await auth(req, 'agent_portal.manage');
    return { deviceId: device.id, user: { id: user.id, name: user.name } };
  };
  const id = (req: FastifyRequest) => z.object({ id: z.guid() }).parse(req.params).id;
  const callers = new WeakMap<object, Caller>();

  app.get('/companion/v1/calls/current', async (req) => ({ call: calls.ringing(await caller(req)) }));
  app.post('/companion/v1/calls/:id/decline', async (req) => {
    calls.decline(id(req), await caller(req));
    return { declined: true };
  });
  app.get('/companion/v1/calls/:id/audio', { websocket: true, preHandler: async (req) => void callers.set(req, await caller(req)) }, (socket: WebSocket, req: FastifyRequest) => {
    let call: Call | undefined, closed = false, seen = Date.now();
    const phone: Browser = {
      json: (event) => { if (!closed) socket.send(JSON.stringify(event)); },
      sound: (bytes) => { if (!closed) socket.send(bytes, { binary: true }); },
      close: (code, reason) => end(code, reason),
    };
    const end = (code = 1000, reason = '') => {
      if (closed) return;
      closed = true;
      clearInterval(watch);
      call?.lost(phone);
      try { socket.close(code, reason.slice(0, 120)); } catch { /* already gone */ }
    };
    const watch = setInterval(() => {
      if (Date.now() - seen <= GONE_MS) return;
      end(4008, 'silent');
      socket.terminate();
    }, 2000);
    watch.unref();
    socket.on('close', () => end());
    socket.on('error', () => end());
    socket.on('message', (data: Buffer, binary: boolean) => {
      seen = Date.now();
      try {
        if (binary) call?.microphone(data);
        else call?.order(JSON.parse(data.toString('utf8')));
      } catch (error) {
        if (!(error instanceof ApiError || error instanceof SyntaxError)) req.log.error({ err: error }, 'call message failed');
        end(4003, error instanceof ApiError ? error.code : 'bad_message');
      }
    });
    try {
      const { id: callId } = z.object({ id: z.guid() }).parse(req.params);
      call = calls.answer(callId, callers.get(req)!, phone);
    } catch (error) {
      if (!(error instanceof ApiError)) req.log.error({ err: error }, 'call could not be answered');
      end(4003, error instanceof ApiError ? error.code : new ValidationError('Unknown call').code);
    }
  });
}
