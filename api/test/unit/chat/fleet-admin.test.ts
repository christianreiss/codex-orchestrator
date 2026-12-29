import { describe, expect, it, vi } from 'vitest';
import type { OwnerStateSnapshot } from '../../../src/control-plane/state/store.js';
import { buttonTools, ChatFleetAdmin } from '../../../src/services/chat/fleet-admin.js';
import type { StoredAction } from '../../../src/services/chat/actions.js';
import { ownerToolProjection } from '../../../src/services/chatty/owner-actions.js';
import { administrationTools, type ChattyTool } from '../../../src/services/chatty/tools.js';

const users = new Map([[1, { active: 1, accessLevel: 'owner' }], [2, { active: 1, accessLevel: 'viewer' }], [3, { active: 0, accessLevel: 'owner' }]]);
const snapshot = { table: (name: string) => ({ get: (id: number) => (name === 'adminUsers' ? users.get(id) : undefined), all: () => [], by: () => [] }) } as unknown as OwnerStateSnapshot;
let on = true;
const store = { owner: { state: { snapshot: () => snapshot } }, fleetAdmin: () => on, allowed: () => true };
const make = (tools?: ChattyTool[]) => new ChatFleetAdmin({} as never, store as never, tools);

describe('Fleet admin in the chat', () => {
  const admin = make();
  it('has every tool of Chatty but its links and buttons, and what those buttons do', () => {
    const chatty = administrationTools().map((tool) => tool.name).filter((name) => !['ui_links_check', 'ui_actions_check'].includes(name));
    expect([...admin.tools.keys()]).toEqual([...chatty, 'host_auto_update', 'host_insecure_close', 'account_verify', 'versions_check']);
  });
  it('can prove the target of every change', () => {
    for (const tool of [...administrationTools(), ...buttonTools()].filter((entry) => entry.write && !['versions_check'].includes(entry.name)))
      expect(() => ownerToolProjection(tool.name, { id: 1, slug: 'x', engine: 'claude', kind: 'agent', surface: 'codex' }, snapshot), tool.name).not.toThrow('explicit owner command');
  });
  it('is for owner and admin, and finds tools by words', () => {
    expect([1, 2, 3].map((id) => admin.offered(id))).toEqual([true, false, false]);
    expect(admin.find(2, '')).toEqual({ tools: [], others: [] });
    const found = admin.find(1, 'host engines') as { tools: Array<{ name: string; use: string; arguments: object }> };
    expect(found.tools[0]).toMatchObject({ name: 'host_engines', use: 'admin_change', arguments: { type: 'object' } });
    expect((admin.find(1, '') as { others: string[] }).others).toContain('hosts_search (admin_read)');
  });
  it('reads without secrets, never changes by reading and explains wrong arguments', async () => {
    const tool = (name: string, write: boolean, run = vi.fn()): ChattyTool => ({ name, description: name, capability: 'hosts.read', write, confirm: false, parameters: { type: 'object' }, parse: (args) => args as Record<string, unknown>, run, ...(write ? { snapshot: async () => null } : {}) });
    const change = vi.fn(), own = make([tool('host_read', false, vi.fn(async () => ({ fqdn: 'web01', apiKeyHash: 'x', password: 'y' }))), tool('host_vip', true, change)]);
    expect(await own.read(1, {}, 'host_read', {})).toEqual({ fqdn: 'web01' });
    await expect(own.read(1, {}, 'host_vip', {})).rejects.toThrow('admin_change');
    await expect(own.read(2, {}, 'host_read', {})).rejects.toThrow('no such tool');
    expect(change).not.toHaveBeenCalled();
    await expect(admin.read(1, {}, 'host_read', { id: 'web01' })).rejects.toThrow(/Invalid arguments: id/);
    await expect(admin.prepare(1, {}, 'skill_store', { slug: 'x', manifest: 'y', content: 'y', display_name: 'x', description: 'x' })).rejects.toThrow();
  });
  it('counts a click only with the switch on, the right and the typed name', () => {
    const card = { userId: 1, conversationId: 'c', args: { tool: 'host_delete' }, action: { state: 'pending', change: { risk: 'danger', confirm_text: 'web01' } } } as unknown as StoredAction;
    expect(() => admin.assertDecidable(card, 'web02')).toThrow('Type web01');
    expect(() => admin.assertDecidable(card, 'web01')).not.toThrow();
    expect(() => admin.assertDecidable({ ...card, userId: 2 }, 'web01')).toThrow('may not');
    on = false;
    expect(() => admin.assertDecidable(card, 'web01')).toThrow('Fleet admin is off');
    on = true;
  });
});
