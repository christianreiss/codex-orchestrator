import { execFileSync } from 'node:child_process';
import { cp, mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';

// slop-worker/vendor/slop-detector is an upstream archive plus local patches. The patches live as
// files in vendor/patches and vendor/update.sh applies them to a fresh archive, so an update no
// longer drops them. Upstream is private, so this proves the other direction: taken off the vendored
// tree in reverse order the patches apply cleanly, and put back on they give the vendored tree again.
const vendor = new URL('../../../../slop-worker/vendor/', import.meta.url).pathname;
const tree = join(vendor, 'slop-detector');
const patches = join(vendor, 'patches');
const work: string[] = [];
afterAll(async () => { await Promise.all(work.map((dir) => rm(dir, { recursive: true, force: true }))); });

const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, stdio: ['ignore', 'pipe', 'pipe'] }).toString();

describe('vendored slop-detector patches', () => {
  it('are kept as ordered patch files', async () => {
    const files = (await readdir(patches)).filter((name) => name.endsWith('.patch')).sort();
    expect(files.length).toBeGreaterThanOrEqual(5);
    expect(files.every((name, i) => name.startsWith(String(i + 1).padStart(4, '0') + '-'))).toBe(true);
  });

  it('come off the vendored tree in reverse and reproduce it going forward', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'slop-vendor-'));
    work.push(dir);
    const copy = join(dir, 'slop-detector');
    // Keep symlinks as they are: an installed node_modules has relative .bin links, which a
    // resolving copy would turn into absolute ones and report as a difference.
    await cp(tree, copy, { recursive: true, verbatimSymlinks: true });
    const files = (await readdir(patches)).filter((name) => name.endsWith('.patch')).sort();
    for (const name of [...files].reverse()) git(copy, 'apply', '--reverse', join(patches, name));
    // The base is the upstream archive: the local-only module is gone again.
    await expect(readdir(join(copy, 'src'))).resolves.not.toContain('web-context.ts');
    for (const name of files) git(copy, 'apply', join(patches, name));
    let differs = '';
    try {
      git(dir, 'diff', '--no-index', '--exit-code', tree, copy);
    } catch (error) {
      differs = String((error as { stdout?: Buffer }).stdout ?? error);
    }
    expect(differs).toBe('');
  });
});
