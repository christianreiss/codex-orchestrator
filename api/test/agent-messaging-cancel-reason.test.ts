import { randomUUID } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { AgentMessagingAdmin, type AdminCore } from '../src/services/agent-messaging/admin.js';
import { normalizeCancelReason } from '../src/services/agent-messaging/owned-cancel.js';

// Feedback 4863abe3: agent_bus_conversations.cancel_reason is VARCHAR(255), but the
// participant path allowed 1000 bytes and the admin path any length, so a long reason
// failed at the owner commit as a generic server error.
describe('cancel reason fits the conversation column', () => {
  it('keeps a reason of up to 255 characters, multi-byte ones included', () => {
    expect(normalizeCancelReason(`  ${'ü'.repeat(255)}  `, 'Canceled')).toBe('ü'.repeat(255));
    expect(normalizeCancelReason('  ', 'Canceled')).toBe('Canceled');
    expect(normalizeCancelReason(null, 'Canceled')).toBe('Canceled');
  });
  it('refuses a longer reason by name', () => {
    expect(() => normalizeCancelReason('x'.repeat(256), 'Canceled')).toThrow(
      expect.objectContaining({ status: 422, code: 'validation_failed', param: 'reason' }),
    );
  });
  it('refuses an over-long operator reason before anything is canceled', async () => {
    const cancel = vi.fn(),
      admin = new AgentMessagingAdmin({ cancelConversationInternal: cancel } as unknown as AdminCore);
    await expect(admin.adminCancelConversation(randomUUID(), 'x'.repeat(300))).rejects.toMatchObject({
      status: 422,
      param: 'reason',
    });
    expect(cancel).not.toHaveBeenCalled();
  });
});
