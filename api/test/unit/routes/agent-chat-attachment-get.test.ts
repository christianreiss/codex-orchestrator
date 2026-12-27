import { randomBytes } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Fastify from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { envelopePlugin } from '../../../src/http/plugins/envelope.js';
import { registerAgentChatRoutes } from '../../../src/routes/agent-chat.js';
import type { RouteContext } from '../../../src/routes/index.js';
import { ChatAttachments } from '../../../src/services/agent-chat/attachments.js';
import { AgentPortalService } from '../../../src/services/agent-portal.js';
import { AgentRoomChat } from '../../../src/services/agent-room-chat/index.js';
import { registerCapabilityStack } from '../../helpers/capability-stack.js';
import { loadTestEnv, testKeyring } from '../../helpers/test-keyring.js';

const SESSION = '11111111-1111-4111-8111-111111111111';
const ROOM = '22222222-2222-4222-8222-222222222222';
const ATTACHMENT = '33333333-3333-4333-8333-333333333333';
/** What a wrapper reads of one answer: `6 << 20` in agentportal/client.go and agentbus/client.go. */
const WRAPPER_LIMIT = 6 * 1024 * 1024;

const cleanup: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(cleanup.splice(0).map((run) => run()));
});

async function appWith(source: Buffer) {
  const root = await mkdtemp(join(tmpdir(), 'attachment-get-'));
  cleanup.push(() => rm(root, { recursive: true, force: true }));
  const path = join(root, 'original');
  await writeFile(path, source);
  vi.spyOn(AgentPortalService.prototype, 'isEnabled').mockResolvedValue(true);
  vi.spyOn(AgentPortalService.prototype, 'authenticateBridge').mockResolvedValue({} as never);
  vi.spyOn(AgentRoomChat.prototype, 'access').mockResolvedValue({ owner: `agent:${SESSION}` } as never);
  vi.spyOn(ChatAttachments.prototype, 'assertReadableDraft').mockResolvedValue(undefined);
  vi.spyOn(ChatAttachments.prototype, 'download').mockResolvedValue({
    id: ATTACHMENT, name: 'photo.jpg', mime_type: 'image/jpeg', status: 'linked', path,
  } as never);
  const app = Fastify();
  cleanup.push(() => app.close());
  await app.register(envelopePlugin);
  await registerCapabilityStack(app, { role: null, userId: 7, mode: 'strict' });
  await registerAgentChatRoutes(app, { db: {}, env: loadTestEnv(), keyring: testKeyring() } as unknown as RouteContext);
  return app;
}

describe('attachments/get for a wrapper', () => {
  it.each([
    ['an agent chat', `/host/agent-sessions/${SESSION}/attachments/get`],
    ['a room', `/host/agent-sessions/${SESSION}/agent-messaging/chats/${ROOM}/attachments/get`],
  ])('delivers a 9.6 MB file from %s in answers the wrapper accepts', async (_name, url) => {
    const source = randomBytes(9_586_521);
    const app = await appWith(source);
    const parts: Buffer[] = [];
    for (let offset = 0, done = false; !done; ) {
      const res = await app.inject({
        method: 'POST', url, headers: { 'x-agent-bridge-token': 'token' },
        payload: { attachment_id: ATTACHMENT, offset },
      });
      expect(res.statusCode).toBe(200);
      expect(res.rawPayload.length).toBeLessThanOrEqual(WRAPPER_LIMIT);
      const { data } = res.json();
      expect(data).toMatchObject({ id: ATTACHMENT, name: 'photo.jpg', size_bytes: source.length, offset });
      expect(data).not.toHaveProperty('path');
      expect(data.next_offset).toBeGreaterThan(offset);
      parts.push(Buffer.from(data.content_b64, 'base64'));
      ({ next_offset: offset, done } = data);
    }
    expect(Buffer.concat(parts).equals(source)).toBe(true);
  });
});
