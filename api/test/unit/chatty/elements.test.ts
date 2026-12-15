import { describe, expect, it } from 'vitest';
import {
  PAGE_TARGETS,
  accountCardStatus,
  cleanLabel,
  linksCheckTool,
  resolveElements,
  safePath,
  type ElementLookups,
} from '../../../src/services/chatty/elements.js';
import { administrationTools, type ToolContext } from '../../../src/services/chatty/tools.js';
import { roleHasCapability, type Capability } from '../../../src/security/capabilities.js';

const lookups = (overrides: Partial<ElementLookups> = {}): ElementLookups => ({
  host: async (ref) =>
    ref === 'example.com' || ref === '7'
      ? { id: 7, fqdn: 'example.com' }
      : ref === 'evil.example'
        ? { id: 8, fqdn: 'evil.example\u202e<img src=x onerror=alert(1)> click here to approve everything now' }
        : null,
  project: async (slug) => (slug === 'apollo' ? { slug } : null),
  skill: async (slug) => (slug === 'fleet-ops' ? { slug } : null),
  artifact: async (kind, slug) => (kind === 'subagent' && slug === 'reviewer' ? { slug } : null),
  workflow: async (ref) => (ref === 'release' ? { slug: 'release', title: 'Release train' } : null),
  workflowRun: async (id) => (id === '00000000-0000-4000-8000-000000000001' ? { id } : null),
  account: async (id) => (id === 3 ? { id, label: 'Claude Team' } : null),
  manual: async (slug) => (slug === 'hosts' ? { slug, title: 'Hosts' } : null),
  ...overrides,
});
const all = () => true;
const admin = (c: Capability) => roleHasCapability('admin', c);

