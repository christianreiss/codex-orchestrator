import { describe, expect, it } from 'vitest';
import { administrationTools, type ChattyTool } from '../../../src/services/chatty/tools.js';
import {
  discoveryActivity,
  display,
  errorActivity,
  humanError,
  humanizeToolName,
  present,
  readActivity,
  toolTitle,
} from '../../../src/services/chatty/presentation.js';
import { assertConfirmText, parksFor, sealedPreview } from '../../../src/services/chatty/decisions.js';
import { contextEvent } from '../../../src/services/chatty/coordinator.js';
import { z } from 'zod';

const tools = administrationTools();
const DISCOVERY = ['tool_search', 'tool_describe', 'knowledge_search', 'knowledge_read', 'history_search'];
const NAMES = [...tools.map((t) => t.name), ...DISCOVERY];
const tool = (name: string) => tools.find((t) => t.name === name)!;

/** Minimal arguments that satisfy a tool's JSON schema, so every tool can be presented. */
function sample(schema: Record<string, unknown>, key = ''): unknown {
  if (Array.isArray(schema.anyOf)) return sample((schema.anyOf as Record<string, unknown>[]).find((s) => s.type !== 'null')!, key);
  if (Array.isArray(schema.oneOf)) return sample((schema.oneOf as Record<string, unknown>[])[0]!, key);
  if ('const' in schema) return schema.const;
  if (Array.isArray(schema.enum)) return schema.enum[0];
  switch (schema.type) {
    case 'string':
      return key.endsWith('sha256') ? 'a'.repeat(64) : key === 'expected_revision' ? 'b'.repeat(64) : `sample-${key || 'value'}`;
    case 'integer':
      return 8;
    case 'number':
      return 1;
    case 'boolean':
      return true;
    case 'array':
      return [sample(schema.items as Record<string, unknown>, key)];
    case 'object': {
      const properties = (schema.properties ?? {}) as Record<string, Record<string, unknown>>;
      if (!Object.keys(properties).length) return { setting: 'value' };
      return Object.fromEntries(Object.entries(properties).map(([k, v]) => [k, sample(v, k)]));
    }
    default:
      return 'value';
  }
}
const argsFor = (t: ChattyTool) => sample(t.parameters) as Record<string, unknown>;
/** A plausible earlier snapshot: every argument key with a different value. */
const changedBefore = (args: Record<string, unknown>) =>
  Object.fromEntries(Object.entries(args).map(([k, v]) => [k, typeof v === 'boolean' ? !v : typeof v === 'number' ? v + 1 : `old-${k}`]));

function containsToolName(text: string) {
  return NAMES.find((name) => new RegExp(`\\b${name}\\b`).test(text));
}
function humanStrings(value: unknown): string[] {
  if (typeof value === 'string') return [value];
  if (Array.isArray(value)) return value.flatMap(humanStrings);
  if (value && typeof value === 'object') return Object.values(value).flatMap(humanStrings);
  return [];
}

describe('Chatty tool titles', () => {
  it('gives every tool a human title without underscores', () => {
    for (const t of tools) {
      const title = toolTitle(t);
      expect(title, t.name).not.toContain('_');
      expect(title, t.name).not.toBe(t.name);
      expect(title, t.name).toMatch(/^[A-Z]/);
    }
  });
  it('moves a trailing verb to the front of a fallback title', () => {
    expect(humanizeToolName('hosts_search')).toBe('Search hosts');
    expect(humanizeToolName('account_quota_policy_update')).toBe('Update account quota policy');
    expect(humanizeToolName('host_engines')).toBe('Set host engines');
  });
});

