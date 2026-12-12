import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

/**
 * scripts/deploy.sh publishes the cxx wrapper matrix so a VERSION bump reaches
 * the fleet without a manual release. Shell again, so the contract is asserted
 * by reading it. Every property here fails silently in production: a wrong key
 * takes every self-updating host offline, a skipped api restart leaves hosts on
 * the old target, and a rebuilt version conflicts with its immutable release.
 */

const root = resolve(import.meta.dirname, '../../../..');
const deploy = readFileSync(resolve(root, 'scripts/deploy.sh'), 'utf8');

const indexOf = (needle: string) => {
  const at = deploy.indexOf(needle);
  expect(at, needle).toBeGreaterThanOrEqual(0);
  return at;
};

describe('deploy.sh wrapper publishing contract', () => {
  it('documents the opt-out and honours --service', () => {
    expect(deploy).toContain('--skip-wrappers      Do not build/publish the cxx wrapper matrix.');
    expect(deploy).toContain('skipping wrappers (api not in --service list)');
  });

  it('builds wrappers before downtime and publishes only after writer quiescence', () => {
    expect(indexOf('publish_wrappers "${wrapper_version}" "${wrapper_root}"')).toBeLessThan(indexOf('build_args=(build)'));
    expect(indexOf('owner_cutover_prepare ||')).toBeLessThan(deploy.lastIndexOf('  activate_wrappers'));
    expect(deploy.lastIndexOf('  activate_wrappers')).toBeLessThan(indexOf('run --rm -T api node migrate.js'));
    expect(indexOf('owner_cutover_phase replacement-started')).toBeLessThan(indexOf('"${compose[@]}" "${up_args[@]}"'));
    expect(deploy).not.toContain('recreate_args=(up -d --force-recreate)');
  });

  it('verifies rollback history before quiescence and rechecks the receipt at activation', () => {
    const prepare = indexOf('--prepare "$stage/verified-history.json"');
    const activate = indexOf('--prepared "$staged_wrapper_dir/verified-history.json"');
    expect(prepare).toBeLessThan(indexOf('activate_wrappers()'));
    expect(activate).toBeGreaterThan(indexOf('activate_wrappers()'));
    expect(deploy).toContain('running API was not stopped');
  });

  it('never rebuilds a version that is already published', () => {
    expect(deploy).toContain('log "wrappers current (cxx ${version})"');
    expect(deploy).toContain('leaving wrappers untouched');
  });

  it('embeds exactly one active database signing key and proves it before publishing', () => {
    expect(deploy).toContain('FROM wrapper_signing_keys WHERE active = 1');
    expect(deploy).toContain('active wrapper signing keys (rotation in progress)');
    expect(deploy).toContain('PUBLIC_KEY_FILE=/keys/signing.pub');
    expect(deploy).toContain('-v "${stage}/keys:/keys:ro"');
    // The tracked development key is compiled into every binary, so only the
    // ldflags-injected base64 proves the build read PUBLIC_KEY_FILE.
    expect(indexOf('grep -aFq "${key_b64}"')).toBeLessThan(indexOf('wrappers/scripts/publish-release.py'));
  });

  it('pulls the toolchain image because it pins GOTOOLCHAIN=local', () => {
    expect(deploy).toContain('docker build --pull -q -f "${repo_root}/wrappers/Dockerfile.build"');
  });

  it('re-runs itself after a pull that changed the script', () => {
    // Otherwise the first deploy after an update runs the previous logic, and
    // a new wrapper step silently does nothing until the next deploy.
    expect(deploy).toContain('exec bash "${script_dir}/deploy.sh" "${original_args[@]}" --skip-git');
  });

  it('fails the deploy when the api did not project the new version', () => {
    expect(deploy).toContain('api did not project cxx ${wrapper_version}');
  });
});

describe('the freshly built wrapper has to start here before it is published', () => {
  const stages: string[] = [];
  afterEach(() => { for (const dir of stages.splice(0)) rmSync(dir, { recursive: true, force: true }); });

  const platform = `${process.platform}-${process.arch === 'x64' ? 'amd64' : process.arch}`;
  /** Runs the real check against a stage holding one fake binary. */
  function check(script: string, { plat = platform, mode = 0o755 } = {}) {
    const stage = mkdtempSync(join(tmpdir(), 'wrapper-check-'));
    stages.push(stage);
    const dir = join(stage, 'cxx', plat, 'v0.9.24');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'cxx'), `#!/bin/sh\n${script}\n`);
    chmodSync(join(dir, 'cxx'), mode);
    return spawnSync('bash', ['-euc', 'source "$1"; wrapper_native_check "$2" 0.9.24', '_',
      resolve(root, 'bin/lib/wrapper-check.sh'), stage], { encoding: 'utf8' });
  }

  const report = (version: string, ok = true) =>
    `echo '{"ok":${ok},"version":"${version}","config_schema":1,"signing_key":${ok},"engines":[]}'`;

  it('accepts the exact version and asks for a self-check in an empty home', () => {
    const r = check(`[ "$*" = "self-check --json" ] && [ ! -e "$HOME/.config" ] && [ -z "$CDX_CONFIG_PATH" ] || exit 3; ${report('0.9.24')}`);
    expect(r.status, r.stderr).toBe(0);
  });

  it.each([
    ['another version with the same prefix', report('0.9.245')],
    ['a failed self-check', `${report('0.9.24', false)}; exit 1`],
    ['a crash', `${report('0.9.24')}; exit 2`],
    ['a build without self-check', 'echo "cxx 0.9.24 (commit abc1234, built now, linux/amd64)"'],
    ['no output', ':'],
  ])('refuses %s', (_name, script) => {
    expect(check(script).status).not.toBe(0);
  });

  it('refuses a binary that cannot be executed and a matrix without this platform', () => {
    expect(check(report('0.9.24'), { mode: 0o644 }).status).not.toBe(0);
    const other = check(report('0.9.24'), { plat: 'plan9-mips' });
    expect(other.status).not.toBe(0);
    expect(other.stderr).toContain(`no ${platform} build`);
  });

  it('runs before the release is prepared or published', () => {
    const at = indexOf('wrapper_native_check "${stage}/out" "${version}"');
    expect(at).toBeGreaterThan(indexOf('make release VERSION='));
    expect(at).toBeLessThan(indexOf('wrappers/scripts/publish-release.py'));
  });
});
