import { describe, expect, it } from 'vitest';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { renderTomlForHost } from '../../../src/services/client-config.js';
import { normalizeCodexNativeSettings } from '../../../src/services/codex-native-settings.js';
import { versionCompare } from '../../../src/services/wrapper-bin-registry.js';

// Guardian elastic budgets changed per release (codex-rs/core/src/config/mod.rs and
// codex-rs/guardian-context/src/budget.rs): transcript_audio from 0.174, entry caps above
// 9000 from 0.175, a sum of at most (not exactly) 128000 from 0.176, and from 0.178 one
// table, sync_elastic_sections, for both sides.
const limits = (min: number, entry: number, extra: Record<string, unknown> = {}) =>
  ({ min_total_section_tokens: min, max_section_entry_tokens: entry, ...extra });
const exact = { transcript_messages: limits(117100, 9000) };
const under = { transcript_messages: limits(117099, 9000) };
const over = { transcript_messages: limits(117101, 9000) };
const audio = { transcript_messages: limits(116100, 9000), transcript_audio: limits(1000, 1000) };
const selected = { transcript_messages: limits(116100, 9000), transcript_selected_exec_results: limits(1000, 1000, { nested_tool_names: ['exec'] }) };
const guardian = (sync: boolean | undefined, syncSections: unknown, async?: boolean, asyncSections?: unknown) => ({
  ...(sync !== undefined && { sync_elastic_budgeting: sync }), ...(syncSections !== undefined && { sync_elastic_sections: syncSections }),
  ...(async !== undefined && { async_elastic_budgeting: async }), ...(asyncSections !== undefined && { async_elastic_sections: asyncSections }) });

const versions = ['0.171.0', '0.173.0', '0.174.0', '0.175.0', '0.176.0', '0.177.4', '0.178.0', '0.180.0'];
/** First host version that loads the table, or the authoring error every host shares. */
const rows: Array<[string, Record<string, unknown>, string | RegExp]> = [
  ['sync, exact sum', guardian(true, exact), '0.171.0'],
  ['sync, below the budget', guardian(true, under), '0.176.0'],
  ['sync, above the budget', guardian(true, over), /sync_elastic_sections: section minimums .*at most 128000.*got 128001/],
  ['sync, entry cap above 9000', guardian(true, { transcript_messages: limits(117100, 9001) }), '0.175.0'],
  ['sync, audio section', guardian(true, audio), '0.174.0'],
  ['sync, audio section above the budget', guardian(true, { ...exact, transcript_audio: limits(1, 1) }), /got 128001/],
  ['sync off, audio and short table stay inert', guardian(false, { transcript_audio: limits(1, 1) }), '0.171.0'],
  ['async, its own exact table', guardian(undefined, undefined, true, exact), '0.171.0'],
  ['async, its own table below the budget', guardian(undefined, undefined, true, under), '0.176.0'],
  ['async, its own audio section', guardian(undefined, undefined, true, audio), '0.174.0'],
  ['async without any table', guardian(undefined, undefined, true), '0.178.0'],
  ['async with an empty table', guardian(undefined, undefined, true, {}), '0.178.0'],
  ['async sharing the sync table', guardian(true, exact, true), '0.178.0'],
  ['async sharing a short sync table', guardian(true, under, true), '0.178.0'],
  ['async only, shared table', guardian(false, exact, true), '0.178.0'],
  ['async only, shared selected exec results', guardian(false, selected, true), '0.178.0'],
  ['async only, both tables', guardian(false, exact, true, exact), '0.171.0'],
  ['async only, short shared table older hosts ignore', guardian(false, under, true, exact), '0.171.0'],
  ['async only, sync off without a table', guardian(false, undefined, true), '0.178.0'],
  ['async only, unknown shared section', guardian(false, { bogus: limits(117100, 9000) }, true), /sync_elastic_sections\.bogus: unknown elastic section/],
  ['async only, unknown shared section beside its own table', guardian(false, { bogus: limits(1, 1) }, true, exact), /sync_elastic_sections\.bogus: unknown elastic section/],
  ['async only, shared table above the budget', guardian(false, over, true), /sync_elastic_sections: section minimums .*got 128001/],
  ['async only, empty shared table', guardian(false, {}, true), /sync_elastic_sections: at least one section is required/],
];
const render = (version: string | null, settings: unknown) => renderTomlForHost({ settings,
  host: { clientVersion: version } as never, baseUrl: null, apiKey: null });

