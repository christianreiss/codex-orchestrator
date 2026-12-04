import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import {
  buildInstallerLauncherScript,
  buildWrapperV2InstallerScript,
} from '../../../src/services/wrapper-transition.js';

// The TrueNAS preflight is shell. These tests cut the shared preflight
// functions out of the generated launcher and run them in a sandboxed `sh`:
// uname, cat (for /etc/version), sudo and chmod are shimmed through PATH, the
// manifest location is the TRUENAS_MANIFEST hook and HOME/BIN_DIR are temp
// directories. Real read-only and noexec mounts come from an unprivileged
// user+mount namespace (`unshare -Urm`) and are skipped where that is denied.

const launcher = buildInstallerLauncherScript({
  fqdn: 'h.example',
  engine: 'codex',
  installUrl: 'https://o.example/install/v2/tok',
});
const preflightSource = launcher.slice(
  launcher.indexOf('ensure_bin_root() {'),
  launcher.indexOf('# Invoked indirectly by the EXIT trap'),
);

let root: string;
let shims: string;
let unshareWorks = false;
const isRoot = process.getuid?.() === 0;

function shim(name: string, body: string): void {
  const path = join(shims, name);
  writeFileSync(path, `#!/bin/sh\n${body}\n`, 'utf8');
  chmodSync(path, 0o755);
}

interface Options {
  os?: 'Linux' | 'FreeBSD' | 'Darwin';
  /** `uname -m`, default x86_64. */
  arch?: string;
  /** `sysctl -n sysctl.proc_translated`; undefined = unknown key (Intel Mac). */
  translated?: string;
  /** python3 shim: 'ok' (default) or 'broken' (exits 1). It leaves a marker when run. */
  python?: 'ok' | 'broken';
  /** Whether `xcode-select -p` finds the Command Line Tools (default true). */
  clt?: boolean;
  /** Treat the python3 shim as the macOS /usr/bin/python3 stub location. */
  stubPython?: boolean;
  manifest?: string | null; // file content, null = no manifest
  etcVersion?: string; // /etc/version for the FreeBSD shim
  productName?: string; // /etc/product_name for the FreeBSD shim
  binDir: string;
  home: string;
  /** Wrap the run in `unshare -Urm` with these mount commands first. */
  mounts?: string;
  /** Simulate a noexec mount by leaving probe scripts non-executable. */
  simulateNoexec?: boolean;
  /** Define a ui_warn like the full installer does. */
  withWarn?: boolean;
  /** Engine variable lines as a generated launcher emits them. */
  engineVars?: string;
  /** `sysctl -n kern.osreldate` for the FreeBSD shim. */
  osreldate?: string;
}

