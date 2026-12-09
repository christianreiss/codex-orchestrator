import { describe, expect, it, vi } from 'vitest';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { buildWrapperV2InstallerScript } from '../../../src/services/wrapper-transition.js';
import type { Engine } from '../../../src/util/engine.js';

function writeExecutable(path: string, body: string): void {
  writeFileSync(path, body, 'utf8');
  chmodSync(path, 0o755);
}

// Daemon launches export explicit config paths; HOME alone does not isolate them.
function fixtureEnvironment(home: string): NodeJS.ProcessEnv {
  const configRoot = join(home, '.config', 'codex-orchestrator');
  return {
    ...process.env,
    HOME: home,
    XDG_CONFIG_HOME: join(home, '.config'),
    XDG_DATA_HOME: join(home, '.local', 'share'),
    CDX_CONFIG_PATH: join(configRoot, 'cdx.json'),
    CLX_CONFIG_PATH: join(configRoot, 'clx.json'),
    CGX_CONFIG_PATH: join(configRoot, 'cgx.json'),
    CKX_CONFIG_PATH: join(configRoot, 'ckx.json'),
  };
}

function runDualInstallerFixture(
  options: {
    engines?: Engine[];
    failClaude?: boolean;
    hostnameMismatch?: boolean;
    failSchedule?: boolean;
    emptyClaudeVersion?: boolean;
    brokenNpm?: boolean;
    mismatchedClaudeMetadata?: boolean;
    legacyRegularBinaries?: boolean;
    failBinarySwap?: boolean;
    splitArtifact?: boolean;
    failSync?: boolean;
    wrapperVersion?: string;
    failNativeEntry?: boolean;
    unwritableBin?: boolean;
    /** Fake /data/manifest.json; 'readonlyBin' also leaves the existing bin dir at mode 0555. */
    truenas?: 'ok' | 'readonlyBin';
    capacityFault?: 'bytes' | 'inodes' | 'measurement' | 'recover';
    ipBindingRefusal?: { seenIp: string; family: 'ipv4' | 'ipv6' };
  } = {},
): {
  status: number | null;
  stdout: string;
  stderr: string;
  binaryDownloads: number;
  cxxExists: boolean;
  cdxLink: string | null;
  clxLink: string | null;
  cgxLink: string | null;
  ckxLink: string | null;
  configEngines: string[];
  cxxBody: string | null;
  installTemps: string[];
  wrapperInvocations: string[];
} {
  const dir = mkdtempSync(join(tmpdir(), 'wrapper-installer-run-'));
  try {
    const enabled = options.engines ?? ['codex', 'claude'];
    const wrapperVersion = options.wrapperVersion ?? '0.6.50';
    const fakeBin = join(dir, 'fake-bin');
    const installBin = join(dir, 'install-bin');
    const home = join(dir, 'home');
    mkdirSync(fakeBin);
    mkdirSync(installBin);
    mkdirSync(home);
    // A regular file where a directory is needed: mkdir fails even as root.
    writeFileSync(join(dir, 'not-a-dir'), '', 'utf8');
    writeExecutable(join(fakeBin, 'sudo'), '#!/bin/sh\nexit 1\n');
    if (options.legacyRegularBinaries) {
      writeExecutable(join(installBin, 'cdx'), '#!/bin/sh\necho legacy-cdx\n');
      writeExecutable(join(installBin, 'clx'), '#!/bin/sh\necho legacy-clx\n');
    }
    if (options.failBinarySwap) {
      writeExecutable(join(installBin, 'cxx'), '#!/bin/sh\necho preserved-old-cxx\n');
    }

    const fakeWrapper = join(dir, 'fake-wrapper');
    writeExecutable(
      fakeWrapper,
      `#!/bin/sh
printf '%s\n' "$*" >> "$WRAPPER_LOG"
case "$*" in
  "native-entry install")
    if [ "\${FAIL_NATIVE_ENTRY:-0}" = "1" ]; then echo "forced native entry failure" >&2; exit 50; fi
    exit 0
    ;;
  "cron install --minimal")
    if [ "\${FAIL_SCHEDULE:-0}" = "1" ]; then echo "permission denied writing maintenance schedule" >&2; exit 43; fi
    exit 0 ;;
  "cron run --minimal")
    if [ -n "\${CLX_CONFIG_PATH:-}" ] && [ ! -s "$CLX_CONFIG_PATH" ]; then
      echo "custom Claude config path was not populated" >&2
      exit 47
    fi
    grok_path="$HOME/.local/bin/grok"
    grok_cache="$HOME/.cgx/state/grok-bin"
    mkdir -p "$(dirname "$grok_path")" "$(dirname "$grok_cache")"
    cp "$FAKE_CLI" "$grok_path"
    chmod 755 "$grok_path"
    printf '%s\n' "$grok_path" > "$grok_cache"
    kimi_path="$HOME/.local/bin/kimi"
    kimi_cache="$HOME/.ckx/state/kimi-bin"
    mkdir -p "$(dirname "$kimi_path")" "$(dirname "$kimi_cache")"
    cp "$FAKE_CLI" "$kimi_path"
    chmod 755 "$kimi_path"
    printf '%s\n' "$kimi_path" > "$kimi_cache"
    codex_path="$HOME/.local/bin/codex"
    codex_cache="$HOME/.config/codex-orchestrator/cdx-codex-bin"
    claude_path="$HOME/.local/share/codex-orchestrator/npm/bin/claude"
    claude_cache="$HOME/.clx/state/claude-bin"
    mkdir -p "$(dirname "$codex_path")" "$(dirname "$codex_cache")" \
      "$(dirname "$claude_path")" "$(dirname "$claude_cache")"
    cp "$FAKE_CLI" "$codex_path"
    cp "$FAKE_CLI" "$claude_path"
    chmod 755 "$codex_path" "$claude_path"
    printf '%s\n' "$codex_path" > "$codex_cache"
    printf '%s\n' "$claude_path" > "$claude_cache"
    if [ "\${HOSTNAME_MISMATCH:-0}" = "1" ]; then
      printf '%s\\n' 'cdx cron: Configuration sync failed' '  Host name does not match this installation' '  This machine: "unfi"' '  Configured host: "unifi.son.je"' '  Check: hostname; hostname -f' '  If this is "unifi.son.je", correct its host name (short name "unifi"). Otherwise use an installer registered for this machine.' '  After correcting the host identity, run: cxx cron run' >&2
      exit 44
    fi
    if [ "\${FAIL_CLAUDE:-0}" = "1" ]; then
      echo "forced Claude failure" >&2
      exit 44
    fi
    exit 0
    ;;
  "--allow-concurrent-sync sync")
    if [ "\${FAIL_SYNC:-0}" = "1" ]; then echo "forced sync failure" >&2; exit 49; fi
    exit 0
    ;;
  *) echo "unexpected wrapper invocation: $name $*" >&2; exit 45 ;;
esac
`,
    );
    const wrapperLog = join(dir, 'wrapper.log');
    const wrapperSha = createHash('sha256').update(readFileSync(fakeWrapper)).digest('hex');
    const binaryUrl = options.splitArtifact
      ? `https://o.example/wrapper/v2/bin/codex/linux-amd64/v${wrapperVersion}/cdx`
      : `https://o.example/wrapper/v2/bin/cxx/linux-amd64/v${wrapperVersion}/cxx`;

    const bundle = join(dir, 'bundle.json');
    const claudeBundle = join(dir, 'claude-bundle.json');
    writeFileSync(
      bundle,
      JSON.stringify({
        payload: {
          wrapper: {
            version: wrapperVersion,
            binary_url: binaryUrl,
            binary_sha256: wrapperSha,
          },
        },
        signature: { value: 'fixture-signature' },
      }),
      'utf8',
    );
    writeFileSync(
      claudeBundle,
      JSON.stringify({
        payload: {
          wrapper: {
            version: options.mismatchedClaudeMetadata ? '0.6.49' : wrapperVersion,
            binary_url: binaryUrl,
            binary_sha256: wrapperSha,
          },
        },
        signature: { value: 'fixture-signature-claude' },
      }),
      'utf8',
    );

    const curlLog = join(dir, 'curl.log');

    writeExecutable(
      join(fakeBin, 'curl'),
      `#!/bin/sh
out=
url=
while [ "$#" -gt 0 ]; do
  case "$1" in
    -o) out=$2; shift 2 ;;
    http://*|https://*) url=$1; shift ;;
    *) shift ;;
  esac
done
case "$url" in
  */wrapper/v2/config*engine=codex*) cp "$FAKE_BUNDLE" "$out" ;;
  */wrapper/v2/config*engine=claude*) cp "$FAKE_CLAUDE_BUNDLE" "$out" ;;
  */wrapper/v2/config*engine=grok*) cp "$FAKE_BUNDLE" "$out" ;;
  */wrapper/v2/config*engine=kimi*) cp "$FAKE_BUNDLE" "$out" ;;
  */wrapper/v2/bin/cxx/*/cxx) cp "$FAKE_WRAPPER" "$out" ;;
  *) echo "unexpected curl URL: $url" >&2; exit 46 ;;
esac
printf '%s\n' "$url" >> "$CURL_LOG"
`,
    );
    writeExecutable(join(fakeBin, 'node'), '#!/bin/sh\necho v22.0.0\n');
    writeExecutable(
      join(fakeBin, 'mv'),
      '#!/bin/sh\nlast=\nfor arg do last=$arg; done\nif [ "${FAIL_CXX_SWAP:-0}" = "1" ] && [ "$last" = "$BIN_DIR/cxx" ]; then exit 48; fi\nexec "$REAL_MV" "$@"\n',
    );
    writeExecutable(
      join(fakeBin, 'npm'),
      '#!/bin/sh\nif [ "${BROKEN_NPM:-0}" = "1" ]; then exit 42; fi\necho 10.9.2\n',
    );
    const fakeCli = join(dir, 'fake-cli');
    writeExecutable(
      fakeCli,
      '#!/bin/sh\ncase "$(basename "$0")" in codex) echo "codex-cli 0.144.6" ;; claude) if [ "${EMPTY_CLAUDE_VERSION:-0}" = "1" ]; then exit 0; fi; echo "2.1.215 (Claude Code)" ;; grok) echo "grok 1.0.46 (stable)" ;; kimi) echo "2.5.3" ;; esac\n',
    );

    const installer = join(dir, 'installer.sh');
    writeFileSync(
      installer,
      buildWrapperV2InstallerScript({
        fqdn: 'fixture.example',
        apiKey: 'sk-fixture',
        baseUrl: 'https://o.example',
        engine: enabled[0]!,
        peerEngines: enabled.slice(1),
        ipBindingRefusal: options.ipBindingRefusal ?? null,
      }),
      'utf8',
    );
    const pythonHooks = join(dir, 'python-hooks');
    mkdirSync(pythonHooks);
    writeFileSync(join(pythonHooks, 'sitecustomize.py'), `
import os
original = os.statvfs
def simulated(path):
    mode = os.environ.get("CAPACITY_FAULT", "")
    if mode == "measurement":
        raise PermissionError("simulated measurement failure")
    values = list(original(path))
    if mode == "bytes":
        values[4] = 0
    if mode == "inodes":
        values[5] = 100000
        values[7] = 0
    if mode == "recover":
        marker = os.environ["SPACE_RECOVER_MARKER"]
        if not os.path.exists(marker):
            open(marker, "w").close()
            values[4] = 0
    return os.statvfs_result(values)
os.statvfs = simulated
`, 'utf8');
    const truenasManifest = join(dir, 'manifest.json');
    if (options.truenas) writeFileSync(truenasManifest, '{"version": "25.04.2"}', 'utf8');
    if (options.truenas === 'readonlyBin') chmodSync(installBin, 0o555);
    const result = spawnSync('sh', [installer], {
      encoding: 'utf8',
      env: {
        ...fixtureEnvironment(home),
        ...(options.truenas ? { TRUENAS_MANIFEST: truenasManifest } : {}),
        PYTHONPATH: pythonHooks,
        CAPACITY_FAULT: options.capacityFault ?? '',
        SPACE_RECOVER_MARKER: join(dir, 'space-recovery'),
        BIN_DIR: options.unwritableBin ? join(dir, 'not-a-dir', 'bin') : installBin,
        PATH: `${fakeBin}:/usr/bin:/bin`,
        TERM: 'dumb',
        NO_COLOR: '1',
        FAKE_BUNDLE: bundle,
        FAKE_CLAUDE_BUNDLE: claudeBundle,
        FAKE_WRAPPER: fakeWrapper,
        FAKE_CLI: fakeCli,
        WRAPPER_LOG: wrapperLog,
        CURL_LOG: curlLog,
        CLX_CONFIG_PATH: enabled.includes('claude') ? join(home, 'custom', 'clx.json') : '',
        CGX_CONFIG_PATH: enabled.includes('grok') ? join(home, 'custom', 'cgx.json') : '',
        CKX_CONFIG_PATH: enabled.includes('kimi') ? join(home, 'custom', 'ckx.json') : '',
        FAIL_CLAUDE: options.failClaude ? '1' : '0',
        HOSTNAME_MISMATCH: options.hostnameMismatch ? '1' : '0',
        FAIL_SCHEDULE: options.failSchedule ? '1' : '0',
        EMPTY_CLAUDE_VERSION: options.emptyClaudeVersion ? '1' : '0',
        BROKEN_NPM: options.brokenNpm ? '1' : '0',
        FAIL_CXX_SWAP: options.failBinarySwap ? '1' : '0',
        FAIL_SYNC: options.failSync ? '1' : '0',
        FAIL_NATIVE_ENTRY: options.failNativeEntry ? '1' : '0',
        REAL_MV: execFileSync('sh', ['-c', 'command -v mv'], { encoding: 'utf8' }).trim(),
      },
    });
    if (options.truenas === 'readonlyBin') chmodSync(installBin, 0o755);
    const curlUrls = existsSync(curlLog)
      ? readFileSync(curlLog, 'utf8').split('\n').filter(Boolean)
      : [];
    const linkTarget = (name: string): string | null => {
      try {
        return readlinkSync(join(installBin, name));
      } catch {
        return null;
      }
    };
    return {
      ...result,
      binaryDownloads: curlUrls.filter((url) => url.includes('/wrapper/v2/bin/cxx/')).length,
      cxxExists: existsSync(join(installBin, 'cxx')),
      cdxLink: linkTarget('cdx'),
      clxLink: linkTarget('clx'),
      cgxLink: linkTarget('cgx'),
      ckxLink: linkTarget('ckx'),
      configEngines: curlUrls.filter(url => url.includes('/wrapper/v2/config')).map(url => new URL(url).searchParams.get('engine')!),
      cxxBody: existsSync(join(installBin, 'cxx'))
        ? readFileSync(join(installBin, 'cxx'), 'utf8')
        : null,
      installTemps: readdirSync(installBin).filter((entry) => entry.includes('.cxx-install.')),
      wrapperInvocations: existsSync(wrapperLog)
        ? readFileSync(wrapperLog, 'utf8').split('\n').filter(Boolean)
        : [],
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe('wrapper transition helpers', () => {
  it.each(['0.6.50', '0.9.23'])('keeps native entry installation compatible with wrapper %s', (wrapperVersion) => {
    const result = runDualInstallerFixture({ wrapperVersion });
    expect(result.status, result.stderr).toBe(0);
    expect(result.wrapperInvocations).not.toContain('native-entry install');
    expect(result.stdout).not.toContain('managed starts prepared');
  });

  it('prepares native commands once with a supported wrapper for all three engines', () => {
    const result = runDualInstallerFixture({ wrapperVersion: '0.9.24', engines: ['codex', 'claude', 'grok', 'kimi'] });
    expect(result.status, result.stderr).toBe(0);
    expect(result.wrapperInvocations.filter(command => command === 'native-entry install')).toHaveLength(1);
    expect(result.stdout).toContain('managed starts prepared');
    expect(result.stdout).toContain('Open a new shell');
    expect(result.stdout).toContain('READY');
  });

  it('reports an incomplete installation when supported native command integration fails', () => {
    const result = runDualInstallerFixture({ wrapperVersion: '0.9.24', failNativeEntry: true });
    expect(result.status).toBe(1);
    expect(result.wrapperInvocations.filter(command => command === 'native-entry install')).toHaveLength(1);
    expect(result.stdout + result.stderr).toContain('integration not prepared');
    expect(result.stdout + result.stderr).toContain('INCOMPLETE');
    expect(result.stdout).not.toContain('installed successfully');
  });

  it.each<Engine[]>([['codex'], ['claude'], ['grok'], ['codex', 'claude'], ['codex', 'grok'], ['claude', 'grok'], ['codex', 'claude', 'grok', 'kimi']])('installs and syncs exactly the selected engine combination %j', (...engines) => {
    const result = runDualInstallerFixture({ engines });
    expect(result.status, result.stderr).toBe(0);
    expect(result.binaryDownloads).toBe(1);
    expect(result.configEngines).toEqual(engines);
    for (const engine of ['codex', 'claude', 'grok', 'kimi'] as const) {
      expect(result[({ codex: 'cdxLink', claude: 'clxLink', grok: 'cgxLink', kimi: 'ckxLink' } as const)[engine]]).toBe(engines.includes(engine) ? 'cxx' : null);
    }
    expect(result.wrapperInvocations.filter(command => command.includes('sync'))).toHaveLength(engines.length);
  });

  it('installer fixture preserves inherited host config files', () => {
    const external = mkdtempSync(join(tmpdir(), 'wrapper-host-canaries-'));
    const canaries: string[] = [];
    try {
      const xdg = join(external, 'xdg');
      vi.stubEnv('XDG_CONFIG_HOME', xdg);
      for (const name of ['cdx', 'clx', 'cgx']) {
        const override = join(external, 'overrides', name + '.json');
        vi.stubEnv(name.toUpperCase() + '_CONFIG_PATH', override);
        for (const path of [override, join(xdg, 'codex-orchestrator', name + '.json')]) {
          mkdirSync(dirname(path), { recursive: true });
          for (const suffix of ['', '.sig']) {
            const file = path + suffix;
            writeFileSync(file, 'preserve-host-config', { mode: 0o600 });
            canaries.push(file);
          }
        }
      }
      const result = runDualInstallerFixture({ engines: ['codex', 'claude', 'grok', 'kimi'] });
      for (const file of canaries) expect(readFileSync(file, 'utf8'), file).toBe('preserve-host-config');
      expect(result.status, result.stderr).toBe(0);
    } finally {
      vi.unstubAllEnvs();
      rmSync(external, { recursive: true, force: true });
    }
  });

  it('installer reports a conflicting resolved wrapper path without unconditional shell noise', () => {
    const out = buildWrapperV2InstallerScript({
      fqdn: 'h.example',
      apiKey: 'sk-codex-test',
      baseUrl: 'https://o.example/',
      engine: 'codex',
    });
    expect(out).toContain('command -v cdx');
    expect(out).toContain('ui_warn "cdx" "PATH" "$ORIGINAL_CODEX_BIN" "expected $BIN_ROOT/cdx"');
    expect(out).toContain('Refresh the parent shell: hash -r; or run directly: $BIN_ROOT/cdx run');
    expect(out).not.toContain('If your shell cached an older $NAME');
  });

  it('installer defaults to system-wide /usr/local/bin with sudo support', () => {
    const out = buildWrapperV2InstallerScript({
      fqdn: 'h.example',
      apiKey: 'sk-codex-test',
      baseUrl: 'https://o.example/',
      engine: 'codex',
    });
    expect(out).toContain('BIN_DIR=${BIN_DIR:-/usr/local/bin}');
    expect(out).toContain('PARENT_PATH=${PATH:-}');
    expect(out).toContain('PATH="$BIN_ROOT:${PATH:-}"');
    expect(out).toContain('sudo mkdir -p "$BIN_ROOT"');
    expect(out).toContain('sudo install -m 755 "$src" "$INSTALL_BIN_TMP"');
    expect(out).toContain('sudo mv -f "$INSTALL_BIN_TMP" "$dst"');
    expect(out).toContain('Cannot install $NAME into $BIN_ROOT');
    expect(out).not.toContain('BIN_DIR=${BIN_DIR:-$HOME/.local/bin}');
  });

  it('preflights python3, curl and a writable bin root before the header card', () => {
    const out = buildWrapperV2InstallerScript({
      fqdn: 'h.example',
      apiKey: 'sk-codex-test',
      baseUrl: 'https://o.example/',
      engine: 'codex',
    });
    expect(out).toContain('command -v python3');
    expect(out).toContain('"python3 is required"');
    expect(out).toContain('command -v curl');
    expect(out).toContain('"curl is required"');
    expect(out).toContain('if ! ensure_bin_root; then');
    const call = out.indexOf('\npreflight\n');
    expect(call).toBeGreaterThan(-1);
    expect(call).toBeLessThan(out.indexOf('\nui_header\n'));
  });

  it('stops on one preflight line with a fix when the bin root is not writable', () => {
    const result = runDualInstallerFixture({ unwritableBin: true });
    const output = result.stdout + result.stderr;
    expect(result.status).toBe(1);
    expect(output).toContain('cxx preflight: ');
    expect(output).toContain('is not writable and sudo -n is unavailable');
    expect(output).toContain('Cannot install cdx into');
    expect(output).not.toContain('HOST SETUP');
    expect(result.wrapperInvocations).toEqual([]);
  });

  it('runs the real installer through the TrueNAS SCALE preflight to READY and prints the upgrade notice', () => {
    const result = runDualInstallerFixture({ truenas: 'ok' });
    const output = result.stdout + result.stderr;
    expect(result.status).toBe(0);
    expect(output).toContain('READY');
    expect(output).toContain('TrueNAS upgrade');
    expect(output).toContain('cxx cron install');
    expect(output).not.toContain('.cxx-probe');
    expect(result.installTemps).toEqual([]);
  });

  it.skipIf(process.getuid?.() === 0)('stops the real installer on a TrueNAS SCALE read-only bin dir that already exists', () => {
    // mkdir -p succeeds on the existing directory; only the write test notices.
    const result = runDualInstallerFixture({ truenas: 'readonlyBin' });
    const output = result.stdout + result.stderr;
    expect(result.status).toBe(1);
    expect(output).toContain('is read-only or not writable on TrueNAS SCALE');
    expect(output).toContain('BIN_DIR=/root/.local/bin');
    expect(output).not.toContain('HOST SETUP');
    expect(result.wrapperInvocations).toEqual([]);
  });

  it('installer atomically replaces a canonical path symlink without a removal gap', () => {
    const out = buildWrapperV2InstallerScript({
      fqdn: 'h.example',
      apiKey: 'sk-codex-test',
      baseUrl: 'https://o.example/',
      engine: 'codex',
    });
    expect(out).toContain('INSTALL_BIN_TMP="$dst.cxx-install.$$"');
    expect(out).toContain('if [ -x "$TARGET_BIN" ] && [ ! -L "$TARGET_BIN" ]; then');
    expect(out).not.toContain('sudo rm -f "$dst"');
    expect(out).toContain('ln -s cxx "$ALIAS_TMP"');
    expect(out).toContain('mv -f "$ALIAS_TMP" "$ALIAS_PATH"');
    expect(out).not.toContain('rm -f "$ALIAS_PATH"\n    mv -f "$ALIAS_TMP"');
  });

  it('installer skips relic cleanup when standard paths resolve to the same file', () => {
    const out = buildWrapperV2InstallerScript({
      fqdn: 'h.example',
      apiKey: 'sk-codex-test',
      baseUrl: 'https://o.example/',
      engine: 'codex',
    });
    expect(out).toContain('same_path()');
    expect(out).toContain('os.path.samefile(sys.argv[1], sys.argv[2])');
    expect(out).toContain('same_path "$relic" "$TARGET_BIN"');
  });

  it('installer removes known per-user and global stale wrapper relics', () => {
    const out = buildWrapperV2InstallerScript({
      fqdn: 'h.example',
      apiKey: 'sk-codex-test',
      baseUrl: 'https://o.example/',
      engine: 'codex',
    });
    expect(out).toContain('cleanup_known_relics()');
    expect(out).toContain('"$HOME/.local/bin/cdx" "/usr/local/sbin/cdx"');
    expect(out).toContain('ui_ok "cxx" "relic" "$relic" "removed $label wrapper"');
    expect(out).toContain('sudo rm -f "$relic"');
    expect(out).toContain('Remove it with: sudo rm -f $relic');
  });

  it('renders the cxx notice grammar and header card on a rich terminal', () => {
    const script = buildWrapperV2InstallerScript({
      fqdn: 'h.example',
      apiKey: 'sk-codex-test',
      baseUrl: 'https://o.example/',
      engine: 'codex',
      peerEngines: ['claude'],
    });
    const start = script.indexOf('UI_RESET=\n');
    const end = script.indexOf('\ncleanup() {');
    expect(start).toBeGreaterThan(0);
    expect(end).toBeGreaterThan(start);
    const dir = mkdtempSync(join(tmpdir(), 'wrapper-installer-ui-'));
    try {
      const helpers = join(dir, 'ui.sh');
      writeFileSync(
        helpers,
        [
          'set -eu',
          'HAS_CODEX=1 HAS_CLAUDE=1 HAS_GROK=0 HAS_KIMI=0 HOST_LABEL=h.example BIN_DIR=/usr/local/bin BIN_ROOT=/usr/local/bin STEP_LOG=',
          "INSTALL_LABEL='Codex + Claude'",
          'UI_TTY=1 UI_UTF8=1',
          script.slice(start, end),
          'ui_header',
          'ui_progress cxx wrapper "" "installing…"',
          'ui_ok cdx codex 1.0.0 ready',
          'ui_warn cxx "background worker" "" "service unavailable"',
          'ui_fail clx claude "" "version check failed" 2>&1',
          'ui_result_ok READY "Codex + Claude installed successfully"',
          'ui_hint_cmd clx doctor "Verify Claude setup"',
        ].join('\n'),
        'utf8',
      );
      const render = (env: Record<string, string>) => {
        const { COLORTERM: _c, NO_COLOR: _n, ...base } = process.env;
        return execFileSync('sh', [helpers], { encoding: 'utf8', env: { ...base, ...env } });
      };

      const truecolor = render({ COLORTERM: 'truecolor', TERM: 'xterm-256color' });
      expect(truecolor).toContain('\x1b[38;2;255;138;61m\x1b[1mcdx');
      expect(truecolor).toContain('\x1b[38;2;167;139;250m\x1b[1mclx');
      expect(truecolor).toContain('\x1b[38;2;255;138;61m╭───');
      expect(truecolor).toContain('─╮\x1b[0m\n');
      expect(truecolor).toContain('CODEX ORCHESTRATOR');
      for (const glyph of ['›', '✓', '▲', '✗', '✓ READY']) expect(truecolor).toContain(glyph);
      // eslint-disable-next-line no-control-regex -- stripping SGR escapes is the point
      const plainText = truecolor.replace(/\x1b\[[0-9;]*m/g, '');
      // Topic padded to 7; the detail hangs under the message column.
      expect(plainText).toContain('› cxx wrapper installing…\n');
      expect(plainText).toContain('✓ cdx codex   ready\n              1.0.0\n');
      expect(plainText).toContain('▲ cxx background worker service unavailable\n');
      // Every card row spans the same visible width.
      const widths = truecolor
        // eslint-disable-next-line no-control-regex -- stripping SGR escapes is the point
        .replace(/\x1b\[[0-9;]*m/g, '')
        .split('\n')
        .filter((line) => /^[╭│╰]/.test(line))
        .map((line) => [...line].length);
      expect(widths.length).toBe(7);
      expect(new Set(widths).size).toBe(1);

      expect(render({ TERM: 'xterm-256color' })).toContain('\x1b[38;5;209m\x1b[1mcdx');
      expect(render({ TERM: 'xterm' })).toContain('\x1b[33m\x1b[1mcdx');
      expect(render({ TERM: 'xterm', NO_COLOR: '1' })).not.toContain('\x1b');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('draws Grok in its own colour and keeps the card aligned for every engine mix', () => {
    const script = buildWrapperV2InstallerScript({
      fqdn: 'h.example',
      apiKey: 'sk-cgx-test',
      baseUrl: 'https://o.example/',
      engine: 'grok',
    });
    const start = script.indexOf('UI_RESET=\n');
    const end = script.indexOf('\ncleanup() {');
    const dir = mkdtempSync(join(tmpdir(), 'wrapper-installer-grok-'));
    try {
      const render = (flags: string, label: string) => {
        const helpers = join(dir, `ui-${label.length}.sh`);
        writeFileSync(
          helpers,
          [
            'set -eu',
            `${flags} HAS_KIMI=0 HOST_LABEL=h.example BIN_DIR=/usr/local/bin BIN_ROOT=/usr/local/bin STEP_LOG=`,
            `INSTALL_LABEL='${label}'`,
            'UI_TTY=1 UI_UTF8=1',
            // The accent is chosen at script top level, after the palette.
            script.slice(start, end),
            'ui_header',
            'ui_ok cgx grok 1.0.46 ready',
          ].join('\n'),
          'utf8',
        );
        const { COLORTERM: _c, NO_COLOR: _n, ...base } = process.env;
        return execFileSync('sh', [helpers], { encoding: 'utf8', env: { ...base, COLORTERM: 'truecolor', TERM: 'xterm-256color' } });
      };
      const only = render('HAS_CODEX=0 HAS_CLAUDE=0 HAS_GROK=1', 'Grok');
      expect(only).toContain('\x1b[38;2;52;211;153m\x1b[1mcgx');
      expect(only).toContain('\x1b[38;2;52;211;153m╭───');
      for (const [flags, label] of [
        ['HAS_CODEX=0 HAS_CLAUDE=0 HAS_GROK=1', 'Grok'],
        ['HAS_CODEX=1 HAS_CLAUDE=1 HAS_GROK=1', 'Codex + Claude + Grok'],
      ] as const) {
        // eslint-disable-next-line no-control-regex -- stripping SGR escapes is the point
        const plain = render(flags, label).replace(/\x1b\[[0-9;]*m/g, '');
        expect(plain).toContain(`engines  ${label}`);
        const widths = plain.split('\n').filter((line) => /^[╭│╰]/.test(line)).map((line) => [...line].length);
        expect(new Set(widths).size).toBe(1);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('folds notice glyphs to ASCII on a terminal without UTF-8', () => {
    const script = buildWrapperV2InstallerScript({
      fqdn: 'h.example',
      apiKey: 'sk-codex-test',
      baseUrl: 'https://o.example/',
      engine: 'codex',
    });
    const start = script.indexOf('UI_RESET=\n');
    const end = script.indexOf('\ncleanup() {');
    const dir = mkdtempSync(join(tmpdir(), 'wrapper-installer-ascii-'));
    try {
      const helpers = join(dir, 'ui.sh');
      writeFileSync(
        helpers,
        [
          'set -eu',
          'HAS_CODEX=1 HAS_CLAUDE=0 HAS_GROK=0 HAS_KIMI=0 HOST_LABEL=h.example BIN_DIR=/usr/local/bin BIN_ROOT=/usr/local/bin STEP_LOG=',
          "INSTALL_LABEL='Codex'",
          'UI_TTY=1 UI_UTF8=0',
          script.slice(start, end),
          'ui_progress cxx wrapper "" "installing…"',
          'ui_ok cdx codex 1.0.0 ready',
          'ui_warn cdx sync "retry: cdx sync" "did not finish"',
          'ui_fail cxx preflight "" "curl is required" 2>&1',
        ].join('\n'),
        'utf8',
      );
      const { COLORTERM: _c, ...base } = process.env;
      const out = execFileSync('sh', [helpers], {
        encoding: 'utf8',
        env: { ...base, TERM: 'xterm', NO_COLOR: '1' },
      });
      expect(out).toBe(
        [
          '> cxx wrapper installing...',
          '+ cdx codex   ready',
          '              1.0.0',
          '! cdx sync    did not finish',
          '              retry: cdx sync',
          'x cxx preflight curl is required',
          '',
        ].join('\n'),
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('emits valid POSIX shell for Codex-only, Claude-only, and dual installers', () => {
    const dir = mkdtempSync(join(tmpdir(), 'wrapper-installers-'));
    try {
      const cases = [
        { engine: 'codex' as const, peerEngines: [] },
        { engine: 'claude' as const, peerEngines: [] },
        { engine: 'codex' as const, peerEngines: ['claude' as const] },
      ];
      for (const [index, options] of cases.entries()) {
        const file = join(dir, `installer-${index}.sh`);
        writeFileSync(
          file,
          buildWrapperV2InstallerScript({
            fqdn: 'h.example',
            apiKey: 'sk-codex-test',
            baseUrl: 'https://o.example/',
            ...options,
          }),
          'utf8',
        );
        execFileSync('sh', ['-n', file]);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('preflights Claude for both primary and peer installs without distro npm by default', () => {
    const claude = buildWrapperV2InstallerScript({
      fqdn: 'h.example',
      apiKey: 'sk-claude-test',
      baseUrl: 'https://o.example/',
      engine: 'claude',
    });
    const both = buildWrapperV2InstallerScript({
      fqdn: 'h.example',
      apiKey: 'sk-codex-test',
      baseUrl: 'https://o.example/',
      engine: 'codex',
      peerEngines: ['claude'],
    });
    for (const out of [claude, both]) {
      expect(out).toContain('NEEDS_CLAUDE=1');
      expect(out).toContain('ensure_claude_prerequisites');
      expect(out).toContain('npm@10.9.2');
      expect(out).toContain('install_corepack_npm');
      expect(out).toContain('install_os_component npm');
      // Node.js/npm are best-effort: without them cxx installs the native CLI.
      expect(out).toContain('ensure_claude_prerequisites || true');
      expect(out).not.toMatch(/ensure_claude_prerequisites; then\s+exit 1/);
    }
    expect(
      buildWrapperV2InstallerScript({
        fqdn: 'h.example',
        apiKey: 'sk-codex-test',
        baseUrl: 'https://o.example/',
        engine: 'codex',
      }),
    ).toContain('NEEDS_CLAUDE=0');
  });

  it('uses one host-wide minimal bootstrap and gates the final result', () => {
    const out = buildWrapperV2InstallerScript({
      fqdn: 'h.example',
      apiKey: 'sk-codex-test',
      baseUrl: 'https://o.example/',
      engine: 'codex',
      peerEngines: ['claude'],
    });
    expect(out).toContain('"$TARGET_BIN" cron install --minimal');
    expect(out).toContain('"$TARGET_BIN" cron run --minimal');
    expect(out).not.toContain('CODEX_ORCH_PEER_SPAWN=1');
    expect(out).toContain('ui_result_ok "READY"');
    expect(out).toContain('ui_result_fail "INCOMPLETE"');
    expect(out).toContain('INSTALL_FAILED=1');
    expect(out).toContain('Retry maintenance schedule: $RETRY_NAME cron install');
    expect(out).toContain('After fixing the cause above, retry maintenance: cxx cron run');
    expect(out).not.toContain('if [ "$INSTALL_FAILED" = "0" ]; then install_background_worker; fi');
    expect(out).toContain('"$@" --allow-concurrent-sync sync </dev/null');
    expect(out).toContain('set -- timeout 60 "$BIN_ROOT/$SYNC_NAME"');
    expect(out).toContain('CLAUDE_CONFIG_PATH=${CLX_CONFIG_PATH:-');
    expect(out).toContain('enabled wrapper configs disagree on cxx version/SHA');
    expect(out).not.toContain('pacman -Sy');
    expect(out).not.toContain('"$TARGET_BIN" status');
    expect(out).not.toContain('Done. Try:');
    expect(out).not.toContain('Re-run the installer');
  });

  it('runs a dual installer once per component and prints READY only after full success', () => {
    const result = runDualInstallerFixture();
    const output = result.stdout + result.stderr;
    expect(result.status).toBe(0);
    expect(output).toContain('READY | Codex + Claude installed successfully');
    expect(output.match(/^cxx wrapper: ready$/gm)).toHaveLength(1);
    expect(output).toContain('cxx wrapper: ready\n  0.6.50\n');
    // `cxx cron run` installs the worker service itself; no second install.
    expect(output).not.toContain('background worker');
    expect(output).not.toContain('agent relay');
    expect(output.match(/^cdx codex: available$/gm)).toHaveLength(1);
    expect(output.match(/^clx claude: available$/gm)).toHaveLength(1);
    expect(output).toContain('cdx sync: credentials synced');
    expect(output).toContain('clx sync: credentials synced');
    expect(result.binaryDownloads).toBe(1);
    expect(result.cxxExists).toBe(true);
    expect(result.cdxLink).toBe('cxx');
    expect(result.clxLink).toBe('cxx');
    expect(result.wrapperInvocations).toEqual([
      'cron install --minimal',
      'cron run --minimal',
      '--allow-concurrent-sync sync',
      '--allow-concurrent-sync sync',
    ]);
    expect(output).toContain('cxx PATH: not active in the parent shell');
    expect(output).toContain('Before running: export PATH=');
    expect(output).not.toContain('ATTENTION');
    expect(output).not.toMatch(/[\u0080-\uffff]/);
    expect(output).not.toContain('\x1b');
  });

  it.each(['bytes', 'inodes'] as const)('stops bootstrap before download for insufficient %s and preserves the old wrapper', (capacityFault) => {
    const result = runDualInstallerFixture({ capacityFault, failBinarySwap: true });
    const output = result.stdout + result.stderr;
    expect(result.status).not.toBe(0);
    expect(output).toContain('insufficient space');
    expect(output).toContain('cleanup attempted; no eligible owned bootstrap artifacts');
    expect(result.binaryDownloads).toBe(0);
    expect(result.wrapperInvocations).toEqual([]);
    expect(result.cxxBody).toContain('preserved-old-cxx');
    expect(output).not.toContain('READY |');
  });

  it('fails closed when the filesystem cannot be measured', () => {
    const result = runDualInstallerFixture({ capacityFault: 'measurement' });
    const output = result.stdout + result.stderr;
    expect(result.status).not.toBe(0);
    expect(output).toContain('cannot measure install space');
    expect(output).not.toContain('cleanup attempted');
    expect(result.binaryDownloads).toBe(0);
  });

  it('rechecks capacity after the cleanup attempt before proceeding', () => {
    const result = runDualInstallerFixture({ capacityFault: 'recover' });
    expect(result.status).toBe(0);
    expect(result.stderr).toContain('cleanup attempted');
    expect(result.binaryDownloads).toBe(1);
  });

  it('keeps READY when the credential sync fails and names the retry', () => {
    const result = runDualInstallerFixture({ failSync: true });
    const output = result.stdout + result.stderr;
    expect(result.status).toBe(0);
    expect(output).toContain('READY | Codex + Claude installed successfully');
    expect(output).toContain('cdx sync: credential sync did not finish; run the retry command to check its outcome\n  retry: cdx sync\n');
    expect(output).toContain('clx sync: credential sync did not finish');
    expect(output).not.toContain('INCOMPLETE');
  });

  it('names the refused claiming address and both remedies under READY and INCOMPLETE', () => {
    const refusal = { seenIp: '84.246.124.60', family: 'ipv4' as const };
    for (const result of [
      runDualInstallerFixture({ failSync: true, ipBindingRefusal: refusal }),
      runDualInstallerFixture({ failClaude: true, ipBindingRefusal: refusal }),
    ]) {
      const output = result.stdout + result.stderr;
      const notice = 'cxx IP binding: this host\'s IP binding refused 84.246.124.60 when this installer was claimed\n  The Orchestrator saw this installer claimed from 84.246.124.60 (IPv4), which is not the address bound to this host\'s registration.\n';
      // Once after the header, once with the final result.
      expect(output.split(notice)).toHaveLength(3);
      expect(output).toContain('If the host moved, use Release IP binding; the next request binds the new address.');
      expect(output).toContain('allow roaming IPs (Allow IP changes) instead.');
      expect(output.indexOf(notice)).toBeLessThan(output.indexOf('config'));
    }
  });

  it('leaves the installer unchanged without a refusal or with an address that is not an IP', () => {
    const base = { fqdn: 'fixture.example', apiKey: 'sk-fixture', baseUrl: 'https://o.example', engine: 'codex' as const };
    const plain = buildWrapperV2InstallerScript(base);
    expect(buildWrapperV2InstallerScript({ ...base, ipBindingRefusal: null })).toBe(plain);
    expect(buildWrapperV2InstallerScript({ ...base, ipBindingRefusal: { seenIp: "1.2.3.4'; rm -rf /", family: 'ipv4' } })).toBe(plain);
    expect(plain).not.toContain('ip_binding_notice');
    const v6 = buildWrapperV2InstallerScript({ ...base, ipBindingRefusal: { seenIp: '2001:db8::5', family: 'ipv6' } });
    expect(v6).toContain("IP_BINDING_SEEN_IP='2001:db8::5'\nIP_BINDING_SEEN_FAMILY=IPv6\n");
    // The host-spawn completion hook replaces this exact anchor (routes/install).
    expect(v6.split('  exit 0\nfi\n\nui_result_fail')).toHaveLength(2);
  });

  it('returns non-zero and prints INCOMPLETE when one peer engine fails', () => {
    const result = runDualInstallerFixture({ failClaude: true });
    const output = result.stdout + result.stderr;
    expect(result.status).not.toBe(0);
    expect(output).toContain('forced Claude failure');
    expect(output).toContain('cxx engine maintenance: did not finish; see the cause below');
    expect(output).not.toContain('clx claude: ready');
    expect(output).toContain('INCOMPLETE | One or more requested components failed');
    expect(output).toContain('Before running: export PATH=');
    expect(output).not.toContain('READY |');
    expect(output).not.toContain('Done.');
  });

  it('fails before installing cxx when enabled config version/SHA metadata diverges', () => {
    const result = runDualInstallerFixture({ mismatchedClaudeMetadata: true });
    const output = result.stdout + result.stderr;
    expect(result.status).toBe(1);
    expect(output).toContain('enabled wrapper configs disagree on cxx version/SHA');
    expect(result.binaryDownloads).toBe(0);
    expect(result.cxxExists).toBe(false);
    expect(result.cdxLink).toBeNull();
    expect(result.clxLink).toBeNull();
    expect(output).not.toContain('READY |');
  });

  it('rejects split artifacts before download or alias mutation', () => {
    const result = runDualInstallerFixture({ splitArtifact: true });
    const output = result.stdout + result.stderr;
    expect(result.status).toBe(1);
    expect(output).toContain('does not identify a canonical cxx artifact');
    expect(result.binaryDownloads).toBe(0);
    expect(result.cxxExists).toBe(false);
    expect(result.cdxLink).toBeNull();
    expect(result.clxLink).toBeNull();
  });

  it('distinguishes installed CLIs from a failed hostname check during configuration sync', () => {
    const result = runDualInstallerFixture({ hostnameMismatch: true });
    const output = result.stdout + result.stderr;
    expect(result.status).not.toBe(0);
    expect(output).toContain('cxx engine maintenance: did not finish; see the cause below');
    expect(output).not.toContain('engine CLIs update failed');
    expect(output).toContain('cdx codex: available');
    expect(output).toContain('clx claude: available');
    expect(output).toMatch(/\n\s+This machine: "unfi"/);
    expect(output).toContain('Configured host: "unifi.son.je"');
    expect(output).toContain('After correcting the host identity, run: cxx cron run');
    expect(output.match(/This machine: "unfi"/g)).toHaveLength(1);
    expect(output).not.toContain('Retry maintenance schedule:');
    expect(output).not.toContain('mint a fresh single-use installer');
  });

  it('only recommends reinstalling the schedule when scheduling actually failed', () => {
    const result = runDualInstallerFixture({ failSchedule: true });
    const output = result.stdout + result.stderr;
    expect(result.status).not.toBe(0);
    expect(output).toContain('Retry maintenance schedule: cdx cron install');
    expect(output).not.toContain('retry maintenance: cxx cron run');
    expect(output).toContain('cxx engine maintenance: completed');
  });

  it('migrates legacy regular wrapper binaries to enabled relative aliases', () => {
    const result = runDualInstallerFixture({ legacyRegularBinaries: true });
    expect(result.status).toBe(0);
    expect(result.cxxExists).toBe(true);
    expect(result.cdxLink).toBe('cxx');
    expect(result.clxLink).toBe('cxx');
  });

  it('keeps the previous cxx intact when the staged binary swap fails', () => {
    const result = runDualInstallerFixture({ failBinarySwap: true });
    expect(result.status).not.toBe(0);
    expect(result.cxxBody).toContain('preserved-old-cxx');
    expect(result.installTemps).toEqual([]);
    expect(result.cdxLink).toBeNull();
    expect(result.clxLink).toBeNull();
  });

  it('warns about broken npm and leaves the Claude CLI to the native install', () => {
    const result = runDualInstallerFixture({ brokenNpm: true });
    const output = result.stdout + result.stderr;
    expect(result.status).toBe(0);
    expect(output).toContain('Node.js/npm version check failed; using the native Claude CLI');
    expect(output).toContain('READY |');
  });

  it('does not mark a CLI ready when its version probe is empty', () => {
    const result = runDualInstallerFixture({ emptyClaudeVersion: true });
    const output = result.stdout + result.stderr;
    expect(result.status).toBe(1);
    expect(output).toContain('clx claude: version check failed');
    expect(output).toContain('INCOMPLETE | One or more requested components failed');
    expect(output).not.toContain('READY |');
  });
});
