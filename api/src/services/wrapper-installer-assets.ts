import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { Engine } from '../util/engine.js';

/**
 * The static shell of the generated installer and launcher lives in
 * `wrapper-installer/*.sh`, read once when this module loads. The directory
 * sits next to this module in both layouts, like `db/migrations`: it is
 * `src/services/wrapper-installer` under tsx and vitest, and
 * `dist/wrapper-installer` in the image, where `scripts/build.ts` copies it
 * beside the bundle. A missing file therefore fails at startup, not on the
 * first install.
 */
export const INSTALLER_ASSET_DIR = resolve(import.meta.dirname, 'wrapper-installer');

/** Assets that are spliced into another one at a `#@<name>@` marker line. */
const FRAGMENTS = {
  installer_ui: 'installer-ui.sh',
  install_space_functions: 'install-space.sh',
  preflight_functions: 'preflight.sh',
} as const;

const read = (file: string): string => readFileSync(resolve(INSTALLER_ASSET_DIR, file), 'utf8');

const fragments: Record<string, string> = Object.fromEntries(
  Object.entries(FRAGMENTS).map(([marker, file]) => [marker, read(file)]),
);

/** `#@name@` alone on a line: a comment, so every asset stays valid shell on its own. */
const MARKER_LINE = /^#@([a-z_]+)@\n/gm;

/**
 * Splice fragments and per-render lines into an asset. `lines` names the
 * markers whose replacement depends on the render (the IP binding notice); a
 * marker that is neither a fragment nor in `lines` is a bug in the asset.
 */
function expand(asset: string, lines: Readonly<Record<string, string>>): string {
  return asset.replace(MARKER_LINE, (_marker, name: string) => {
    const text = fragments[name] ?? lines[name];
    if (text === undefined) throw new Error(`installer asset names unknown marker #@${name}@`);
    return text;
  });
}

const installer = read('installer.sh');
const launcher = read('launcher.sh');

/** The guard that answers `--help` and refuses any other argument, before anything else runs. */
export const ARGUMENT_GUARD = read('argument-guard.sh').replace(/\n$/, '');

/** The installer body from the first comment after the header values to `exit 1`. */
export function installerBody(notice: boolean): string {
  return expand(installer, {
    notice_header: notice ? 'ip_binding_notice\n' : '',
    notice_on_exit: notice ? '    ip_binding_notice >&2\n' : '',
    notice_ready: notice ? '  ip_binding_notice\n' : '',
    notice_failed: notice ? 'ip_binding_notice >&2\n' : '',
  });
}

/** The launcher from `BIN_DIR` to the final `main "$@"`. */
export function launcherBody(): string {
  return expand(launcher, {});
}

/**
 * The engines' dark persona colours, in fleet order: the same values as
 * `docs/contracts/status-terms.json` → `personas.<engine>.dark`, which a test
 * holds this table to.
 */
export const PERSONA_DARK_HEX: Readonly<Record<Engine, string>> = {
  codex: '#3fc4de',
  claude: '#9d74fb',
  grok: '#9b9931',
  kimi: '#cd79c2',
};

const FLEET_ORDER: readonly Engine[] = ['codex', 'claude', 'grok', 'kimi'];
/** The console's dark text token, which every wordmark letter leans towards. */
const WORDMARK_TEXT = '#e5e9f0';
const WORDMARK_LETTERS = 5; // S E T U P

type Rgb = [number, number, number];
const hexRgb = (hex: string): Rgb => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16)) as Rgb;
const mix = (a: Rgb, b: Rgb, t: number): Rgb => [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t];

/**
 * The colours of the installer wordmark's letters, `r;g;b` each, separated by
 * spaces: the installed engines' persona colours spread across `S E T U P`
 * and mixed a quarter towards the text ink, exactly as the launchpad title
 * (`launchpad/nebula.go` nebulaTitle with `terminalui.Gradient`, `Mix` and
 * the even rounding of `RGB.FG`). The shell only paints them.
 */
export function installerWordmarkRgb(engines: readonly Engine[]): string {
  const stops = FLEET_ORDER.filter((engine) => engines.includes(engine)).map((engine) => hexRgb(PERSONA_DARK_HEX[engine]));
  if (stops.length === 0) stops.push(hexRgb(WORDMARK_TEXT));
  const text = hexRgb(WORDMARK_TEXT);
  const letters: string[] = [];
  for (let li = 0; li < WORDMARK_LETTERS; li++) {
    let colour = stops[0]!;
    if (stops.length > 1) {
      const t = (li / (WORDMARK_LETTERS - 1)) * (stops.length - 1);
      const i = Math.min(stops.length - 2, Math.floor(t));
      colour = mix(stops[i]!, stops[i + 1]!, t - i);
    }
    const shaded = mix(colour, text, 0.25);
    letters.push(shaded.map((v) => Math.max(0, Math.min(254, Math.round(v / 2) * 2))).join(';'));
  }
  return letters.join(' ');
}
