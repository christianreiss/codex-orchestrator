import { spawnSync } from 'node:child_process';
import type { FixtureRun } from './installer-fixture.js';

/**
 * A small terminal emulator for the installer card: it replays what the
 * installer wrote to a pseudo-terminal and returns the final screen as text.
 * It knows exactly the controls the card uses (CR, LF, cursor up, erase line,
 * erase below, cursor visibility) and drops colour; anything else it meets is
 * recorded so a test can refuse controls the card must not send.
 */
export interface Screen {
  /** Every line ever written, top to bottom, without trailing blanks. */
  lines: string[];
  /** The cursor's visibility after the last byte. */
  cursorVisible: boolean;
  /** CSI sequences the emulator does not model (final byte and parameters). */
  unknown: string[];
  /** How often the cursor moved up: one per repaint. */
  repaints: number;
}

export function renderTerminal(raw: string, cols: number): Screen {
  const rows: string[][] = [[]];
  let row = 0;
  let col = 0;
  let pendingWrap = false;
  let cursorVisible = true;
  let repaints = 0;
  const unknown: string[] = [];
  const line = (index: number): string[] => {
    while (rows.length <= index) rows.push([]);
    return rows[index]!;
  };
  const chars = Array.from(raw);
  for (let i = 0; i < chars.length; i++) {
    const ch = chars[i]!;
    if (ch === '\x1b') {
      if (chars[i + 1] !== '[') {
        unknown.push(`ESC${chars[i + 1] ?? ''}`);
        i++;
        continue;
      }
      let j = i + 2;
      let params = '';
      while (j < chars.length && /[0-9;?]/.test(chars[j]!)) params += chars[j++];
      const final = chars[j] ?? '';
      i = j;
      if (final === 'm') continue;
      if (final === 'A') {
        row = Math.max(0, row - (Number(params) || 1));
        pendingWrap = false;
        repaints++;
        continue;
      }
      if (final === 'K' && (params === '' || params === '0')) {
        line(row).length = Math.min(line(row).length, col);
        continue;
      }
      if (final === 'J' && (params === '' || params === '0')) {
        line(row).length = Math.min(line(row).length, col);
        rows.length = row + 1;
        continue;
      }
      if (final === 'l' && params === '?25') {
        cursorVisible = false;
        continue;
      }
      if (final === 'h' && params === '?25') {
        cursorVisible = true;
        continue;
      }
      unknown.push(`${params}${final}`);
      continue;
    }
    if (ch === '\r') {
      col = 0;
      pendingWrap = false;
      continue;
    }
    if (ch === '\n') {
      row++;
      line(row);
      pendingWrap = false;
      continue;
    }
    if (ch === '\x07' || ch === '\x0f' || ch === '\x0e') continue;
    if (pendingWrap) {
      row++;
      col = 0;
      pendingWrap = false;
    }
    const target = line(row);
    while (target.length < col) target.push(' ');
    target[col] = ch;
    if (col === cols - 1) pendingWrap = true;
    else col++;
  }
  const lines = rows.map((cells) => cells.join('').replace(/\s+$/, ''));
  while (lines.length && lines[lines.length - 1] === '') lines.pop();
  return { lines, cursorVisible, unknown, repaints };
}

/** The display width of a card line: every glyph the card uses is one cell. */
export function cells(text: string): number {
  return Array.from(text).length;
}

export interface PtyOptions {
  cols: number;
  rows: number;
  shell?: string;
  /**
   * Type Ctrl-C once this file exists and is not empty (the fake cxx writes
   * its pid there when a step starts): the terminal delivers SIGINT to the
   * whole foreground process group, as at a desk.
   */
  interruptOnFile?: string;
  timeoutMs?: number;
}

const scriptAvailable = spawnSync('script', ['--version'], { encoding: 'utf8' }).status === 0;
/** util-linux script(1), which gives the installer a real pseudo-terminal. */
export const PTY_AVAILABLE = scriptAvailable;

const quoted = (value: string): string => `'${value.replace(/'/g, "'\\''")}'`;

/**
 * A runner for runDualInstallerFixture that executes the installer on a
 * pseudo-terminal of the given size. Its stdout is the raw byte stream the
 * terminal received (the installer's stdout and stderr together, as on a real
 * terminal).
 */
export function ptyRunner(options: PtyOptions) {
  return (installer: string, env: NodeJS.ProcessEnv, _dir?: string): FixtureRun => {
    const shell = options.shell ?? 'dash';
    const inner = `stty cols ${options.cols} rows ${options.rows}; exec ${shell} ${quoted(installer)}`;
    const script = `script -qefc ${quoted(inner)} /dev/null`;
    const feeder = options.interruptOnFile
      ? `(n=0; while [ ! -s ${quoted(options.interruptOnFile)} ] && [ $n -lt 600 ]; do sleep 0.05; n=$((n + 1)); done; sleep 0.4; printf '\\003'; sleep 3)`
      : 'true';
    const result = spawnSync('sh', ['-c', `${feeder} | ${script}`], {
      encoding: 'utf8',
      env,
      timeout: options.timeoutMs ?? 60_000,
      // A run that hangs should fail on its timeout, not on the 1 MiB default.
      maxBuffer: 64 * 1024 * 1024,
    });
    return { status: result.status, stdout: result.stdout ?? '', stderr: result.stderr ?? '' };
  };
}
