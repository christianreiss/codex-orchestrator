import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { CHAT_LIMITS, decodeAttachmentChunk } from '../../../src/services/agent-chat/contracts.js';
import { ChatAttachments } from '../../../src/services/agent-chat/attachments.js';
import { memoryOwner } from '../../helpers/memory-owner.js';
import { testKeyring } from '../../helpers/test-keyring.js';

const at = '2026-07-28T00:00:00Z';
const agentSession = (id: string) => ({
  id, hostId: 1, engine: 'codex', username: 'root', cwd: '/repo', invocationKind: 'interactive', status: 'idle',
  relayEnabled: 0, bindingGeneration: 1, hostAuthFingerprint: 'a'.repeat(64), bridgeTokenHash: 'b'.repeat(64),
  bridgeExpiresAt: '2099-01-01T00:00:00Z', startedAt: at, heartbeatAt: at, endedAt: null, createdAt: at, updatedAt: at,
});

describe('attachment chunk decoding', () => {
  it('accepts and reassembles a 9,586,521-byte binary file in uploader-sized chunks', () => {
    const source = Buffer.alloc(9_586_521);
    for (let i = 0; i < source.length; i++) source[i] = i % 251;
    const decoded: Buffer[] = [];
    for (let offset = 0; offset < source.length; offset += CHAT_LIMITS.max_chunk_bytes) {
      const chunk = source.subarray(offset, offset + CHAT_LIMITS.max_chunk_bytes);
      decoded.push(decodeAttachmentChunk(chunk.toString('base64')));
    }
    expect(Buffer.concat(decoded).equals(source)).toBe(true);
  });

  it.each(['Zg==', 'Zm8=', 'Zm9v', '/+7d'])('accepts valid padding and binary data: %s', (encoded) => {
    expect(decodeAttachmentChunk(encoded)).toEqual(Buffer.from(encoded, 'base64'));
  });

  it.each(['', 'Zg', 'Zg=', 'Z===', '====', '=AAA', 'AA=A', 'AAAA=', 'AA==AAAA', 'AA-_', 'AA==\n', 'AA =='])('rejects malformed or empty input: %j', (encoded) => {
    expect(() => decodeAttachmentChunk(encoded)).toThrow(/Invalid/);
  });

  it('rejects a decoded chunk beyond the advertised limit', () => {
    const encoded = Buffer.alloc(CHAT_LIMITS.max_chunk_bytes + 1).toString('base64');
    expect(() => decodeAttachmentChunk(encoded)).toThrow('Invalid upload chunk size');
  });

  it('writes all uploader-sized chunks and accepts exact retries without duplicating bytes', async () => {
    const root = await mkdtemp(join(tmpdir(), 'attachment-chunks-'));
    const session = randomUUID(), id = randomUUID(), owner = `agent:${session}`, size = 9_586_521;
    const memory = memoryOwner({ agentSessions: [agentSession(session)] });
    const files = new ChatAttachments(memory.db, testKeyring(), root);
    const stored = () => memory.state.snapshot().table('agentChatAttachments').get(id);
    const source = Buffer.alloc(size, 0xa5);
    try {
      await files.create(session, owner, { id, name: 'synthetic.zip', mime_type: 'application/zip', size_bytes: size });
      for (let offset = 0; offset < source.length; offset += CHAT_LIMITS.max_chunk_bytes) {
        const encoded = source.subarray(offset, offset + CHAT_LIMITS.max_chunk_bytes).toString('base64');
        await files.put(session, owner, id, offset, encoded);
        await files.put(session, owner, id, offset, encoded);
      }
      expect(stored()).toMatchObject({ uploadedBytes: size, status: 'uploading' });
      expect((await readFile(files.path(id))).equals(source)).toBe(true);
      await expect(files.put(session, owner, id, 0, Buffer.from('wrong').toString('base64')))
        .rejects.toThrow('Upload retry bytes differ');
    } finally {
      memory.close();
      await rm(root, { recursive: true, force: true });
    }
  });
});