describe('Codex Guardian elastic budgets per host version', () => {
  it.each(rows)('%s', (_name, guardianv2, expected) => {
    const native = { features: { guardianv2 } };
    if (expected instanceof RegExp) {
      expect(() => normalizeCodexNativeSettings(native)).toThrow(expected);
      return;
    }
    expect(normalizeCodexNativeSettings(native)).toEqual(native);
    for (const version of versions) {
      for (const settings of [{ native_settings: native }, { profiles: [{ name: 'audit', native_settings: native }] }, native]) {
        const check = () => render(version, settings);
        if (versionCompare(version, expected) >= 0) expect(check, version).not.toThrow();
        else expect(check, version).toThrow(new RegExp(`${expected.replaceAll('.', '\\.')} or newer; observed ${version.replaceAll('.', '\\.')}`));
      }
    }
    expect(() => render(null, { native_settings: native })).toThrow(/unreported/);
  });

  it('renders the shared table, never the ignored one, from 0.178', () => {
    const settings = { native_settings: { features: { guardianv2: guardian(false, exact, true, exact) } } };
    expect(render('0.177.4', settings).content).toContain('[features.guardianv2.async_elastic_sections.transcript_messages]');
    const current = render('0.178.0', settings).content;
    expect(current).not.toContain('async_elastic_sections');
    expect(current).toContain('async_elastic_budgeting = true');
    expect(current).toContain('[features.guardianv2.sync_elastic_sections.transcript_messages]');
  });

  it('judges the merged document: structured switches over native tables', () => {
    const merged = (structured: Record<string, unknown>, native: Record<string, unknown>) =>
      ({ features: { guardianv2: structured }, native_settings: { features: { guardianv2: native } } });
    const own = merged(guardian(undefined, undefined, true), guardian(undefined, undefined, undefined, exact));
    const short = merged(guardian(true, undefined), guardian(undefined, under));
    for (const layer of [(value: object) => value, (value: object) => ({ profiles: [{ name: 'audit', ...value }] })]) {
      expect(() => render('0.171.0', layer(own))).not.toThrow();
      expect(() => render('0.175.0', layer(short))).toThrow(/0\.176\.0/);
      expect(() => render('0.176.0', layer(short))).not.toThrow();
    }
  });
});

// Raw TOML keeps the oracle independent of the central renderer.
function toml(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(toml).join(', ')}]`;
  if (value && typeof value === 'object') return `{ ${Object.entries(value).map(([key, item]) => `${key} = ${toml(item)}`).join(', ')} }`;
  return JSON.stringify(value);
}
const bin = process.env.CODEX_NATIVE_TEST_BIN;
describe.skipIf(!bin)('Codex actual elastic loader for the binary\'s own version', () => {
  it('agrees with the table', () => {
    const home = mkdtempSync(join(tmpdir(), 'codex-elastic-versions-'));
    const env = { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: join(home, 'home'), CODEX_HOME: home };
    mkdirSync(env.HOME);
    try {
      const version = spawnSync(bin!, ['--version'], { env, encoding: 'utf8', timeout: 15000 }).stdout.match(/\d+\.\d+\.\d+/)?.[0] ?? '0.0.0';
      if (versionCompare(version, '0.171.0') < 0) return;
      for (const [name, guardianv2, expected] of rows) {
        writeFileSync(join(home, 'config.toml'), `[features]\nguardianv2 = ${toml(guardianv2)}\n`);
        const probe = spawnSync(bin!, ['features', 'list'], { env, encoding: 'utf8', timeout: 15000 });
        // Before 0.178 a disabled sync side ignores its table, which the central rule checks for newer hosts.
        if (expected instanceof RegExp && guardianv2.sync_elastic_budgeting === false && versionCompare(version, '0.178.0') < 0) continue;
        const loads = !(expected instanceof RegExp) && versionCompare(version, expected) >= 0;
        expect(probe.status, `${name}\n${probe.stderr}`).toBe(loads ? 0 : 1);
      }
    } finally { rmSync(home, { recursive: true, force: true }); }
  }, 60000);
});