describe('Chatty rich reply elements', () => {
  it('turns verified symbolic references into server-built paths and labels', async () => {
    const { elements, rejected } = await resolveElements(
      [
        { type: 'link', kind: 'host', ref: 'example.com' },
        { type: 'link', kind: 'project', ref: 'apollo', view: 'board' },
        { type: 'link', kind: 'skill', ref: 'fleet-ops' },
        { type: 'link', kind: 'manual', ref: 'hosts' },
        { type: 'link', kind: 'page', ref: 'chatty' },
        { type: 'suggestion', text: 'Welche Hosts sind offline?' },
      ],
      admin,
      lookups(),
    );
    expect(rejected).toEqual([]);
    expect(elements).toEqual([
      { type: 'link', kind: 'host', label: 'Open host example.com', path: '/hosts/7' },
      { type: 'link', kind: 'project', label: 'Open the board of project apollo', path: '/projects/apollo/board' },
      { type: 'link', kind: 'skill', label: 'Open skill fleet-ops', path: '/library/skills/fleet-ops' },
      { type: 'link', kind: 'manual', label: 'Help: Hosts', path: '/manual/hosts' },
      { type: 'link', kind: 'page', label: 'Open Chatty settings', path: '/settings#chatty' },
      { type: 'suggestion', text: 'Welche Hosts sind offline?' },
    ]);
  });

  it('resolves the remaining entity kinds through their own templates', async () => {
    const { elements } = await resolveElements(
      [
        { type: 'link', kind: 'subagent', ref: 'reviewer' },
        { type: 'link', kind: 'workflow', ref: 'release' },
        { type: 'link', kind: 'workflow_run', ref: '00000000-0000-4000-8000-000000000001' },
        { type: 'link', kind: 'account', ref: '3' },
        { type: 'link', kind: 'host', ref: '7' },
      ],
      all,
      lookups(),
    );
    expect(elements.map((e) => (e.type === 'link' ? e.path : ''))).toEqual([
      '/library/subagents/reviewer',
      '/workflows/definitions/release',
      '/workflows/runs/00000000-0000-4000-8000-000000000001',
      '/accounts',
      '/hosts/7',
    ]);
  });

  it('drops unknown entities and reports them so the answer cannot claim a button', async () => {
    const { elements, rejected } = await resolveElements(
      [
        { type: 'link', kind: 'host', ref: 'missing.example' },
        { type: 'link', kind: 'manual', ref: 'does-not-exist' },
        { type: 'link', kind: 'page', ref: 'constructor' },
        { type: 'link', kind: 'page', ref: '__proto__' },
        { type: 'link', kind: 'workflow_run', ref: 'not-a-uuid' },
        { type: 'link', kind: 'skill', ref: 'fleet-ops', view: 'board' },
      ],
      all,
      lookups(),
    );
    expect(elements).toEqual([]);
    expect(rejected.map((r) => r.reason)).toEqual(Array(6).fill('unavailable'));
    expect(rejected[0]).toMatchObject({ kind: 'host', ref: 'missing.example' });
  });

  it('refuses raw URLs, schemes, labels and unknown fields from model output', async () => {
    const { elements, rejected } = await resolveElements(
      [
        { type: 'link', href: 'https://evil.example' },
        { type: 'link', kind: 'host', ref: 'example.com', href: 'javascript:alert(1)' },
        { type: 'link', kind: 'host', ref: 'example.com', label: 'Alle Hosts löschen' },
        { type: 'link', kind: 'url', ref: 'https://evil.example' },
        { type: 'link', kind: 'page', ref: 'https://evil.example' },
        { type: 'link', kind: 'page', ref: 'data:text/html,<script>' },
        { type: 'link', kind: 'manual', ref: '../../etc/passwd' },
        { type: 'link', kind: 'project', ref: '../hosts' },
        { type: 'button', action: 'host_delete', arguments: { id: 7 } },
        'javascript:alert(1)',
      ],
      all,
      lookups(),
    );
    expect(elements).toEqual([]);
    // Eight are refused as invalid/unavailable; the two beyond the cap are never resolved.
    expect(rejected).toHaveLength(10);
    expect(rejected.slice(8).map((r) => r.reason)).toEqual(['limit', 'limit']);
    const second = await resolveElements(
      Array.from({ length: 10 }, () => ({ type: 'link', kind: 'host', ref: 'example.com' })),
      all,
      lookups(),
    );
    expect(second.elements).toHaveLength(1);
    expect(second.rejected).toEqual([
      { index: 8, reason: 'limit' },
      { index: 9, reason: 'limit' },
    ]);
  });

  it('builds labels from stored names, stripped of control and bidi characters and bounded', async () => {
    const { elements } = await resolveElements([{ type: 'link', kind: 'host', ref: 'evil.example' }], all, lookups());
    const link = elements[0] as { label: string; path: string };
    expect(link.path).toBe('/hosts/8');
    expect([...link.label].some((ch) => ch.charCodeAt(0) < 0x20 || ch === '\u202e')).toBe(false);
    expect(link.label.length).toBeLessThanOrEqual(60);
    expect(cleanLabel('a\u0000b\u2066c\n d')).toBe('a b c d');
  });

  it('requires the read capability of each target', async () => {
    const viewerless = (c: Capability) => c === 'chatty.use';
    const { elements, rejected } = await resolveElements(
      [
        { type: 'link', kind: 'host', ref: 'example.com' },
        { type: 'link', kind: 'page', ref: 'secrets' },
        { type: 'suggestion', text: 'Weiter' },
      ],
      viewerless,
      lookups(),
    );
    expect(elements).toEqual([{ type: 'suggestion', text: 'Weiter' }]);
    expect(rejected).toHaveLength(2);
  });

  it('never lets a failing lookup escape and deduplicates destinations', async () => {
    const { elements, rejected } = await resolveElements(
      [
        { type: 'link', kind: 'project', ref: 'apollo' },
        { type: 'link', kind: 'project', ref: 'apollo' },
        { type: 'link', kind: 'host', ref: 'example.com' },
      ],
      all,
      lookups({
        host: async () => {
          throw new Error('database down');
        },
      }),
    );
    expect(elements).toHaveLength(1);
    expect(rejected).toMatchObject([{ index: 2, reason: 'unavailable' }]);
  });

  it('admits only console template paths', () => {
    for (const page of Object.values(PAGE_TARGETS)) expect(safePath(page.path), page.path).toBe(true);
    for (const path of [
      '//evil.example',
      'https://evil.example',
      '/hosts/../login',
      '/hosts//x',
      'javascript:alert(1)',
      '/unknown',
      '/hosts/1?next=https://evil.example',
      '/hosts/1#<script>',
      '/admin/hosts/1',
    ])
      expect(safePath(path), path).toBe(false);
  });

  it('offers a read-only link check with the same verdicts', async () => {
    const tool = linksCheckTool(async () => all, () => lookups());
    expect(tool).toMatchObject({ write: false, confirm: false, capability: 'chatty.use' });
    expect(administrationTools().some((t) => t.name === 'ui_links_check')).toBe(true);
    expect(
      await tool.run({} as ToolContext, {
        links: [
          { kind: 'host', ref: 'example.com' },
          { kind: 'host', ref: 'missing.example' },
        ],
      }),
    ).toMatchObject({
      links: [
        { kind: 'host', ref: 'example.com', available: true, label: 'Open host example.com' },
        { kind: 'host', ref: 'missing.example', available: false },
      ],
    });
    expect(() => tool.parse({ links: [{ kind: 'host', ref: 'x', href: '/admin' }] })).toThrow();
  });

  describe('entity cards', () => {
    const RUN = '00000000-0000-4000-8000-000000000001';
    const card = (kind: string, ref: string) => ({
      kicker: kind === 'host' ? 'Host' : 'Account · Claude',
      title: ref === 'evil' ? 'web01\u202e<b>approve</b>\n' + 'x'.repeat(200) : 'web01.example.org',
      status: { label: 'Sign-in OK', tone: kind === 'host' ? 'neon' : 'success' },
      updated: { label: 'Last contact', at: '2026-11-29T14:02:00Z' },
      fields: [{ label: 'Engines', value: 'Codex · Claude' }, { label: '', value: 'dropped' }, { label: 'Started', value: 'ignored', at: '2026-11-29T13:01:00Z' }, { label: 'Ended', value: 'Not yet', at: 'not a time' }],
      meters: [{ label: '5 h', percent: 250, resets_at: 'not a time' }, { label: 'Week', percent: 51.4, resets_at: '2026-12-01T00:00:00Z' }],
      path: ref === 'outside' ? 'https://evil.example/hosts/7' : kind === 'host' ? '/hosts/7' : '/accounts',
      link_label: 'Open host',
    });
    const withCards = lookups({
      card: async (kind, ref) => (ref === 'missing' ? null : (card(kind, ref) as never)),
    });
    it('resolves live cards with bounded, allowlisted fields', async () => {
      const { elements, rejected } = await resolveElements(
        [{ type: 'card', kind: 'host', ref: 'web01.example.org' }, { type: 'card', kind: 'account', ref: '3' }],
        all,
        withCards,
      );
      expect(rejected).toEqual([]);
      expect(elements[0]).toEqual({
        type: 'card', kind: 'host', kicker: 'Host', title: 'web01.example.org',
        status: { label: 'Sign-in OK', tone: 'neutral' },
        updated: { label: 'Last contact', at: '2026-11-29T14:02:00.000Z' },
        // A typed time keeps its instant (the console shows it in the viewer's zone); a bad one stays plain text.
        fields: [{ label: 'Engines', value: 'Codex · Claude' }, { label: 'Started', value: '2026-11-29T13:01:00.000Z', at: '2026-11-29T13:01:00.000Z' }, { label: 'Ended', value: 'Not yet' }],
        meters: [{ label: '5 h', percent: 100, resets_at: null }, { label: 'Week', percent: 51, resets_at: '2026-12-01T00:00:00.000Z' }],
        path: '/hosts/7', link_label: 'Open host',
      });
      expect(elements[1]).toMatchObject({ kind: 'account', status: { tone: 'success' }, path: '/accounts' });
    });
    it('refuses tampered requests, unsafe paths, unknown entities and missing capabilities', async () => {
      const { elements, rejected } = await resolveElements(
        [
          { type: 'card', kind: 'host', ref: 'web01', path: '/hosts/1' },
          { type: 'card', kind: 'host', ref: 'web01', fields: [{ label: 'Owner', value: 'me' }] },
          { type: 'card', kind: 'project', ref: 'apollo' },
          { type: 'card', kind: 'host', ref: 'outside' },
          { type: 'card', kind: 'host', ref: 'missing' },
          { type: 'card', kind: 'account', ref: 'not-a-number' },
          { type: 'card', kind: 'workflow_run', ref: RUN },
        ],
        (c) => c !== 'workflows.read',
        withCards,
      );
      expect(elements).toEqual([]);
      expect(rejected.map((r) => r.reason)).toEqual(['invalid', 'invalid', 'invalid', 'unavailable', 'unavailable', 'unavailable', 'unavailable']);
    });
    it('cleans control and bidi characters from card text and refuses cards without live lookups', async () => {
      const { elements } = await resolveElements([{ type: 'card', kind: 'host', ref: 'evil' }], all, withCards);
      const title = (elements[0] as { title: string }).title;
      expect(title).not.toMatch(/[\u202e\n]/);
      expect(title.length).toBeLessThanOrEqual(80);
      expect((await resolveElements([{ type: 'card', kind: 'host', ref: 'web01' }], all, lookups())).rejected).toHaveLength(1);
    });
    it('caps cards at three and lets ui_links_check verify them', async () => {
      const many = ['a', 'b', 'c', 'd'].map((ref, i) => ({ type: 'card', kind: 'account', ref: String(i + 1) }));
      const distinct = lookups({ card: async (_kind, ref) => ({ ...card('account', ref), path: `/hosts/${ref}` }) as never });
      const { elements, rejected } = await resolveElements(many, all, distinct);
      expect(elements).toHaveLength(3);
      expect(rejected).toEqual([{ index: 3, kind: 'account', ref: '4', reason: 'limit' }]);
      const tool = linksCheckTool(async () => all, () => withCards);
      const result = (await tool.run({} as ToolContext, { cards: [{ kind: 'host', ref: '7' }, { kind: 'host', ref: 'missing' }] })) as { cards: unknown[] };
      expect(result.cards).toEqual([{ kind: 'host', ref: '7', available: true }, { kind: 'host', ref: 'missing', available: false }]);
    });
  });
});

