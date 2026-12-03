import { randomUUID } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { ConnectionPresence, bindOwnerPresence } from '../../../src/control-plane/presence.js';
import { AgentPortalService } from '../../../src/services/agent-portal.js';
import { encrypt } from '../../../src/security/secret-box.js';
import { memoryOwner } from '../../helpers/memory-owner.js';
import { loadTestEnv, testKeyring } from '../../helpers/test-keyring.js';

describe('owned portal cold reads', () => {
  it('coalesces reads, accepts unrelated commits and withholds private bodies on a restricted projection', async () => {
    const id = randomUUID(),
      prompt = randomUUID(),
      other = randomUUID(),
      notice = randomUUID(),
      now = new Date().toISOString();
    const keyring = testKeyring();
    const memory = memoryOwner({
      hosts: [{ id: 1, fqdn: 'portal.test', secure: 1, status: 'active' }],
      agentSessions: [
        { id, hostId: 1, engine: 'codex', status: 'active', bindingGeneration: 1, startedAt: now },
      ],
      agentPrompts: [
        {
          id: prompt,
          sessionId: id,
          status: 'open',
          version: 1,
          createdAt: now,
          questionEnc: encrypt('Page the operator?', keyring),
        },
        {
          id: other,
          sessionId: id,
          status: 'open',
          version: 1,
          createdAt: now,
          questionEnc: encrypt('Still open', keyring),
        },
      ],
      agentChatNotices: [
        {
          id: notice,
          sessionId: id,
          createdAt: now,
          severity: 'blocker',
          resolvedAt: null,
          payloadEnc: encrypt('{"summary":"Private summary"}', keyring),
        },
      ],
    });
    const presence = new ConnectionPresence((e) => {
      throw e;
    });
    bindOwnerPresence(memory.owner, presence);
    try {
      const portal = new AgentPortalService(memory.db, loadTestEnv(), keyring);
      const select = vi.spyOn(memory.db, 'select');
      const limited = await portal.listAgentsSnapshot(undefined, false);
      expect(select).not.toHaveBeenCalled();
      expect(limited.sessions[0]).toMatchObject({
        pending_prompt: { id: prompt, question: '' },
        needs_operator: { kind: 'question' },
      });
      const first = portal.listAgentsSnapshot();
      const second = portal.listAgentsSnapshot();
      const draft = memory.state.begin();
      draft.upsert('versions', { name: 'unrelated', version: '1', updatedAt: now });
      memory.state.publish(
        draft.seal({ ...memory.state.revision(), sequence: memory.state.revision().sequence + 1n }),
      );
      for (const result of await Promise.all([first, second])) {
        expect(result.sessions[0]).toMatchObject({
          pending_prompt: { question: 'Page the operator?' },
          notices: [{ summary: 'Private summary' }],
        });
      }
      expect(select).toHaveBeenCalledTimes(2);
      select.mockClear();
      expect((await portal.listAgentsSnapshot()).sessions[0]!.pending_prompt).toBeTruthy();
      expect(select).not.toHaveBeenCalled();
      const racing = portal.listAgentsSnapshot();
      const resolve = memory.state.begin();
      resolve.upsert('agentPrompts', {
        ...memory.state.snapshot().table('agentPrompts').get(prompt)!,
        status: 'answered',
        version: 2,
      });
      memory.state.publish(
        resolve.seal({ ...memory.state.revision(), sequence: memory.state.revision().sequence + 1n }),
      );
      expect((await racing).sessions[0]!.pending_prompt).toMatchObject({ question: 'Still open' });
      expect((await portal.listAgentsSnapshot()).sessions[0]!.pending_prompt).toMatchObject({
        question: 'Still open',
      });
      expect(select).not.toHaveBeenCalled();
    } finally {
      presence.close();
      memory.close();
    }
  });
});
