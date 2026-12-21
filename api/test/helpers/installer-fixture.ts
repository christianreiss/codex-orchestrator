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
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { buildWrapperV2InstallerScript } from '../../src/services/wrapper-transition.js';
import type { Engine } from '../../src/util/engine.js';

/** What one run of the installer produced. */
export interface FixtureRun {
  status: number | null;
  stdout: string;
  stderr: string;
}

/**
 * The installer fixture shared by the installer suites: a fake curl, fake
 * cxx and fake engine CLIs on PATH, the generated installer run once in a
 * throwaway HOME. The default run is the plain (pipe, TERM=dumb) rendering.
 */

export function writeExecutable(path: string, body: string): void {
  writeFileSync(path, body, 'utf8');
  chmodSync(path, 0o755);
}

// Daemon launches export explicit config paths; HOME alone does not isolate them.
export function fixtureEnvironment(home: string): NodeJS.ProcessEnv {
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

export function runDualInstallerFixture(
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
    /** Signed configs list these engines in host.fleet_disabled_engines; a suspended codex gets no CLI from cron run. */
    fleetDisabled?: Engine[];
    unwritableBin?: boolean;
    /** Fake /data/manifest.json; 'readonlyBin' also leaves the existing bin dir at mode 0555. */
    truenas?: 'ok' | 'readonlyBin';
    capacityFault?: 'bytes' | 'inodes' | 'measurement' | 'recover';
    ipBindingRefusal?: { seenIp: string; family: 'ipv4' | 'ipv6' };
    /** Adjusts the run environment (the default is the plain rendering: TERM=dumb, NO_COLOR=1). */
    env?: (env: NodeJS.ProcessEnv) => NodeJS.ProcessEnv;
    /** Runs the generated installer; the default is `sh installer` with spawnSync. */
    runner?: (installer: string, env: NodeJS.ProcessEnv, dir: string) => FixtureRun;
  } = {},
): FixtureRun & {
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
    if [ -n "\${CRON_PIDFILE:-}" ]; then printf '%s\\n' "$$" > "$CRON_PIDFILE"; fi
    if [ -n "\${CRON_SLEEP:-}" ]; then sleep "$CRON_SLEEP"; fi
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
    if [ "\${SUSPEND_CODEX:-0}" != "1" ]; then
      cp "$FAKE_CLI" "$codex_path"
      chmod 755 "$codex_path"
      printf '%s\n' "$codex_path" > "$codex_cache"
    fi
    cp "$FAKE_CLI" "$claude_path"
    chmod 755 "$claude_path"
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
          ...(options.fleetDisabled ? { host: { fleet_disabled_engines: options.fleetDisabled } } : {}),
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
          ...(options.fleetDisabled ? { host: { fleet_disabled_engines: options.fleetDisabled } } : {}),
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
    const runEnv: NodeJS.ProcessEnv = {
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
      SUSPEND_CODEX: options.fleetDisabled?.includes('codex') ? '1' : '0',
      REAL_MV: execFileSync('sh', ['-c', 'command -v mv'], { encoding: 'utf8' }).trim(),
    };
    const env = options.env ? options.env(runEnv) : runEnv;
    const result = options.runner
      ? options.runner(installer, env, dir)
      : spawnSync('sh', [installer], { encoding: 'utf8', env });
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
