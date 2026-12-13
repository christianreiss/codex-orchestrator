import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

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
