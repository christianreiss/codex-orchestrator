import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WebSocket, WebSocketServer } from 'ws';
import type { ChatService } from '../../../src/services/chat/service.js';
import { startSchema, Talk } from '../../../src/services/chat/talk.js';

const id = '3f0c2b1e-8d5a-4c6f-9b7e-1a2b3c4d5e6f';

describe('how long the voice service waits for the next word', () => {
  let voice: WebSocketServer;
  /** The patience in force for each piece of sound, like `Ear` in chat-voice: 0 until an order says otherwise. */
  const heardWith: number[] = [];

  beforeEach(async () => {
    heardWith.length = 0;
    voice = new WebSocketServer({ port: 0, host: '127.0.0.1' });
    voice.on('connection', (socket) => {
      let patience = 0;
      socket.on('message', (data: Buffer, binary) => {
        if (binary) return void heardWith.push(patience);
        const order = JSON.parse(data.toString()) as { type: string; patience: number };
        if (order.type === 'listen') ({ patience } = order);
      });
    });
    await new Promise((resolve) => voice.once('listening', resolve));
  });
  afterEach(async () => {
    for (const client of voice.clients) client.terminate();
    await new Promise((resolve) => voice.close(resolve));
  });

  it.each([
    [{ mode: 'dictate' }, 0.9],
    [{ mode: 'talk', conversation_id: id, selection: { engine: 'claude', model: 'claude-opus-5', effort: null } }, 0],
  ])('%o: %d s, from the first sound to the last', async (start, patience) => {
    const service = new WebSocket(`ws://127.0.0.1:${(voice.address() as AddressInfo).port}`);
    const chat = {
      voice: { open: async () => service },
      engines: { resolve: async (selection: unknown) => selection },
      store: { head: async () => null, runs: () => [], owner: { state: { subscribe: () => () => {} } } },
    } as unknown as ChatService;
    const talk = new Talk(chat, 1, startSchema.parse({ type: 'start', ...start }), { json: () => {}, sound: () => {}, close: () => {} }, (error) => { throw error; });
    // Said while the models were still loading.
    talk.microphone(Buffer.alloc(1024));
    await talk.open();
    await vi.waitFor(() => expect(heardWith).toHaveLength(1));
    talk.microphone(Buffer.alloc(1024));
    talk.order({ type: 'hush' });
    talk.microphone(Buffer.alloc(1024));
    await vi.waitFor(() => expect(heardWith).toHaveLength(3));
    expect(heardWith).toEqual([patience, patience, patience]);
    talk.end();
  });
});
