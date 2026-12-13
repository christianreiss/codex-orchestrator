import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AgentMessagingService } from '../../src/services/agent-messaging.js';
import { createWorkflowCollaboration } from '../../src/services/agent-messaging/workflows.js';
import { WORKFLOWS_MIN_CXX_VERSION } from '../../src/services/managed-workflows-skill.js';
import { workflowTransaction } from '../../src/services/workflows/owner.js';
import { memoryOwner } from '../helpers/memory-owner.js';
import { bridgeSession, busAddress, changeRow } from '../helpers/owner-rows.js';

const open: Array<() => void> = [];
afterEach(() => open.splice(0).forEach((close) => close()));

for (const engine of ['codex', 'claude', 'grok', 'kimi']) describe(`${engine} workflow start message`, () => {
  function fixture() {
    const host = { id: 1, apiKey: 'fixture-host' };
    const addressId: string = randomUUID(), sessionId: string = randomUUID();
    const { db, close } = memoryOwner({
      hosts: [{ ...host, fqdn: 'worker.example', status: 'active', secure: 1, engines: engine, wrapperVersion: WORKFLOWS_MIN_CXX_VERSION }],
      agentSessions: [{ ...bridgeSession(sessionId, 'bridge', host, {
        engine, agentBusAddressId: addressId, bindingGeneration: 3, adapterCapabilities: { workflow_protocol_version: 2 },
      }) }],
      agentBusAddresses: [{ ...busAddress(addressId, 1, { engine, currentSessionId: sessionId, bindingGeneration: 3 }) }],
    });
    open.push(close);
    const notice = vi.fn<AgentMessagingService['coordinationNoticeOwned']>().mockReturnValue('message');
    const adapter = createWorkflowCollaboration({ coordinationNoticeOwned: notice } as unknown as AgentMessagingService, 'https://fleet.example');
    const target = { kind: 'agent' as const, id: addressId, address_id: addressId, session_id: sessionId, binding_generation: 3 };
    const input = { actor: { kind: 'admin' as const, id: 'operator' }, target, run_id: 'run', summary_revision: 7, coordinator_generation: 2 };
    // Confirming a summary notifies the coordinator inside the command that stores the confirmation.
    const notify = (changes: Partial<typeof input> = {}) =>
      workflowTransaction(db, 'run_control', {}, (tx) => adapter.notifyStart!(tx, { ...input, ...changes }));
    return { db, notice, notify, target, sessionId };
  }
  it('addresses the exact binding with a stable receipt and current-state verification instructions', async () => {
    const { notice, notify, sessionId } = fixture();
    await expect(notify()).resolves.toEqual({ message_id: 'message' });
    await notify();
    const [, session, content, question, receipt] = notice.mock.calls[0]!;
    expect(session.id).toBe(sessionId);
    expect(content).toContain('WORKFLOW-START/1 run_id=run summary_revision=7 coordinator_generation=2');
    expect(content).toContain('verify that this summary revision is still confirmed');
    expect(question).toBe(true);
    expect(receipt).toMatch(/^[0-9a-f-]{36}$/);
    expect(notice.mock.calls[1]![4]).toBe(receipt);
    await notify({ summary_revision: 8 });
    expect(notice.mock.calls[2]![4]).not.toBe(receipt);
  });
  it('rejects stale bindings, unavailable receivers and old workflow protocols', async () => {
    const { db, notice, notify, target, sessionId } = fixture();
    await expect(notify({ target: { ...target, session_id: 'old' } })).rejects.toMatchObject({ code: 'workflow_binding_changed' });
    await expect(notify({ target: { ...target, binding_generation: 2 } })).rejects.toMatchObject({ code: 'workflow_binding_changed' });
    expect(notice).not.toHaveBeenCalled();
    notice.mockReturnValue(undefined);
    await expect(notify()).rejects.toMatchObject({ code: 'workflow_target_unavailable' });
    await changeRow(db, 'agentSessions', sessionId, { adapterCapabilities: { workflow_protocol_version: 1 } });
    await expect(notify()).rejects.toMatchObject({ code: 'workflow_wrapper_outdated' });
  });
});
