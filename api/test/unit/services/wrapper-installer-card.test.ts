import { describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { INSTALLER_ASSET_DIR, PERSONA_DARK_HEX, installerWordmarkRgb } from '../../../src/services/wrapper-installer-assets.js';
import { ENGINE_LABELS, type Engine } from '../../../src/util/engine.js';
import { runDualInstallerFixture, writeExecutable, type FixtureRun } from '../../helpers/installer-fixture.js';
import { PTY_AVAILABLE, cells, ptyRunner, renderTerminal, type Screen } from '../../helpers/terminal-screen.js';

type FixtureOptions = NonNullable<Parameters<typeof runDualInstallerFixture>[0]>;

/** Replace the throwaway fixture directory so a run reads the same every time. */
function normalized(run: FixtureRun, dir: string): FixtureRun {
  const scrub = (text: string) => text.split(dir).join('<DIR>');
  return { status: run.status, stdout: scrub(run.stdout), stderr: scrub(run.stderr) };
}

/** POSIX shells to run the installer with: the system sh, and dash when it is not already sh. */
const SHELLS = ['sh', ...(['/usr/bin/dash', '/bin/dash'].some((path) => existsSync(path)) ? ['dash'] : [])];

function plainRun(options: FixtureOptions, shell = 'sh'): string {
  let seen: FixtureRun | null = null;
  runDualInstallerFixture({
    ...options,
    runner: (installer, env, dir) => {
      const result = spawnSync(shell, [installer], { encoding: 'utf8', env });
      seen = normalized(result, dir);
      return result;
    },
  });
  const run = seen as FixtureRun | null;
  if (!run) throw new Error('fixture did not run the installer');
  return `${run.stdout}--- stderr ---\n${run.stderr}--- exit ${run.status} ---\n`;
}

// The plain rendering (pipes, SSH without a TTY, TERM=dumb) is a script
// interface: host-spawn, agents and the docs read READY/INCOMPLETE and the
// "cxx topic: message" lines. These goldens were recorded before the live
// card existed and must not change with it.
const PLAIN_SCENARIOS: Record<string, FixtureOptions> = {
  'ready-codex-claude': {},
  'ready-codex-suspended': { fleetDisabled: ['codex'] },
  'ready-all-engines-native': { engines: ['codex', 'claude', 'grok', 'kimi'], wrapperVersion: '0.9.24' },
  'fail-claude': { failClaude: true },
  'fail-schedule': { failSchedule: true },
  'fail-sync': { failSync: true },
  'fail-native-entry': { wrapperVersion: '0.9.24', failNativeEntry: true },
  'hostname-mismatch': { hostnameMismatch: true },
  'broken-npm': { brokenNpm: true },
  'empty-claude-version': { emptyClaudeVersion: true },
  'legacy-binaries': { legacyRegularBinaries: true },
  'binary-swap-fails': { failBinarySwap: true },
  'unwritable-bin': { unwritableBin: true },
  'ip-notice-fail-sync': { failSync: true, ipBindingRefusal: { seenIp: '203.0.113.7', family: 'ipv4' } },
  'ip-notice-fail-claude': { failClaude: true, ipBindingRefusal: { seenIp: '2001:db8::7', family: 'ipv6' } },
};

describe('installer plain output', () => {
  it.each(Object.keys(PLAIN_SCENARIOS))('stays byte-identical: %s', async (name) => {
    const outputs = SHELLS.map((shell) => plainRun(PLAIN_SCENARIOS[name]!, shell));
    for (const output of outputs.slice(1)) expect(output).toBe(outputs[0]);
    await expect(outputs[0]).toMatchFileSnapshot(`../../golden/wrapper-installer/plain-${name}.txt`);
  });
});

// ---- the live card (docs/terminal-design.md §11, TD-16) --------------------

type Depth = 'truecolor' | '256' | 'ascii';

/** A desk terminal of the given colour depth; ASCII is a fresh host's LANG=C. */
function terminalEnv(depth: Depth, extra: Record<string, string> = {}) {
  return (env: NodeJS.ProcessEnv): NodeJS.ProcessEnv => {
    const { NO_COLOR: _n, COLORTERM: _c, CXX_REDUCED_MOTION: _m, LC_CTYPE: _l, ...rest } = env;
    const utf8 = depth !== 'ascii';
    return {
      ...rest,
      TERM: depth === '256' || depth === 'truecolor' ? 'xterm-256color' : 'xterm',
      LANG: utf8 ? 'C.UTF-8' : 'C',
      LC_ALL: utf8 ? 'C.UTF-8' : 'C',
      ...(depth === 'truecolor' ? { COLORTERM: 'truecolor' } : {}),
      ...extra,
    };
  };
}

interface CardRun extends FixtureRun {
  screen: Screen;
  raw: string;
}

function cardRun(options: FixtureOptions, size: { cols: number; rows: number }, depth: Depth, extra: Record<string, string> = {}): CardRun {
  const run = runDualInstallerFixture({ ...options, env: terminalEnv(depth, extra), runner: ptyRunner(size) });
  return { ...run, raw: run.stdout, screen: renderTerminal(run.stdout, size.cols) };
}

/** The settled card: from its top edge to its bottom edge on the final screen. */
function cardLines(screen: Screen): string[] {
  const top = screen.lines.findIndex((line) => /^[╭+][─-]{3}/.test(line));
  const bottom = screen.lines.findLastIndex((line) => /^[╰+][─-]{3}/.test(line));
  expect(top).toBeGreaterThanOrEqual(0);
  expect(bottom).toBeGreaterThan(top);
  return screen.lines.slice(top, bottom + 1);
}

/** The card's words without its frame, wrapped lines joined: what it says, at any width. */
function cardText(card: string[]): string {
  return card.map((line) => line.slice(1, -1).trim()).join(' ').replace(/\s+/g, ' ');
}

// eslint-disable-next-line no-control-regex -- the escapes are what is measured
const ESCAPES = /\x1b\[[0-9;?]*[A-Za-z]/g;
const FORBIDDEN = ['▲', '✗', '↻', '›', '✔', '✘', '⚠'];
const SPINNER = /[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]/;
const CANVAS = { truecolor: '\x1b[48;2;11;14;20m', '256': '\x1b[48;5;233m', ascii: '\x1b[40m' } as const;

/** Every line the card ever painted, live frames included, as visible text. */
function paintedCardLines(raw: string): string[] {
  return raw
    .split('\n')
    .map((line) => line.replace(ESCAPES, '').split('\r').pop() ?? '')
    .filter((line) => /^[╭│╰|]|^\+-/.test(line));
}

describe.skipIf(!PTY_AVAILABLE)('installer card on a terminal', () => {
  const SIZES = [
    { cols: 60, rows: 24, depth: 'truecolor' },
    { cols: 80, rows: 30, depth: '256' },
    { cols: 120, rows: 40, depth: 'ascii' },
    { cols: 60, rows: 24, depth: 'ascii' },
  ] as const;

  it.each(SIZES)('settles a ready card at $cols×$rows ($depth)', ({ cols, rows, depth }) => {
    const run = cardRun({ engines: ['codex', 'claude', 'grok', 'kimi'], wrapperVersion: '0.9.24' }, { cols, rows }, depth);
    expect(run.status).toBe(0);
    const width = Math.min(cols - 2, 92);
    const card = cardLines(run.screen);
    for (const line of card) expect(cells(line)).toBe(width);
    // TD-1: the verdict is on the card's first line.
    expect(card[1]).toMatch(depth === 'ascii' ? /OK Ready \|$/ : /✓ Ready │$/);
    for (const label of ['Config', 'Node.js + npm', 'cxx', 'Native commands', 'Schedule', 'Maintenance', 'Codex', 'Claude', 'Grok', 'Kimi Code']) {
      expect(card.some((line) => line.includes(` ${label} `))).toBe(true);
    }
    expect(cardText(card)).toContain('Codex, Claude, Grok and Kimi Code are installed and ready.');
    expect(card.join('\n')).toContain('Next');
    // Nothing the card painted, live or settled, is wider than the terminal.
    for (const line of paintedCardLines(run.raw)) expect(cells(line)).toBeLessThanOrEqual(cols);
    for (const glyph of FORBIDDEN) expect(run.raw).not.toContain(glyph);
    expect(run.screen.cursorVisible).toBe(true);
    expect(run.screen.unknown).toEqual([]);
    expect(run.screen.repaints).toBeGreaterThan(5);
    // The wordmark is for truecolor UTF-8 terminals only (§4 exception).
    expect(run.screen.lines.some((line) => line.includes('cxx  /  S E T U P'))).toBe(depth === 'truecolor');
    // TD-5: every card line paints the canvas.
    const framed = run.raw.split('\n').filter((line) => /[╭│╰]|\|/.test(line.replace(ESCAPES, '')) && line.includes('\x1b[K'));
    expect(framed.length).toBeGreaterThan(0);
    for (const line of framed) expect(line).toContain(CANVAS[depth]);
  });

  it.each([
    ['schedule', { failSchedule: true }, 'Schedule', 'The maintenance schedule could not be installed.', 'permission denied writing maintenance schedule'],
    ['maintenance', { failClaude: true }, 'Maintenance', 'Maintenance did not finish.', 'forced Claude failure'],
    ['native commands', { failNativeEntry: true, wrapperVersion: '0.9.24' }, 'Native commands', 'Native commands were not prepared.', null],
  ] as const)('settles Incomplete when %s fails', (_name, options, row, sentence, detail) => {
    const run = cardRun(options, { cols: 80, rows: 30 }, 'truecolor');
    expect(run.status).toBe(1);
    const screen = run.screen.lines;
    const card = cardLines(run.screen);
    expect(card[1]).toMatch(/× Incomplete │$/);
    expect(cardText(card)).toContain(sentence);
    expect(card.find((line) => new RegExp(`^│ \\S+ +${row} `).test(line))).toMatch(new RegExp(`^│ × ${row} `));
    expect(card.join('\n')).toContain('Guidance');
    if (detail) {
      // The step log stands under the settled card, never inside it.
      const below = screen.slice(screen.lastIndexOf(card[card.length - 1]!) + 1).join('\n');
      expect(below).toContain(detail);
      expect(card.join('\n')).not.toContain(detail);
    }
    expect(run.screen.cursorVisible).toBe(true);
  });

  it('notes an unfinished credential sync without asking anything of the operator', () => {
    const run = cardRun({ failSync: true }, { cols: 80, rows: 30 }, 'truecolor');
    expect(run.status).toBe(0);
    const card = cardLines(run.screen).join('\n');
    expect(card).toMatch(/✓ Ready │/);
    expect(card).toContain('credential sync pending');
    expect(card).toContain('retry: cdx sync');
    expect(card).not.toContain('Guidance');
  });

  it('settles Needs attention when the operator has a step to take', () => {
    // An older cdx earlier on the parent shell's PATH: setup worked, the next
    // step (hash -r or the full path) is the operator's.
    const run = runDualInstallerFixture({
      env: (env) => {
        const shadow = join(env.HOME!, 'shadow-bin');
        mkdirSync(shadow, { recursive: true });
        writeExecutable(join(shadow, 'cdx'), '#!/bin/sh\nexit 0\n');
        return terminalEnv('truecolor')({ ...env, PATH: `${shadow}:${env.PATH}` });
      },
      runner: ptyRunner({ cols: 80, rows: 30 }),
    });
    expect(run.status).toBe(0);
    const card = cardLines(renderTerminal(run.stdout, 80)).join('\n');
    expect(card).toMatch(/! Needs attention │/);
    expect(card).toContain('1 step needs you.');
    expect(cardText(card.split('\n'))).toMatch(/Guidance ─+ 1 cdx in this shell is \S*shadow-bin\/cdx, not the new one\. Refresh it with hash -r, or start it directly: \S*install-bin\/cdx run/);
    expect(card).toContain('Next');
  });

  it('settles the card and restores the terminal on Ctrl-C', () => {
    let pidfile = '';
    let leftovers = '';
    let childAlive = true;
    const run = runDualInstallerFixture({
      env: (env) => {
        pidfile = join(env.HOME!, 'cron.pid');
        return terminalEnv('truecolor', { CRON_SLEEP: '30', CRON_PIDFILE: pidfile })(env);
      },
      runner: (installer, env, dir) => {
        const result = ptyRunner({ cols: 80, rows: 30, interruptOnFile: pidfile })(installer, env, dir);
        const pid = readFileSync(pidfile, 'utf8').trim();
        childAlive = spawnSync('kill', ['-0', pid]).status === 0;
        leftovers = spawnSync('pgrep', ['-f', installer], { encoding: 'utf8' }).stdout ?? '';
        return result;
      },
    });
    expect(run.status).toBe(130);
    const screen = renderTerminal(run.stdout, 80);
    const card = cardLines(screen).join('\n');
    expect(card).toMatch(/× Incomplete │/);
    expect(card).toContain('Setup was interrupted at Maintenance.');
    expect(card).toMatch(/│ × Maintenance +interrupted/);
    expect(card).toMatch(/│ · Codex +not started/);
    expect(card).toContain('This single-use installer was consumed.');
    expect(screen.cursorVisible).toBe(true);
    // The step's process and the painter are gone with the installer.
    expect(childAlive).toBe(false);
    expect(leftovers).toBe('');
  });

  it('keeps still under reduced motion: no spinner, no running time', () => {
    const run = cardRun({}, { cols: 80, rows: 30 }, 'truecolor', { CXX_REDUCED_MOTION: '1', CRON_SLEEP: '4' });
    expect(run.status).toBe(0);
    expect(run.raw).not.toMatch(SPINNER);
    expect(run.raw.replace(ESCAPES, '')).not.toMatch(/Maintenance +updating CLIs \+ config · \d/);
    expect(cardLines(run.screen)[1]).toMatch(/✓ Ready │$/);
  });

  it('shows the running time of a long step while it works', () => {
    // Six seconds leave a loaded CI runner room to paint the time at least once.
    const run = cardRun({}, { cols: 80, rows: 30 }, 'truecolor', { CRON_SLEEP: '6' });
    expect(run.status).toBe(0);
    expect(run.raw).toMatch(SPINNER);
    expect(run.raw.replace(ESCAPES, '')).toMatch(/Maintenance +updating CLIs \+ config · [3-9] s/);
  });

  it.each([
    { cols: 50, rows: 30 },
    { cols: 80, rows: 12 },
  ])('falls back to notice lines at $cols×$rows', ({ cols, rows }) => {
    const run = cardRun({}, { cols, rows }, 'truecolor');
    expect(run.status).toBe(0);
    expect(run.screen.lines.join('\n')).not.toContain('Steps ─');
    expect(run.screen.lines.join('\n')).toContain('cxx config');
    expect(run.screen.lines.join('\n')).toContain('✓ Ready  Codex + Claude installed successfully');
    expect(run.raw).not.toContain('\x1b[1A');
  });
});

describe('installer card painter', () => {
  // dash loses a TERM that reaches a background subshell before it has set
  // its own trap; an installer that relied on it waited for ever while the
  // painter kept painting (CI, 2026-12-18). The installer stops it fast, many
  // times over, with its own TERM trap in place.
  it.skipIf(!SHELLS.includes('dash'))('stops every time it is asked to, however early', () => {
    const fragment = readFileSync(join(INSTALLER_ASSET_DIR, 'installer-ui.sh'), 'utf8');
    const start = fragment.indexOf('ui_painter_start() {');
    const end = fragment.indexOf('\n}\n', fragment.indexOf('ui_painter_stop() {'));
    expect(start).toBeGreaterThan(0);
    expect(end).toBeGreaterThan(start);
    const script = [
      'set -eu',
      'UI_PARENT_PID=$$ UI_STILL=0 UI_LIVE=1 UI_TICK=0.01 UI_FRAME=0 UI_PAINTER=',
      'UI_PAINT_RUN=$(mktemp)',
      "trap 'exit 143' TERM",
      'ui_card_paint() { :; }',
      fragment.slice(start, end + 2),
      'i=0',
      'while [ "$i" -lt 200 ]; do ui_painter_start; ui_painter_stop; i=$((i + 1)); done',
      'rm -f "$UI_PAINT_RUN"',
      'echo stopped "$i"',
    ].join('\n');
    const result = spawnSync('dash', ['-c', script], { encoding: 'utf8', timeout: 15_000 });
    expect(result.signal).toBeNull();
    expect(result.status).toBe(0);
    expect(result.stdout.trim()).toBe('stopped 200');
  });
});

describe('installer card palette', () => {
  it('uses the contract persona colours', () => {
    const contract = JSON.parse(readFileSync(resolve(import.meta.dirname, '../../../../docs/contracts/status-terms.json'), 'utf8')) as {
      personas: Record<Engine, { dark: string; name: string }>;
    };
    const ui = readFileSync(resolve(INSTALLER_ASSET_DIR, 'installer-ui.sh'), 'utf8');
    for (const engine of ['codex', 'claude', 'grok', 'kimi'] as const) {
      const hex = contract.personas[engine].dark.toLowerCase();
      expect(PERSONA_DARK_HEX[engine]).toBe(hex);
      const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16));
      expect(ui).toContain(`UI_${engine.toUpperCase()}="\${UI_ESC}[38;2;${r};${g};${b}m"`);
      // The card's engine rows carry the product names.
      expect(ui).toContain(`ui_row_add ${engine} ${ENGINE_LABELS[engine].includes(' ') ? `'${ENGINE_LABELS[engine]}'` : ENGINE_LABELS[engine]}`);
    }
  });

  it('keeps every wordmark letter readable on the canvas for every engine mix', () => {
    const luminance = ([r, g, b]: number[]) => {
      const lin = (v: number) => {
        const c = v / 255;
        return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
      };
      return 0.2126 * lin(r!) + 0.7152 * lin(g!) + 0.0722 * lin(b!);
    };
    const canvas = luminance([11, 14, 20]);
    const all: Engine[] = ['codex', 'claude', 'grok', 'kimi'];
    let mixes = 0;
    for (let mask = 1; mask < 16; mask++) {
      const engines = all.filter((_, i) => mask & (1 << i));
      const letters = installerWordmarkRgb(engines).split(' ');
      expect(letters).toHaveLength(5);
      for (const letter of letters) {
        const contrast = (luminance(letter.split(';').map(Number)) + 0.05) / (canvas + 0.05);
        expect(contrast).toBeGreaterThanOrEqual(4.5);
      }
      mixes++;
    }
    expect(mixes).toBe(15);
    // The launchpad formula: one engine is one colour, two run end to end.
    expect(installerWordmarkRgb(['codex'])).toBe('104;206;226 104;206;226 104;206;226 104;206;226 104;206;226');
    expect(installerWordmarkRgb(['codex', 'claude'])).toBe('104;206;226 122;190;232 140;176;238 158;160;242 176;146;248');
  });
});