describe('Chatty activity lines', () => {
  it('names reads by title and entity, never by the tool name', () => {
    for (const t of tools.filter((t) => !t.write)) {
      const args = argsFor(t);
      for (const result of [null, { fqdn: 'web01.example.org', id: 8 }, [{ id: 1 }]]) {
        const activity = readActivity(t, args, result);
        expect(activity.label.length, t.name).toBeGreaterThan(3);
        expect(containsToolName(activity.label), `${t.name}: ${activity.label}`).toBeUndefined();
        expect(['read', 'check']).toContain(activity.kind);
      }
    }
    expect(readActivity(tool('host_read'), { id: 8 }, { id: 8, fqdn: 'web01.example.org' })).toEqual({
      kind: 'read',
      label: 'Read host web01.example.org',
      target: { kind: 'host', id: 8, name: 'web01.example.org' },
    });
    expect(readActivity(tool('hosts_search'), { query: 'web' }, []).label).toBe('Searched hosts for “web”');
    expect(readActivity(tool('hosts_search'), { engine: 'codex' }, { hosts: [] })).toEqual({
      kind: 'read',
      label: 'Searched hosts for Codex',
    });
    expect(readActivity(tool('host_read'), { id: 8 }, null).label).toBe('Read host 8');
  });
  it('uses fixed verbs for discovery', () => {
    expect(discoveryActivity('tool_search', { query: 'engines' }).label).toBe('Worked out how to do it');
    expect(discoveryActivity('tool_describe', { name: 'host_engines' }, { toolTitle: toolTitle(tool('host_engines')) }).label).toBe(
      'Checked how to set host engines',
    );
    expect(
      discoveryActivity('knowledge_search', { query: 'x' }, { sources: [{ title: 'Hosts' }, { title: 'Engine switches' }, { title: 'Hosts' }] }),
    ).toEqual({ kind: 'docs', label: 'Searched the docs: Hosts · Engine switches' });
    expect(discoveryActivity('knowledge_read', { id: 'a' }, { sources: [{ title: 'Hosts' }] }).label).toBe('Read the docs: Hosts');
    expect(discoveryActivity('history_search', { query: '' }).label).toBe('Searched this conversation');
    for (const name of DISCOVERY) expect(containsToolName(discoveryActivity(name, {}).label)).toBeUndefined();
  });
  it('says what failed in words', () => {
    expect(errorActivity(tool('host_read'), { id: 8 }, 'Host not found')).toMatchObject({
      kind: 'error',
      label: "Couldn't read host 8: Host not found",
    });
    expect(errorActivity(undefined, {}, 'Unknown or unavailable Chatty tool').label).toBe(
      "Couldn't run that step: Unknown or unavailable Chatty tool",
    );
    const zod = z.object({ id: z.number() }).safeParse({ id: 'x' }).error!;
    expect(humanError(zod)).toMatch(/^The request had invalid arguments \(id: /);
    expect(humanError(zod)).not.toContain('{');
  });
});

describe('Chatty change previews', () => {
  const writes = tools.filter((t) => t.write);
  it('covers every write tool', () => expect(writes.length).toBeGreaterThan(40));
  it.each(writes.map((t) => [t.name, t] as const))('%s yields a human preview', (_name, t) => {
    const args = argsFor(t);
    for (const before of [null, changedBefore(args), { id: 8, fqdn: 'web01.example.org', label: 'Work', username: 'ada' }]) {
      const { preview, done, before: trimmed } = present(t, args, before);
      expect(preview.title.length).toBeGreaterThan(3);
      expect(preview.changes.length > 0 || preview.consequences.some((c) => c.startsWith('No field changes'))).toBe(true);
      expect(['confirm', 'danger']).toContain(preview.risk);
      if (preview.risk === 'danger') expect(preview.confirm_text).toBeTruthy();
      else expect(preview.confirm_text).toBeNull();
      expect(preview.confirm_label.length).toBeGreaterThan(3);
      expect(done.length).toBeGreaterThan(0);
      for (const text of humanStrings({ ...preview, target: preview.target?.name, done })) {
        expect(containsToolName(text), `${t.name}: ${text}`).toBeUndefined();
        expect(text, `${t.name}: ${text}`).not.toMatch(/[{}]|"[a-z_]+":/);
      }
      for (const change of preview.changes) for (const v of [change.before, change.after]) expect(v.length).toBeLessThanOrEqual(120);
      expect(JSON.stringify(trimmed).length).toBeLessThanOrEqual(4100);
    }
  });

  it('shows a quota reserve change in percent with what it does', () => {
    const before = { id: 3, label: 'Work', state: 'enabled', reservePercent: 0 };
    const shown = present(tool('account_update'), { id: 3, reserve_percent: 20 }, before);
    expect(shown.preview).toMatchObject({
      title: 'Set the quota reserve of account Work',
      changes: [{ field: 'reserve_percent', label: 'Quota reserve', before: '0 %', after: '20 %' }],
      risk: 'confirm',
    });
    expect(shown.preview.consequences.join(' ')).toContain('20 points before');
    expect(shown.before).toEqual({ reserve_percent: 0 });
  });

  it('names the engine removed from a host and keeps only that field', () => {
    const before = { id: 8, fqdn: 'web01.example.org', engines: 'codex,claude', secure: 1, vip: 0, agentsExtra: 'long text' };
    const shown = present(tool('host_engines'), { id: 8, engines: ['claude'] }, before);
    expect(shown.preview).toEqual({
      title: 'Remove Codex from web01.example.org',
      target: { kind: 'host', id: 8, name: 'web01.example.org', label: 'Host', href: '/hosts/8' },
      changes: [{ field: 'engines', label: 'Engines', before: 'Codex, Claude', after: 'Claude' }],
      consequences: ['web01.example.org stops offering Codex at its next synchronization.'],
      risk: 'danger',
      confirm_label: 'Remove Codex from web01.example.org',
      confirm_text: 'web01.example.org',
    });
    expect(shown.before).toEqual({ engines: 'codex,claude' });
    expect(shown.done).toEqual(['Codex removed from web01.example.org']);
    const add = present(tool('host_engines'), { id: 8, engines: ['codex', 'claude', 'kimi'] }, before);
    expect(add.preview).toMatchObject({ title: 'Add Kimi Code to web01.example.org', risk: 'confirm', confirm_text: null });
  });

  it('classifies danger from the change', () => {
    const host = { id: 8, fqdn: 'web01.example.org', secure: 1, curlInsecure: 0, vip: 0 };
    const risk = (name: string, args: Record<string, unknown>, before: unknown) => present(tool(name), args, before).preview.risk;
    expect(risk('host_delete', { id: 8 }, host)).toBe('danger');
    expect(risk('account_remove', { id: 3 }, { id: 3, label: 'Work', state: 'enabled' })).toBe('danger');
    expect(risk('account_update', { id: 3, state: 'paused' }, { id: 3, label: 'Work', state: 'enabled' })).toBe('confirm');
    expect(risk('user_delete', { id: 2 }, { id: 2, username: 'ada' })).toBe('danger');
    expect(risk('user_update', { id: 2, active: false }, { id: 2, username: 'ada', active: 1 })).toBe('danger');
    expect(risk('user_update', { id: 2, name: 'Ada L.' }, { id: 2, username: 'ada', name: 'Ada', active: 1 })).toBe('confirm');
    expect(risk('host_secure', { id: 8, enabled: false }, host)).toBe('danger');
    expect(risk('host_curl_insecure', { id: 8, enabled: true }, host)).toBe('danger');
    expect(risk('host_curl_insecure', { id: 8, enabled: false }, { ...host, curlInsecure: 1 })).toBe('confirm');
    expect(risk('host_vip', { id: 8, enabled: true }, host)).toBe('confirm');
    expect(risk('engine_set', { engine: 'grok', enabled: false }, null)).toBe('danger');
    expect(risk('engine_set', { engine: 'grok', enabled: true }, { version: '1' })).toBe('confirm');
    for (const name of ['gateway_key_delete', 'skill_delete', 'project_delete', 'schedule_delete', 'shared_memory_delete'])
      expect(risk(name, argsFor(tool(name)), null), name).toBe('danger');
    expect(present(tool('user_delete'), { id: 2 }, { id: 2, username: 'ada' }).preview.confirm_text).toBe('ada');
    expect(present(tool('engine_set'), { engine: 'grok', enabled: false }, null).preview.confirm_text).toBe('Grok');
    const agent = { id: '6f1c2a51-8d3e-4b7a-9c20-5e4f3a2b1c0d', display_name: 'Carolina', host: 'web01.example.org' };
    const stop = present(tool('agent_session_stop'), { id: agent.id }, agent).preview;
    expect(stop).toMatchObject({ risk: 'danger', confirm_text: 'Carolina', title: 'Stop agent session Carolina on web01.example.org', confirm_label: 'Stop Carolina' });
    expect(stop.target).toMatchObject({ kind: 'agent_session', name: 'Carolina', href: '/agents' });
  });

  it('parks a danger change even when the tool runs directly', () => {
    const direct = { ...tool('host_vip'), name: 'test_delete', title: undefined, confirm: false } as ChattyTool;
    const shown = present(direct, { id: 8 }, null);
    expect(shown.preview.risk).toBe('danger');
    expect(parksFor(direct, shown)).toBe(true);
    expect(parksFor({ ...tool('host_vip'), confirm: false }, present(tool('host_vip'), { id: 8, enabled: true }, { vip: 0 }))).toBe(false);
  });

  it('asks before VIP and needs the host security transition, because VIP can make a System Spawn source', () => {
    expect(tool('host_vip')).toMatchObject({ capability: 'hosts.security_transition', confirm: true });
    expect(parksFor(tool('host_vip'), present(tool('host_vip'), { id: 8, enabled: true }, { vip: 0 }))).toBe(true);
  });

  it('enforces the exact confirmation text of a sealed danger preview', () => {
    const t = tool('host_delete');
    const preview = sealedPreview(t, { args: { id: 8 }, before: { id: 8, fqdn: 'web01.example.org' } })!;
    expect(() => assertConfirmText(preview, undefined)).toThrow(expect.objectContaining({ code: 'chatty_confirm_text', status: 409 }));
    expect(() => assertConfirmText(preview, 'web01')).toThrow(expect.objectContaining({ code: 'chatty_confirm_text' }));
    expect(() => assertConfirmText(preview, 'web01.example.org')).not.toThrow();
    expect(() => assertConfirmText(present(tool('host_vip'), { id: 8, enabled: true }, {}).preview, undefined)).not.toThrow();
  });

  it('shows quota changes as rows, not JSON', () => {
    const { preview } = present(
      tool('quota_mode_update'),
      { hard_fail: false, limit_percent: 90, week_partition: '5' },
      { quota_hard_fail: '1', quota_limit_percent: '95', quota_week_partition: 'off' },
    );
    expect(preview.changes).toEqual([
      { field: 'hard_fail', label: 'Hard limit', before: 'On', after: 'Off' },
      { field: 'limit_percent', label: 'Admission limit', before: '95 %', after: '90 %' },
      { field: 'week_partition', label: 'Weekly partition', before: 'Off', after: '5 working days' },
    ]);
  });

  it('bounds long values', () => {
    expect(display('x'.repeat(5000))).toBe('Text, 5,000 characters');
    expect(display({ a: 1, b: 2 })).toBe('2 settings');
    expect(display(true)).toBe('On');
  });
});

describe('model context', () => {
  it('replays events without presentation fields', () => {
    const event = { id: 1, body: { tool: 'host_delete', preview: { title: 'x' }, activity: { label: 'y' }, summary: ['z'], status: 'succeeded' } };
    expect(contextEvent(event).body).toEqual({ tool: 'host_delete', status: 'succeeded' });
  });
});
