import { describe, it, expect } from 'vitest';
import { administrationTools, searchHosts } from '../../../src/services/chatty/tools.js';

const host = (n: number, engines: string, secure = 1) => ({
  id: n,
  fqdn: `h${String(n).padStart(3, '0')}.example.org`,
  engines,
  secure,
  agentsExtra: null,
});
// 60 codex hosts (every third also claude), 20 claude-only hosts.
const fleet = [
  ...Array.from({ length: 60 }, (_, i) => host(i + 1, i % 3 === 0 ? 'codex,claude' : 'codex', i % 2)),
  ...Array.from({ length: 20 }, (_, i) => host(100 + i, 'claude')),
];
const online = (row: { id: number }) => (row.id % 4 === 0 ? 'online' : 'offline');
type Result = { total: number; returned: number; next_offset: number | null; note: string; hosts: { fqdn: string; presence: string }[] };
const run = (args: Parameters<typeof searchHosts>[2], budget?: number) =>
  searchHosts(fleet, online, args, budget) as unknown as Result;

describe('hosts_search', () => {
  it('pages an engine filter over more than 25 hosts with total and next_offset', () => {
    const first = run({ engine: 'codex', limit: 25, offset: 0 });
    expect(first.total).toBe(60);
    expect(first.returned).toBe(25);
    expect(first.next_offset).toBe(25);
    const second = run({ engine: 'codex', limit: 25, offset: 25 });
    expect(second.next_offset).toBe(50);
    const third = run({ engine: 'codex', limit: 25, offset: 50 });
    expect(third.returned).toBe(10);
    expect(third.next_offset).toBeNull();
    const seen = [...first.hosts, ...second.hosts, ...third.hosts].map((h) => h.fqdn);
    expect(new Set(seen).size).toBe(60);
    expect(seen).toEqual([...seen].sort());
    expect(third.note).toMatch(/^COMPLETE: all 60 matching hosts/);
  });
  it('says so, with the total, when the result is truncated', () => {
    const page = run({ engine: 'codex', limit: 25, offset: 0 });
    expect(page.note).toMatch(/^INCOMPLETE: showing 25 of 60 matching hosts/);
    expect(page.note).toContain('offset=25');
  });
  it('shortens a page to the result budget and continues where it stopped', () => {
    const page = run({ limit: 100, offset: 0 }, 1500);
    expect(page.returned).toBeLessThan(100);
    expect(page.returned).toBeGreaterThan(0);
    expect(page.next_offset).toBe(page.returned);
    expect(page.note).toContain('shortened to fit');
    expect(page.total).toBe(80);
  });
  it('filters by presence and security and exposes presence on each row', () => {
    const on = run({ online: true, limit: 100, offset: 0 });
    expect(on.hosts.every((h) => h.presence === 'online')).toBe(true);
    const off = run({ online: false, limit: 100, offset: 0 });
    expect(on.total + off.total).toBe(80);
    const insecure = run({ secure: false, engine: 'codex', limit: 100, offset: 0 });
    expect(insecure.total).toBe(30);
  });
  it('reports an offset past the end', () => {
    expect(run({ engine: 'claude', limit: 25, offset: 500 }).note).toMatch(/only 40 matching hosts/);
  });
  it('declares the filters and paging with a bounded limit', () => {
    const tool = administrationTools().find((t) => t.name === 'hosts_search')!;
    const props = (tool.parameters as { properties: Record<string, unknown> }).properties;
    expect(Object.keys(props).sort()).toEqual(['engine', 'limit', 'offset', 'online', 'query', 'secure']);
    expect(tool.parse({}).limit).toBe(25);
    expect(() => tool.parse({ limit: 101 })).toThrow();
    expect(tool.capability).toBe('hosts.read');
    expect(tool.write).toBe(false);
  });
});
