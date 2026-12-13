import { EventEmitter } from 'node:events';
import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FastifyRequest } from 'fastify';
import { attachHostDaemonSocket } from '../../../src/routes/host-daemon.js';
import { HostDaemonService } from '../../../src/services/host-daemon/service.js';
import { wsPublisher } from '../../../src/ws/publisher.js';
import { hostDaemonOperations, hosts } from '../../../src/db/schema.js';
import type { RouteContext } from '../../../src/routes/index.js';
import { createDbFake } from '../../helpers/db-fake.js';
import { addRow, changeRow, storedRow } from '../../helpers/owner-rows.js';
import { hashApiKey } from '../../../src/util/api-key-helpers.js';

const auth = vi.hoisted(() => vi.fn());
vi.mock('../../../src/services/host-auth.js', () => ({ createHostAuthService: () => ({ authenticate: auth }) }));

const KEY = 'sk-codex-daemon';
const host = storedRow(hosts, { id: 1, fqdn: 'daemon.example.com', apiKey: KEY, apiKeyHash: hashApiKey(KEY) });
const queued = (id = 'work') =>
  storedRow(hostDaemonOperations, { id, sessionId: randomUUID(), hostId: 1, clientKey: id, requestHash: 'a'.repeat(64), promptEnc: 'sealed', status: 'queued' });

function connect(operations: ReturnType<typeof queued>[] = []) {
  const db = createDbFake(new Map<unknown, Record<string, unknown>[]>([[hosts, [{ ...host }]], [hostDaemonOperations, operations]]));
  const socket = Object.assign(new EventEmitter(), { send: vi.fn(), close: vi.fn() });
  vi.spyOn(HostDaemonService.prototype, 'connect').mockResolvedValue({ generation: 'current' } as never);
  vi.spyOn(HostDaemonService.prototype, 'disconnect').mockResolvedValue(undefined as never);
  const settings = vi.spyOn(HostDaemonService.prototype, 'settings').mockResolvedValue({ settings: { enabled: true } } as never);
  const offer = vi.spyOn(HostDaemonService.prototype, 'offer').mockResolvedValue({ operation_id: 'work' } as never);
  const request = {} as FastifyRequest;
  auth.mockImplementation(async () => (request.authHost = { ...host }));
  const hello = async () => {
    attachHostDaemonSocket(socket, request, { db } as unknown as RouteContext);
    socket.emit('message', { toString: () => JSON.stringify({ id: randomUUID(), type: 'hello', payload: { instance_id: randomUUID(), username: 'root', version: 'test', engines: ['codex'] } }) });
    await vi.advanceTimersByTimeAsync(0);
  };
  return { db, socket, settings, offer, hello };
}

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); auth.mockReset(); });

describe('daemon idle transport', () => {
  it('reads no table and writes nothing while the queue is empty, then offers new work at once', async () => {
    const { db, socket, settings, offer, hello } = connect();
    const peek = vi.spyOn(HostDaemonService.prototype, 'hasPendingOffer');
    const select = vi.spyOn(db, 'select');
    await hello();
    expect(socket.send).toHaveBeenCalledTimes(1);
    const peeks = peek.mock.calls.length;
    await vi.advanceTimersByTimeAsync(180000);
    expect(peek).toHaveBeenCalledTimes(peeks);
    expect(select).not.toHaveBeenCalled();
    expect([...db.inserts, ...db.updates, ...db.deletes]).toEqual([]);
    expect(settings).not.toHaveBeenCalled();
    expect(offer).not.toHaveBeenCalled();

    // The state change itself wakes the connection; no event is needed.
    await addRow(db, 'hostDaemonOperations', queued());
    await vi.advanceTimersByTimeAsync(0);
    expect(offer).toHaveBeenCalledWith(1, 'current');
    expect(socket.send).toHaveBeenCalledWith(JSON.stringify({ type: 'operation', operation: { operation_id: 'work' } }));
    expect(auth).toHaveBeenCalledTimes(1);

    socket.emit('close');
    const offers = offer.mock.calls.length;
    await addRow(db, 'hostDaemonOperations', queued('later'));
    wsPublisher.publish('host.daemon.operation.queued', { host_id: 1 });
    await vi.advanceTimersByTimeAsync(120000);
    expect(offer).toHaveBeenCalledTimes(offers);
  });

  it('rechecks an event received while an empty peek is in flight', async () => {
    const { socket, offer, hello } = connect();
    const peek = vi.spyOn(HostDaemonService.prototype, 'hasPendingOffer').mockResolvedValue(false);
    await hello();
    peek.mockClear();
    let release!: (pending: boolean) => void;
    peek.mockImplementationOnce(() => new Promise<boolean>(resolve => { release = resolve; })).mockResolvedValue(true);
    wsPublisher.publish('host.daemon.operation.queued', { host_id: 1 });
    await vi.advanceTimersByTimeAsync(0);
    wsPublisher.publish('host.daemon.operation.queued', { host_id: 2 });
    wsPublisher.publish('host.daemon.operation.queued', { host_id: 1 });
    release(false);
    await vi.advanceTimersByTimeAsync(0);
    expect(peek).toHaveBeenCalledTimes(2);
    expect(offer).toHaveBeenCalledTimes(1);
    socket.emit('close');
  });

  it('closes the connection and never offers pending work after the host is disabled', async () => {
    const { db, socket, offer, hello } = connect();
    await hello();
    await changeRow(db, 'hosts', 1, { status: 'disabled' });
    expect(socket.close).toHaveBeenCalledWith(1008, 'Authorization changed');
    await addRow(db, 'hostDaemonOperations', queued());
    wsPublisher.publish('host.daemon.operation.queued', { host_id: 1 });
    await vi.advanceTimersByTimeAsync(2000);
    expect(offer).not.toHaveBeenCalled();
    socket.emit('close');
  });
});
