/**
 * Golden output for the generated installer and launcher scripts (CORE-14).
 *
 * The scripts are what every new host runs, so moving their static body out of
 * the TypeScript templates must leave every byte identical. These snapshots
 * were generated from the unmoved templates and must not be regenerated while
 * the move is made. Each case records the SHA-256 of the whole script plus the
 * lines that vary with the options; three scripts are also kept in full.
 */
import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { buildInstallerLauncherScript, buildWrapperV2InstallerScript } from '../../../src/services/wrapper-transition.js';
import type { Engine } from '../../../src/util/engine.js';

type InstallerOptions = Parameters<typeof buildWrapperV2InstallerScript>[0];
type LauncherOptions = Parameters<typeof buildInstallerLauncherScript>[0];

const sha = (text: string): string => createHash('sha256').update(text).digest('hex');
const pretty = (value: unknown): string => JSON.stringify(value, null, 2) + '\n';
const full = (name: string): string => `../../golden/wrapper-transition/${name}.sh.golden`;

/** The parts of a script that depend on the options, plus a digest of all of it. */
function summary(script: string): Record<string, unknown> {
  const lines = script.split('\n');
  const body = lines.findIndex((line) => line.startsWith('PARENT_PATH='));
  return {
    sha256: sha(script),
    bytes: Buffer.byteLength(script, 'utf8'),
    lines: lines.length,
    head: lines.slice(0, body === -1 ? 40 : body),
    noticeLines: lines.map((line, index) => [index + 1, line] as const).filter(([, line]) => /ip_binding_notice|IP_BINDING_SEEN/.test(line)),
    tail: lines.slice(-8),
  };
}

const ENGINES: Engine[] = ['codex', 'claude', 'grok', 'kimi'];
const base = { fqdn: 'host.example', apiKey: 'fixture-key', baseUrl: 'https://orch.example' };

const installers: Record<string, InstallerOptions> = {};
for (const engine of ENGINES) {
  installers[`${engine}-alone`] = { ...base, engine };
  installers[`${engine}-insecure`] = { ...base, engine, allowInsecure: true };
  installers[`${engine}-all-peers`] = { ...base, engine, peerEngines: ENGINES };
}
Object.assign(installers, {
  'codex-claude': { ...base, engine: 'codex', peerEngines: ['claude'] },
  'claude-grok-kimi': { ...base, engine: 'claude', peerEngines: ['grok', 'kimi'] },
  'trailing-slashes': { ...base, baseUrl: 'https://orch.example///', engine: 'codex' },
  'quotes-and-newlines': { fqdn: "ho'st\n.example ", apiKey: "k'ey\"$x`y", baseUrl: "https://o'rch.example/", engine: 'claude', peerEngines: ['codex'] },
  'refused-ipv4': { ...base, engine: 'codex', ipBindingRefusal: { seenIp: '203.0.113.7', family: 'ipv4' } },
  'refused-ipv6-all': { ...base, engine: 'claude', peerEngines: ENGINES, allowInsecure: true, ipBindingRefusal: { seenIp: '2001:db8::1', family: 'ipv6' } },
  'refused-invalid-ip': { ...base, engine: 'grok', ipBindingRefusal: { seenIp: 'not-an-ip', family: 'ipv4' } },
  'refused-null': { ...base, engine: 'kimi', ipBindingRefusal: null },
} satisfies Record<string, InstallerOptions>);

const launchers: Record<string, LauncherOptions> = {};
const url = 'https://orch.example/install/token';
for (const engine of ENGINES) {
  launchers[`${engine}-alone`] = { fqdn: 'host.example', engine, installUrl: url };
  launchers[`${engine}-insecure-all`] = { fqdn: 'host.example', engine, installUrl: url, enginesList: ENGINES, allowInsecure: true };
}
Object.assign(launchers, {
  'codex-codex-only': { fqdn: 'host.example', engine: 'codex', installUrl: url, enginesList: ['codex'] },
  'codex-claude': { fqdn: 'host.example', engine: 'codex', installUrl: url, enginesList: ['codex', 'claude'] },
  'claude-engines-claude': { fqdn: 'host.example', engine: 'grok', installUrl: url, enginesList: ['claude'] },
  'quotes-and-newlines': { fqdn: "ho'st\r\n.example", engine: 'claude', installUrl: "https://o'rch.example/i?a=b&c='d'" },
} satisfies Record<string, LauncherOptions>);

describe('wrapper-transition golden', () => {
  it('installer summaries for every option set', async () => {
    const out = Object.fromEntries(Object.entries(installers).map(([name, opts]) => [name, summary(buildWrapperV2InstallerScript(opts))]));
    expect(Object.keys(out).length).toBeGreaterThanOrEqual(20);
    await expect(pretty(out)).toMatchFileSnapshot('../../golden/wrapper-transition/installer-summaries.json');
  });

  it('launcher summaries for every option set', async () => {
    const out = Object.fromEntries(Object.entries(launchers).map(([name, opts]) => [name, summary(buildInstallerLauncherScript(opts))]));
    await expect(pretty(out)).toMatchFileSnapshot('../../golden/wrapper-transition/launcher-summaries.json');
  });

  it('installer in full: codex, no notice', async () => {
    await expect(buildWrapperV2InstallerScript(installers['codex-alone']!)).toMatchFileSnapshot(full('installer-codex'));
  });

  it('installer in full: every engine, IP binding notice', async () => {
    await expect(buildWrapperV2InstallerScript(installers['refused-ipv6-all']!)).toMatchFileSnapshot(full('installer-all-notice'));
  });

  it('launcher in full: claude with peers', async () => {
    await expect(buildInstallerLauncherScript(launchers['claude-insecure-all']!)).toMatchFileSnapshot(full('launcher-claude'));
  });

  it('refuses an installer without a key or host name', () => {
    expect(() => buildWrapperV2InstallerScript({ ...base, apiKey: '', engine: 'codex' })).toThrow('Installer host API key missing');
    expect(() => buildWrapperV2InstallerScript({ ...base, fqdn: '', engine: 'codex' })).toThrow('Installer host FQDN missing');
  });
});
