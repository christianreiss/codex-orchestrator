import { beforeEach, describe, expect, it } from 'vitest';
import { McpServer, type DispatchContext, type JsonRpcResponse } from '../../../src/services/mcp-server.js';
import { McpToolsRegistry } from '../../../src/services/mcp-tools.js';
import type { McpResourcesService } from '../../../src/services/mcp-resources.js';
import type { McpMemoriesService } from '../../../src/services/mcp-memories.js';
import type { HostProjectsService } from '../../../src/services/host-projects.js';
import type { HostSkillsService } from '../../../src/services/host-skills.js';
import type { SchedulesService } from '../../../src/services/schedules.js';
import type { Host } from '../../../src/db/schema.js';
import { withNativePrincipal } from '../../../src/control-plane/state/native-principal.js';
import { SkillReadGate, skillReadGate } from '../../../src/services/skill-read-gate.js';

describe('SkillReadGate (card #7, M6)', () => {
  it('refuses with a typed error naming the Skill until the session read it', () => {
    const gate = new SkillReadGate();
    gate.markSeen('s1');
    gate.markSeen('s2');
    let error: unknown;
    try { gate.assertRead('s1', 'reboot-safe', 'agent_reboot'); } catch (err) { error = err; }
    expect(error).toMatchObject({ status: 409, code: 'skill_read_required' });
    expect((error as { toJSON(): Record<string, unknown> }).toJSON()).toMatchObject({ skill: 'skill://reboot-safe', tool: 'agent_reboot' });
    expect((error as Error).message).toContain('skill://reboot-safe');

    gate.recordRead('s1', 'reboot-safe');
    expect(() => gate.assertRead('s1', 'reboot-safe', 'agent_reboot')).not.toThrow();
    // Per session and per Skill.
    expect(() => gate.assertRead('s2', 'reboot-safe', 'agent_reboot')).toThrow(/skill:\/\/reboot-safe/);
    expect(() => gate.assertRead('s1', 'conference', 'agent_conf_open')).toThrow(/skill:\/\/conference/);
  });

  it('does not gate a call without a session, nor a session never seen on /mcp', () => {
    const gate = new SkillReadGate();
    gate.recordRead(undefined, 'conference');
    expect(() => gate.assertRead(undefined, 'conference', 'agent_conf_open')).not.toThrow();
    // A session that reads Skills from disk and never used the fleet MCP could not satisfy the gate.
    expect(() => gate.assertRead('native-only', 'conference', 'agent_conf_open')).not.toThrow();
    gate.markSeen('native-only');
    expect(() => gate.assertRead('native-only', 'conference', 'agent_conf_open')).toThrow(/skill_retrieve/);
  });

  it('lets a receipt expire after seven days', () => {
    let now = 1_000_000;
    const gate = new SkillReadGate(() => now);
    gate.recordRead('s1', 'wake-cron');
    now += 7 * 24 * 3600 * 1000;
    expect(gate.hasRead('s1', 'wake-cron')).toBe(true);
    now += 1;
    expect(gate.hasRead('s1', 'wake-cron')).toBe(false);
  });
});

describe('Skill-read gate through the MCP dispatcher', () => {
  const host = { id: 1, fqdn: 'h.example', secretScope: null } as unknown as Host;
  const ctx: DispatchContext = { host, serverVersion: 'test', engine: 'claude' };
  const created: Record<string, unknown>[] = [];
  const schedules = {
    create: async (args: Record<string, unknown>) => { created.push(args); return { schedule: { id: 'sch1' } }; },
    targetsHost: () => true,
  } as unknown as SchedulesService;
  const readable = { read: async () => ({ contents: [] }) } as unknown as McpResourcesService;
  const skills = { listSkills: async () => ({ skills: [] }), retrieve: async () => ({ slug: 'wake-cron' }) } as unknown as HostSkillsService;
  const registry = new McpToolsRegistry({
    memories: {} as McpMemoriesService,
    projects: {} as HostProjectsService,
    skills,
    resources: readable,
    schedules,
  });
  const server = new McpServer(registry, readable);
  const call = (id: number, name: string, args: Record<string, unknown>) =>
    server.handlePayload({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } }, ctx) as Promise<JsonRpcResponse>;
  const asSession = <T>(sessionId: string, run: () => Promise<T>) => withNativePrincipal({ sessionId, bridgeToken: 't' }, run);
  const persistent = { name: 'n', target: 'agent:x', prompt: 'p', kind: 'cron', cron: '0 * * * *', persistent: true, progress_timeout_seconds: 600 };
  const result = (res: JsonRpcResponse) => res.result as { isError: boolean; structuredContent?: { error?: Record<string, unknown> } };

  beforeEach(() => { skillReadGate.reset(); created.length = 0; });

  it('refuses a persistent schedule_create until skill://wake-cron was read in the session, then creates it', async () => {
    const refused = result(await asSession('sess-a', () => call(1, 'schedule_create', persistent)));
    expect(refused.isError).toBe(true);
    expect(refused.structuredContent?.error).toMatchObject({ code: 'skill_read_required', skill: 'skill://wake-cron', tool: 'schedule_create' });
    expect(created).toHaveLength(0);

    // A support file is not the manifest; another session's read does not count.
    await asSession('sess-a', () => call(2, 'resource_read', { uri: 'skill://wake-cron/notes.md' }));
    await asSession('sess-b', () => call(3, 'resource_read', { uri: 'skill://wake-cron' }));
    expect(result(await asSession('sess-a', () => call(4, 'schedule_create', persistent))).isError).toBe(true);

    await asSession('sess-a', () => call(5, 'resource_read', { uri: 'skill://wake-cron' }));
    const ok = result(await asSession('sess-a', () => call(6, 'schedule_create', persistent)));
    expect(ok.isError).toBe(false);
    expect(created).toHaveLength(1);
  });

  it('counts skill_retrieve and resources/read as a read', async () => {
    await asSession('sess-c', () => call(1, 'skill_retrieve', { slug: 'wake-cron' }));
    expect(skillReadGate.hasRead('sess-c', 'wake-cron')).toBe(true);
    await asSession('sess-c', () => server.handlePayload({ jsonrpc: '2.0', id: 2, method: 'resources/read', params: { uri: 'skill://conference' } }, ctx));
    expect(skillReadGate.hasRead('sess-c', 'conference')).toBe(true);
  });

  it('does not gate a schedule that is not persistent, nor a caller without a native session', async () => {
    const { persistent: _p, progress_timeout_seconds: _t, ...plain } = persistent;
    expect(result(await asSession('sess-d', () => call(1, 'schedule_create', plain))).isError).toBe(false);
    expect(result(await call(2, 'schedule_create', persistent)).isError).toBe(false);
    expect(created).toHaveLength(2);
  });
});
