import { mkdtempSync, mkdirSync, writeFileSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import { ClientConfigService } from '../../src/services/client-config.js';
import { versionCompare } from '../../src/services/wrapper-bin-registry.js';
// Explicit opt-in: verified provider binaries only, no installed/user auth or inference.
const binaries = [process.env.TEST_KIMI_NATIVE_BINARY, process.env.TEST_KIMI_BASELINE_BINARY].filter((value): value is string => !!value);
/** `kimi doctor config` over each body, offline and in an empty home. */
function doctor(binary: string, home: string, body: string) {
  const config = join(home, 'config.toml');
  writeFileSync(config, body);
  const result = spawnSync(resolve(binary), ['doctor', 'config', config], {
    cwd: home, env: { PATH: process.env.PATH, HOME: home, KIMI_CODE_HOME: join(home, 'kimi'), XDG_CONFIG_HOME: join(home, 'xdg'), LANG: 'C.UTF-8' },
    encoding: 'utf8', timeout: 20_000,
  });
  expect(result.error, result.stderr).toBeUndefined();
  return { status: result.status, output: `${result.stdout}\n${result.stderr}` };
}
describe.skipIf(!binaries.length)('native Kimi config doctor oracle', () => {
  it.each(binaries)('agrees on the 2.10.1 and 2.11 settings, their limits and the pool gate: %s', binary => {
    const home = mkdtempSync(join(tmpdir(), 'kimi-settings-oracle-'));
    try {
      const version = spawnSync(resolve(binary), ['--version'], { env: { PATH: process.env.PATH, HOME: home, KIMI_CODE_HOME: join(home, 'kimi') }, encoding: 'utf8', timeout: 20_000 })
        .stdout.match(/\d+\.\d+\.\d+/)![0];
      const current = versionCompare(version, '2.11.0') >= 0;
      const render = (native_settings: unknown) => new ClientConfigService({} as never).render({ native_settings }, 'kimi').content;
      const ungated = doctor(binary, home, render({
        skills: { config: [{ name: 'review', enabled: false }, { path: '/opt/skills/deploy/SKILL.md', enabled: true }] },
        mcp: { max_stdio_message_bytes: 536870888 }, cloud_instructions: false,
        model_overrides: { temperature: 0.5, top_p: 0.95, thinking_keep: 'all', max_completion_tokens: 1000, stream: false },
        auto_review: { model: 'kimi-code/kimi-for-coding', effort: 'high', timeout_ms: 1000 },
      }));
      expect(ungated.status, ungated.output).toBe(0);
      const pool = doctor(binary, home, render({ secondary_model: { follow_main: true, providers: ['managed:kimi-code'], rule: 'Light first.',
        models: { 'kimi-code/k3.1-pro': { description: 'Hard problems', effort: 'max' } } } }));
      expect(pool.status, pool.output).toBe(current ? 0 : 1);
      // Beyond the central limits: refused natively from 2.11, ignored before it.
      for (const body of ['[mcp]\nmax_stdio_message_bytes = 536870889', '[mcp]\nmax_stdio_message_bytes = 0', '[auto_review]\ntimeout_ms = 999', '[auto_review]\ntimeout_ms = 120001',
        '[[skills.config]]\nname = "a"\npath = "/a"\nenabled = false', '[[skills.config]]\nenabled = false', '[[skills.config]]\nname = "a"', 'cloud_instructions = "no"',
      ]) expect(doctor(binary, home, body).status, body).toBe(current ? 1 : 0);
    } finally { rmSync(home, { recursive: true, force: true }); }
  }, 120_000);
  it.each(binaries)('validates rendered TOML and rejects invalid types without executing a hook: %s', binary => {
    const home = mkdtempSync(join(tmpdir(), 'kimi-settings-oracle-'));
    try {
      mkdirSync(join(home, 'kimi'));
      const marker = join(home, 'NEVER_EXECUTE');
      const rendered = new ClientConfigService({} as never).render({ native_settings: {
        model_catalog: { refresh_on_start: false }, default_provider: 'custom.provider',
        providers: { 'custom.provider': { type: 'openai', custom_headers: { 'X.Literal': 'yes' } } },
        thinking: { enabled: false }, loop_control: { max_attempts_per_step: 0, compaction_trigger_ratio: 0.5 },
        hooks: [{ event: 'Stop', command: `touch '${marker}'`, timeout: 1 }],
      } }, 'kimi');
      const fixtures = [
        { body: rendered.content, exit: 0 },
        { body: 'default_plan_mode = "yes"', exit: 1 },
        { body: '[thinking]\nenabled = "yes"', exit: 1 },
        { body: '[loop_control]\nmax_attempts_per_step = -1', exit: 1 },
        { body: `[[hooks]]\nevent = "NotReal"\ncommand = "touch '${marker}'"\ntimeout = 0`, exit: 1 },
      ];
      for (const fixture of fixtures) {
        const result = doctor(binary, home, fixture.body);
        expect(result.status, result.output).toBe(fixture.exit);
        if (fixture.exit === 0) {
          // Doctor omits these SDK/TUI domains from its core-only inventory.
          // Their actual config mapper and product consumers are documented.
          const ignored = result.output.match(/Unknown top-level keys ignored by the v2 engine: ([^\n]+)/)?.[1];
          if (ignored) expect(ignored.replace(/\.$/, '').split(', ').sort()).toEqual(['auto_session_title', 'disable_feedback_survey']);
        }
        expect(existsSync(marker)).toBe(false);
      }
    } finally { rmSync(home, { recursive: true, force: true }); }
  }, 60_000);
});
