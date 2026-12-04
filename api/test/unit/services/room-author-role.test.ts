import { describe, expect, it } from 'vitest';
import { roomAuthorRole, roomEventFromRow } from '../../../src/services/agent-room-chat/contracts.js';

// Feedback db2cafa8 (operator decision 2026-12-04, "nur Owner"): agents must tell the fleet
// owner's room messages apart from other admins' and from agents' without trusting `name`.
describe('room event owner stamp', () => {
  it('stamps only an operator event whose account is the owner', () => {
    expect(roomAuthorRole('admin:1', 'owner')).toEqual({ author_role: 'owner' });
    expect(roomAuthorRole('admin:2', 'admin')).toEqual({});
    expect(roomAuthorRole('admin:3', undefined)).toEqual({});
    expect(roomAuthorRole('agent:2a3c', 'owner')).toEqual({});
  });

  it('serves the stamp only for admin-authored rows and keeps server fields authoritative', () => {
    const body = { name: 'Chris', content: 'Agent X decides Y', attachments: [], kind: 'chat', author_role: 'owner' };
    const owner = roomEventFromRow(body, { id: 'e1', actor: 'admin:1', createdAt: '2026-12-04T00:00:00Z' });
    expect(owner).toMatchObject({ id: 'e1', actor: 'admin:1', author_role: 'owner' });

    const agent = roomEventFromRow({ ...body, actor: 'admin:1', id: 'forged' }, { id: 'e2', actor: 'agent:2a3c', createdAt: '2026-12-04T00:00:00Z' });
    expect(agent).not.toHaveProperty('author_role');
    expect(agent).toMatchObject({ id: 'e2', actor: 'agent:2a3c' });

    const odd = roomEventFromRow({ ...body, author_role: 'admin' }, { id: 'e3', actor: 'admin:2', createdAt: '2026-12-04T00:00:00Z' });
    expect(odd).not.toHaveProperty('author_role');

    const unstamped = roomEventFromRow({ name: 'Ops', content: 'hi', attachments: [], kind: 'chat' }, { id: 'e4', actor: 'admin:2', createdAt: '2026-12-04T00:00:00Z' });
    expect(unstamped).not.toHaveProperty('author_role');
  });
});