function run(options: Options): { status: number | null; out: string; failed: string; platform: string; pythonRan: boolean } {
  const dir = mkdtempSync(join(root, 'case-'));
  const manifestPath = join(dir, 'manifest.json');
  if (options.manifest != null) writeFileSync(manifestPath, options.manifest, 'utf8');
  shim('uname', `case "$1" in -s) echo ${options.os ?? 'Linux'} ;; -m) echo ${options.arch ?? 'x86_64'} ;; *) echo ${options.os ?? 'Linux'} ;; esac`);
  shim('sudo', 'exit 1');
  shim(
    'cat',
    [
      'case "$1" in',
      `/etc/version) ${options.etcVersion != null ? `printf '%s\\n' '${options.etcVersion}'` : 'exit 1'} ;;`,
      `/etc/product_name) ${options.productName != null ? `printf '%s\\n' '${options.productName}'` : 'exit 1'} ;;`,
      '*) exec /bin/cat "$@" ;;',
      'esac',
    ].join('\n'),
  );
  shim('chmod', options.simulateNoexec ? 'case "$2" in *.cxx-probe.*) exit 0 ;; esac\nexec /bin/chmod "$@"' : 'exec /bin/chmod "$@"');
  shim(
    'sysctl',
    `case "$2" in kern.osreldate) echo ${options.osreldate ?? 1} ;; sysctl.proc_translated) ${options.translated != null ? `echo ${options.translated}` : 'echo "unknown oid" >&2; exit 1'} ;; *) echo 1 ;; esac`,
  );
  const pythonMarker = join(dir, 'python-ran');
  shim('python3', `: > "${pythonMarker}"\nexit ${options.python === 'broken' ? 1 : 0}`);
  shim('xcode-select', options.clt === false ? 'echo "xcode-select: error: unable to get active developer directory" >&2; exit 2' : 'echo /Library/Developer/CommandLineTools');
  shim('curl', 'exit 0');
  const script = join(dir, 'harness.sh');
  writeFileSync(
    script,
    [
      'set -eu',
      'NAME=cdx; INSTALL_WITH_SUDO=0; BIN_ROOT=$BIN_DIR',
      options.engineVars ?? 'PFSENSE_CODEX_ONLY=1',
      'ui_fail() { printf "FAIL %s %s | %s | %s\\n" "$1" "$2" "$3" "$4"; }',
      options.withWarn ? 'ui_warn() { printf "WARN %s %s | %s | %s\\n" "$1" "$2" "$3" "$4"; }' : ':',
      'TRUENAS_MANIFEST=${TRUENAS_MANIFEST:-}',
      preflightSource,
      'preflight_checks',
      'echo "PREFLIGHT_FAILED=$PREFLIGHT_FAILED"',
      'echo "WRAPPER_PLATFORM=${WRAPPER_PLATFORM:-}"',
    ].join('\n'),
    'utf8',
  );
  const env = {
    PATH: `${shims}:/usr/bin:/bin`,
    HOME: options.home,
    BIN_DIR: options.binDir,
    TRUENAS_MANIFEST: manifestPath,
    TERM: 'dumb',
    ...(options.stubPython ? { MACOS_STUB_PYTHON: join(shims, 'python3') } : {}),
  };
  const result = options.mounts
    ? spawnSync('unshare', ['-Urm', 'sh', '-c', `${options.mounts}\nexec sh "$0"`, script], { encoding: 'utf8', env })
    : spawnSync('sh', [script], { encoding: 'utf8', env });
  const out = (result.stdout ?? '') + (result.stderr ?? '');
  return {
    status: result.status,
    out,
    failed: /PREFLIGHT_FAILED=(\d)/.exec(out)?.[1] ?? '?',
    platform: /WRAPPER_PLATFORM=(\S*)/.exec(out)?.[1] ?? '?',
    pythonRan: existsSync(pythonMarker),
  };
}

function freshDirs(): { bin: string; home: string } {
  const dir = mkdtempSync(join(root, 'dirs-'));
  const bin = join(dir, 'bin');
  const home = join(dir, 'home');
  mkdirSync(bin);
  mkdirSync(home);
  return { bin, home };
}

const SCALE_MANIFEST = '{"version": "25.04.2", "buildtime": 1}';

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'truenas-preflight-'));
  shims = join(root, 'shims');
  mkdirSync(shims);
  const probe = spawnSync('unshare', ['-Urm', 'sh', '-c', `mount -t tmpfs -o noexec tmpfs "${root}/shims/.." 2>/dev/null`], {
    encoding: 'utf8',
  });
  unshareWorks = probe.status === 0;
});

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

