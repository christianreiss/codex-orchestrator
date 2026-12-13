import { spawnSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import { buildInstallerLauncherScript, buildWrapperV2InstallerScript } from '../../../src/services/wrapper-transition.js';
import type { Engine } from '../../../src/util/engine.js';

/**
 * The installer is shell, and it runs on every new host before anything else
 * can report a problem. Lint exactly what is served: the composed script for
 * every engine, with and without peers and the IP binding notice.
 *
 * CI (ubuntu-latest) ships shellcheck. Elsewhere the test is skipped rather
 * than failing a checkout that never installed it; in CI a missing binary is a
 * failure, so the check cannot quietly stop running.
 */
const probe = spawnSync('shellcheck', ['--version'], { encoding: 'utf8' });
const available = probe.status === 0;
const inCi = process.env.CI === 'true';

function shellcheck(script: string): { status: number | null; output: string } {
  const run = spawnSync('shellcheck', ['--shell=sh', '--format=gcc', '-'], { input: script, encoding: 'utf8' });
  return { status: run.status, output: `${run.stdout}${run.stderr}` };
}

const ENGINES: Engine[] = ['codex', 'claude', 'grok', 'kimi'];
const base = { fqdn: 'host.example', apiKey: 'fixture-key', baseUrl: 'https://orch.example' };

describe('installer scripts pass shellcheck', () => {
  it.skipIf(available || !inCi)('has shellcheck in CI', () => {
    throw new Error('shellcheck is not installed on this CI runner; install it (apt-get install shellcheck)');
  });

  describe.skipIf(!available)('with shellcheck', () => {
    it('flags a defect, so a clean result means something', () => {
      const result = shellcheck('#!/bin/sh\nrm -rf $UNQUOTED\n');
      expect(result.status).not.toBe(0);
      expect(result.output).toContain('SC2086');
    });

    const installers = ENGINES.flatMap((engine) => [
      [`${engine} alone`, { ...base, engine }] as const,
      [`${engine} with every peer, insecure`, { ...base, engine, peerEngines: ENGINES, allowInsecure: true }] as const,
    ]);
    it.each([
      ...installers,
      ['IPv4 refusal notice', { ...base, engine: 'codex' as const, ipBindingRefusal: { seenIp: '203.0.113.7', family: 'ipv4' as const } }] as const,
      ['IPv6 refusal notice, all engines', { ...base, engine: 'claude' as const, peerEngines: ENGINES, ipBindingRefusal: { seenIp: '2001:db8::1', family: 'ipv6' as const } }] as const,
    ])('installer: %s', (_name, opts) => {
      const result = shellcheck(buildWrapperV2InstallerScript(opts));
      expect(result.output).toBe('');
      expect(result.status).toBe(0);
    });

    it.each(ENGINES)('launcher: %s', (engine) => {
      for (const extra of [{}, { enginesList: ENGINES, allowInsecure: true }, { enginesList: ['codex' as const] }]) {
        const result = shellcheck(buildInstallerLauncherScript({ fqdn: 'host.example', engine, installUrl: 'https://orch.example/install/t', ...extra }));
        expect(result.output).toBe('');
        expect(result.status).toBe(0);
      }
    });
  });
});
