import { describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { buildWrapperV2InstallerScript } from '../../../src/services/wrapper-transition.js';
import { runDualInstallerFixture } from '../../helpers/installer-fixture.js';
import type { Engine } from '../../../src/util/engine.js';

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
    expect(out).toContain('ui_path_conflict cdx "$ORIGINAL_CODEX_BIN"');
    expect(out).toContain('ui_warn "$1" "PATH" "$2" "expected $BIN_ROOT/$1"');
    expect(out).toContain('Refresh the parent shell: hash -r; or run directly: $BIN_ROOT/$1 run');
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

  // The notice helpers, cut out of the served script after the terminal
  // detection, so a test can say which terminal it is. stty and tput are
  // shadowed: a test run from a desk would otherwise see the developer's
  // terminal through /dev/tty, and the size decides between lines and card.
  const uiHelpers = (script: string): string => {
    const start = script.indexOf('UI_PARENT_PID=$$\n');
    const end = script.indexOf('\ncleanup() {');
    expect(start).toBeGreaterThan(0);
    expect(end).toBeGreaterThan(start);
    return ['stty() { return 1; }', 'tput() { echo 80; }', script.slice(start, end)].join('\n');
  };

  it('renders the cxx notice grammar and header card on a rich terminal', () => {
    const script = buildWrapperV2InstallerScript({
      fqdn: 'h.example',
      apiKey: 'sk-codex-test',
      baseUrl: 'https://o.example/',
      engine: 'codex',
      peerEngines: ['claude'],
    });
    const dir = mkdtempSync(join(tmpdir(), 'wrapper-installer-ui-'));
    try {
      const helpers = join(dir, 'ui.sh');
      writeFileSync(
        helpers,
        [
          'set -eu',
          'HAS_CODEX=1 HAS_CLAUDE=1 NEEDS_CLAUDE=1 HAS_GROK=0 HAS_KIMI=0 HOST_LABEL=h.example BIN_DIR=/usr/local/bin BIN_ROOT=/usr/local/bin STEP_LOG=',
          "INSTALL_LABEL='Codex + Claude'",
          'UI_TTY=1 UI_UTF8=1',
          uiHelpers(script),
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
      // Persona colours and the accent rule of docs/terminal-design.md §4.
      expect(truecolor).toContain('\x1b[38;2;63;196;222m\x1b[1mcdx');
      expect(truecolor).toContain('\x1b[38;2;157;116;251m\x1b[1mclx');
      expect(truecolor).toContain('\x1b[38;2;63;196;222m\x1b[1m╭───');
      expect(truecolor).toContain('─╮\x1b[0m\n');
      expect(truecolor).toContain('CXX');
      expect(truecolor).not.toContain('CODEX ORCHESTRATOR');
      for (const glyph of ['·', '✓', '!', '×', '✓ Ready']) expect(truecolor).toContain(glyph);
      // TD-2: the retired glyphs never come back.
      for (const glyph of ['›', '▲', '✗', '✔', '✘', '⚠', '↻']) expect(truecolor).not.toContain(glyph);
      // eslint-disable-next-line no-control-regex -- stripping SGR escapes is the point
      const plainText = truecolor.replace(/\x1b\[[0-9;]*m/g, '');
      // One topic column for the whole run; the detail hangs under the message.
      expect(plainText).toContain('· cxx wrapper            installing…\n');
      expect(plainText).toContain('✓ cdx codex              ready\n                         1.0.0\n');
      expect(plainText).toContain('! cxx background worker  service unavailable\n');
      expect(plainText).toContain('× clx claude             version check failed\n');
      // Every card row spans the same visible width.
      const widths = plainText
        .split('\n')
        .filter((line) => /^[╭│╰]/.test(line))
        .map((line) => [...line].length);
      expect(widths.length).toBe(7);
      expect(new Set(widths).size).toBe(1);

      expect(render({ TERM: 'xterm-256color' })).toContain('\x1b[38;5;80m\x1b[1mcdx');
      expect(render({ TERM: 'xterm' })).toContain('\x1b[36m\x1b[1mcdx');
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
            uiHelpers(script),
            'ui_header',
            'ui_ok cgx grok 1.0.46 ready',
          ].join('\n'),
          'utf8',
        );
        const { COLORTERM: _c, NO_COLOR: _n, ...base } = process.env;
        return execFileSync('sh', [helpers], { encoding: 'utf8', env: { ...base, COLORTERM: 'truecolor', TERM: 'xterm-256color' } });
      };
      const only = render('HAS_CODEX=0 HAS_CLAUDE=0 NEEDS_CLAUDE=0 HAS_GROK=1', 'Grok');
      expect(only).toContain('\x1b[38;2;155;153;49m\x1b[1mcgx');
      // The frame carries the cxx accent whichever engines the host runs.
      expect(only).toContain('\x1b[38;2;63;196;222m\x1b[1m╭───');
      for (const [flags, label] of [
        ['HAS_CODEX=0 HAS_CLAUDE=0 NEEDS_CLAUDE=0 HAS_GROK=1', 'Grok'],
        ['HAS_CODEX=1 HAS_CLAUDE=1 NEEDS_CLAUDE=1 HAS_GROK=1', 'Codex + Claude + Grok'],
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
    const dir = mkdtempSync(join(tmpdir(), 'wrapper-installer-ascii-'));
    try {
      const helpers = join(dir, 'ui.sh');
      writeFileSync(
        helpers,
        [
          'set -eu',
          'HAS_CODEX=1 HAS_CLAUDE=0 NEEDS_CLAUDE=0 HAS_GROK=0 HAS_KIMI=0 HOST_LABEL=h.example BIN_DIR=/usr/local/bin BIN_ROOT=/usr/local/bin STEP_LOG=',
          "INSTALL_LABEL='Codex'",
          'UI_TTY=1 UI_UTF8=0',
          uiHelpers(script),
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
      // TD-2's ASCII set, two cells wide so the topics align.
      expect(out).toBe(
        [
          '-  cxx wrapper            installing...',
          'OK cdx codex              ready',
          '                          1.0.0',
          '!  cdx sync               did not finish',
          '                          retry: cdx sync',
          'X  cxx preflight          curl is required',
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

  // Feedback 104488d9: a fleet-suspended engine is kept, not failed.
  it('reports a fleet-suspended engine as skipped and still ends READY', () => {
    const result = runDualInstallerFixture({ fleetDisabled: ['codex', 'grok'] });
    const output = result.stdout + result.stderr;
    expect(result.status).toBe(0);
    expect(output).toContain('cdx codex: suspended fleet-wide (skipped)');
    expect(output).not.toContain('command unavailable after bootstrap');
    expect(output).toContain('READY |');
    expect(output).not.toContain('INCOMPLETE');
    // Only this host's engines are named; grok is not assigned here.
    expect(output).toContain('until an operator turns its master switch back on: codex\n');
    expect(output).not.toContain('cdx run');
    expect(output).toContain('clx run');
    expect(result.wrapperInvocations.filter((line) => line.endsWith('sync'))).toHaveLength(1);
    expect(result.cdxLink).not.toBeNull();
  });

  it('still fails when an active engine has no CLI after bootstrap', () => {
    const result = runDualInstallerFixture({ fleetDisabled: ['grok'], env: (env) => ({ ...env, SUSPEND_CODEX: '1' }) });
    const output = result.stdout + result.stderr;
    expect(result.status).not.toBe(0);
    expect(output).toContain('cdx codex: command unavailable after bootstrap');
    expect(output).toContain('INCOMPLETE | One or more requested components failed');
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