describe('TrueNAS installer preflight', () => {
  it('is emitted by both the launcher and the installer and stays valid POSIX shell', () => {
    const installer = buildWrapperV2InstallerScript({
      fqdn: 'h.example',
      apiKey: 'sk-codex-test',
      baseUrl: 'https://o.example/',
      engine: 'codex',
    });
    for (const script of [launcher, installer]) {
      expect(script).toContain('detect_truenas()');
      expect(script).toContain('truenas_preflight()');
      expect(script).toContain('/data/manifest.json');
      expect(script).toContain('TrueNAS CORE is not supported');
    }
    const check = spawnSync('sh', ['-n'], { input: installer, encoding: 'utf8' });
    expect(check.status).toBe(0);
    const checkLauncher = spawnSync('sh', ['-n'], { input: launcher, encoding: 'utf8' });
    expect(checkLauncher.status).toBe(0);
  });

  it('passes on SCALE with a writable, executable bin dir and home, and warns about upgrades', () => {
    const { bin, home } = freshDirs();
    const result = run({ manifest: SCALE_MANIFEST, binDir: join(bin, 'nested'), home, withWarn: true });
    expect(result.out).not.toMatch(/^FAIL /m);
    expect(result.failed).toBe('0');
    expect(result.out).toContain('WARN cxx TrueNAS upgrade | after an upgrade run: cxx cron install |');
  });

  it('leaves no probe residue behind', () => {
    const { bin, home } = freshDirs();
    run({ manifest: SCALE_MANIFEST, binDir: bin, home });
    const listing = spawnSync('ls', ['-A', bin, home], { encoding: 'utf8' }).stdout;
    expect(listing).not.toContain('.cxx-probe');
  });

  it('does not treat a manifest without a version key, or no manifest, as TrueNAS', () => {
    for (const manifest of ['{"buildtime": 1}', null]) {
      const { bin, home } = freshDirs();
      const result = run({ manifest, binDir: bin, home, withWarn: true });
      expect(result.out).not.toContain('TrueNAS');
      expect(result.failed).toBe('0');
    }
  });

  it.skipIf(isRoot)('fails on SCALE when the bin dir is not writable (write test, not mkdir -p)', () => {
    const { bin, home } = freshDirs();
    chmodSync(bin, 0o555);
    try {
      // The directory exists, so mkdir -p succeeds; only the write test catches it.
      const result = run({ manifest: SCALE_MANIFEST, binDir: bin, home, withWarn: true });
      expect(result.failed).toBe('1');
      expect(result.out).toContain('is read-only or not writable on TrueNAS SCALE');
      expect(result.out).toContain('BIN_DIR=/root/.local/bin');
      expect(result.out).not.toContain('WARN');
    } finally {
      chmodSync(bin, 0o755);
    }
  });

  it('reports a noexec bin dir and a noexec home as separate lines (simulated noexec)', () => {
    const { bin, home } = freshDirs();
    const result = run({ manifest: SCALE_MANIFEST, binDir: bin, home, simulateNoexec: true, withWarn: true });
    expect(result.failed).toBe('1');
    expect(result.out).toContain(`${bin} is mounted noexec on TrueNAS SCALE`);
    expect(result.out).toContain('engine binaries under');
    expect(result.out).toContain('/home is mounted noexec on SCALE');
    expect(result.out.match(/^FAIL /gm)).toHaveLength(2);
    expect(result.out).not.toContain('WARN');
  });

  it.skipIf(isRoot)('keeps the legacy preflight path on a non-TrueNAS host', () => {
    const { bin, home } = freshDirs();
    chmodSync(bin, 0o555);
    try {
      const result = run({ manifest: null, binDir: bin, home, withWarn: true });
      expect(result.failed).toBe('1');
      expect(result.out).toContain('is not writable and sudo -n is unavailable');
      expect(result.out).not.toContain('TrueNAS');
    } finally {
      chmodSync(bin, 0o755);
    }
  });

  describe('with real mounts (user+mount namespace)', () => {
    it('rejects a read-only bin dir on SCALE', (ctx) => {
      if (!unshareWorks) return ctx.skip();
      const { bin, home } = freshDirs();
      const result = run({
        manifest: SCALE_MANIFEST,
        binDir: bin,
        home,
        mounts: `mount -t tmpfs tmpfs "${bin}" && mount -o remount,ro,bind "${bin}" "${bin}"`,
      });
      expect(result.failed).toBe('1');
      expect(result.out).toContain('is read-only or not writable on TrueNAS SCALE');
    });

    it('rejects a noexec bin dir and a noexec home on SCALE', (ctx) => {
      if (!unshareWorks) return ctx.skip();
      const { bin, home } = freshDirs();
      const result = run({
        manifest: SCALE_MANIFEST,
        binDir: bin,
        home,
        mounts: `mount -t tmpfs -o noexec tmpfs "${bin}" && mount -t tmpfs -o noexec tmpfs "${home}"`,
      });
      expect(result.failed).toBe('1');
      expect(result.out).toContain('is mounted noexec on TrueNAS SCALE');
      expect(result.out).toContain('/home is mounted noexec on SCALE');
    });

    it('accepts an executable bin dir when only an unrelated mount is noexec', (ctx) => {
      if (!unshareWorks) return ctx.skip();
      const { bin, home } = freshDirs();
      const other = mkdtempSync(join(root, 'other-'));
      const result = run({
        manifest: SCALE_MANIFEST,
        binDir: bin,
        home,
        mounts: `mount -t tmpfs -o noexec tmpfs "${other}"`,
      });
      expect(result.failed).toBe('0');
    });
  });

  describe('TrueNAS CORE (FreeBSD)', () => {
    it('stops with a CORE-specific message instead of the generic FreeBSD one', () => {
      const { bin, home } = freshDirs();
      for (const etcVersion of ['TrueNAS-13.0-U6.1 (abcdef)', 'FreeNAS-11.3-U5 (abcdef)']) {
        const result = run({ os: 'FreeBSD', etcVersion, binDir: bin, home });
        expect(result.failed).toBe('1');
        expect(result.out).toContain('TrueNAS CORE is not supported');
        expect(result.out).toContain('docs/truenas-scale.md');
        expect(result.out).not.toContain('Unsupported FreeBSD appliance');
      }
    });

    it('leaves the pfSense and generic FreeBSD messages alone', () => {
      const { bin, home } = freshDirs();
      const pfsenseOther = run({ os: 'FreeBSD', productName: 'pfSense', etcVersion: '2.8.0-RELEASE', binDir: bin, home });
      expect(pfsenseOther.failed).toBe('1');
      expect(pfsenseOther.out).toContain('Unsupported FreeBSD appliance or ABI');
      const generic = run({ os: 'FreeBSD', etcVersion: '14.1-RELEASE', binDir: bin, home });
      expect(generic.failed).toBe('1');
      expect(generic.out).toContain('Unsupported FreeBSD appliance or ABI');
      expect(generic.out).not.toContain('TrueNAS');
    });

    it('does not classify a pfSense box as CORE even if its version string looked like one', () => {
      const { bin, home } = freshDirs();
      const result = run({ os: 'FreeBSD', productName: 'pfSense', etcVersion: 'TrueNAS-13.0', binDir: bin, home });
      expect(result.out).not.toContain('TrueNAS CORE');
    });
  });

  describe('Claude on FreeBSD and pfSense', () => {
    // The engine variables come from real launcher output, so these cases also
    // prove what the builder emits for a direct and a peer Claude assignment.
    function launcherEngineVars(engine: 'codex' | 'claude' | 'grok' | 'kimi', enginesList?: Array<'codex' | 'claude' | 'grok' | 'kimi'>): string {
      const script = buildInstallerLauncherScript({ fqdn: 'h.example', engine, enginesList, installUrl: 'https://o.example/install/v2/tok' });
      return script
        .split('\n')
        .filter((line) => /^(PFSENSE_CODEX_ONLY|HAS_CLAUDE)=/.test(line))
        .join('\n');
    }
    const pfsense = (etcVersion: string, engineVars: string) => {
      const { bin, home } = freshDirs();
      return run({ os: 'FreeBSD', productName: 'pfSense', etcVersion, osreldate: '1600018', engineVars, binDir: bin, home });
    };

    it('emits HAS_CLAUDE for a direct or peer Claude assignment only', () => {
      expect(launcherEngineVars('claude')).toContain('HAS_CLAUDE=1');
      expect(launcherEngineVars('codex', ['codex', 'claude'])).toContain('HAS_CLAUDE=1');
      expect(launcherEngineVars('codex', ['codex'])).toContain('HAS_CLAUDE=0');
      expect(launcherEngineVars('grok', ['grok'])).toContain('HAS_CLAUDE=0');
      expect(launcherEngineVars('kimi', ['kimi'])).toContain('HAS_CLAUDE=0');
    });

    it('refuses Claude on every pfSense release with the Claude-specific reason', () => {
      const cases: Array<[string, string]> = [
        ['2.9.0-RELEASE', launcherEngineVars('claude')],
        ['2.9.2-RELEASE', launcherEngineVars('codex', ['codex', 'claude'])],
      ];
      for (const [etcVersion, vars] of cases) {
        const result = pfsense(etcVersion, vars);
        expect(result.failed).toBe('1');
        expect(result.out).toContain('FAIL cxx preflight | Anthropic publishes no FreeBSD build and pfSense ships no Linux emulation.');
        expect(result.out).toContain('manage this firewall over SSH');
        expect(result.out).toContain('| Claude Code is not available on pfSense');
        expect(result.out).not.toContain('Unsupported FreeBSD appliance');
        expect(result.out.match(/^FAIL /gm)).toHaveLength(1);
      }
    });

    it('keeps the Codex-only pilot passing and the generic engine message for other engines', () => {
      const codex = pfsense('2.9.0-RELEASE', launcherEngineVars('codex', ['codex']));
      expect(codex.out).not.toMatch(/^FAIL /m);
      expect(codex.failed).toBe('0');
      const grok = pfsense('2.9.0-RELEASE', launcherEngineVars('grok', ['grok']));
      expect(grok.failed).toBe('1');
      expect(grok.out).toContain('Unsupported engine assignment on pfSense');
      expect(grok.out).not.toContain('Claude Code');
      const kimi = pfsense('2.9.0-RELEASE', launcherEngineVars('kimi', ['kimi']));
      expect(kimi.failed).toBe('1');
      expect(kimi.out).toContain('Unsupported engine assignment on pfSense');
      expect(kimi.out).not.toContain('Claude Code');
    });

    it('refuses Claude on generic FreeBSD without the pfSense wording', () => {
      const { bin, home } = freshDirs();
      const result = run({ os: 'FreeBSD', etcVersion: '14.1-RELEASE', engineVars: launcherEngineVars('claude'), binDir: bin, home });
      expect(result.failed).toBe('1');
      expect(result.out).toContain('| Claude Code is not available on FreeBSD');
      expect(result.out).not.toContain('Linux emulation');
      expect(result.out).not.toContain('Unsupported FreeBSD appliance');
    });
  });

  describe('macOS', () => {
    const mac = (options: Partial<Options>) => {
      const { bin, home } = freshDirs();
      return run({ os: 'Darwin', binDir: bin, home, ...options });
    };

    it('installs the arm64 build from a Rosetta shell on Apple Silicon', () => {
      expect(mac({ arch: 'x86_64', translated: '1' }).platform).toBe('darwin-arm64');
      expect(mac({ arch: 'x86_64', translated: '0' }).platform).toBe('darwin-amd64');
      expect(mac({ arch: 'x86_64' }).platform).toBe('darwin-amd64'); // Intel: no such sysctl
      expect(mac({ arch: 'arm64' }).platform).toBe('darwin-arm64');
    });

    it('recognises the Command Line Tools python3 stub without running it', () => {
      const result = mac({ stubPython: true, clt: false });
      expect(result.failed).toBe('1');
      expect(result.out).toContain('FAIL cxx preflight | install the Command Line Tools: xcode-select --install (or brew install python3) | python3 is only the Xcode Command Line Tools stub');
      expect(result.pythonRan).toBe(false);
    });

    it('accepts the system python3 once the Command Line Tools are installed', () => {
      const result = mac({ stubPython: true, clt: true });
      expect(result.out).not.toMatch(/^FAIL /m);
      expect(result.failed).toBe('0');
      expect(result.pythonRan).toBe(true);
    });

    it('reports a python3 that does not run', () => {
      const result = mac({ python: 'broken' });
      expect(result.failed).toBe('1');
      expect(result.out).toContain('| python3 does not run');
      expect(result.out).not.toContain('Command Line Tools stub');
    });

    it('leaves Linux python3 handling unchanged', () => {
      const { bin, home } = freshDirs();
      const result = run({ python: 'broken', clt: false, binDir: bin, home });
      expect(result.failed).toBe('0');
      expect(result.pythonRan).toBe(false);
      expect(result.platform).toBe('linux-amd64');
    });
  });
});