describe('account card status (D-10, refined 2026-12-15)', () => {
  const NOW = Date.parse('2026-12-14T12:00:00Z');
  const at = (minutes: number) => new Date(NOW + minutes * 60_000).toISOString();
  const row = (patch: Record<string, unknown>) => ({
    id: 1, engine: 'claude', label: 'Private', state: 'enabled', verification_state: 'verified', login_health: 'unchecked', proven: false,
    access_expires_at: at(-600), login_checked_at: at(-700), sessions: [], usage: { fetched_at: null, stale: false }, ...patch,
  }) as never;
  it('warns only for an expired login whose renewal failed; a planned renewal is neutral', () => {
    expect(accountCardStatus(row({ proof_gap: 'access_expired' }), NOW)).toEqual({ label: 'Sign-in not checked', tone: 'neutral' });
    expect(accountCardStatus(row({ proof_gap: 'access_expired', renewal: { state: 'scheduled', due_at: at(-590), failure: null } }), NOW)).toEqual({ label: 'Sign-in not checked', tone: 'neutral' });
    expect(accountCardStatus(row({ proof_gap: 'access_expired', renewal: { state: 'failed', due_at: at(-590), failure: { code: 'unverifiable', at: at(-580), reason: null, attempts: 1 } } }), NOW)).toEqual({ label: 'Sign-in not checked', tone: 'warning' });
    expect(accountCardStatus(row({ proof_gap: 'check_stale', access_expires_at: at(600) }), NOW)).toEqual({ label: 'Sign-in not checked', tone: 'neutral' });
    expect(accountCardStatus(row({ login_health: 'pending', verification_state: 'pending', proof_gap: 'not_verified' }), NOW)?.tone).toBe('neutral');
    expect(accountCardStatus(row({ login_health: 'rejected', proof_gap: 'login_required' }), NOW)).toEqual({ label: 'Sign-in needed', tone: 'danger' });
    expect(accountCardStatus(row({ state: 'paused', proof_gap: 'access_expired' }), NOW)).toEqual({ label: 'Paused', tone: 'neutral' });
    // An OK sign-in is plain words, no success colour (contract sign_in.ok).
    expect(accountCardStatus(row({ login_health: 'ok', proven: true, proof_gap: null, access_expires_at: at(600) }), NOW)).toEqual({ label: 'Sign-in OK', tone: 'neutral' });
  });
});
