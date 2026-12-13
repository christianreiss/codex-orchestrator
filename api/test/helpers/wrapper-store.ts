/** A published cxx release on disk, as `scripts/deploy.sh` leaves it. */
import { Buffer } from 'node:buffer';
import { createHash } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

export const WRAPPER_PLATFORMS = ['linux-amd64', 'linux-arm64', 'darwin-amd64', 'darwin-arm64', 'freebsd-amd64'] as const;

export async function publishWrapper(
  dataRoot: string,
  version: string,
  options: { platforms?: readonly string[]; corrupt?: string } = {},
): Promise<{ sha256: string }> {
  const payload = `cxx ${version}`,
    sha256 = createHash('sha256').update(payload).digest('hex');
  for (const platform of options.platforms ?? WRAPPER_PLATFORMS) {
    const [os, arch] = platform.split('-'),
      root = join(dataRoot, 'wrapper', 'v2', 'bin', 'cxx', platform);
    await mkdir(join(root, `v${version}`), { recursive: true });
    await writeFile(join(root, `v${version}`, 'cxx'), payload);
    await writeFile(
      join(root, 'manifest.json'),
      JSON.stringify({
        engine: 'cxx', os, arch, current: version,
        builds: [{ version, sha256: platform === options.corrupt ? '0'.repeat(64) : sha256, size_bytes: Buffer.byteLength(payload) }],
      }),
    );
  }
  return { sha256 };
}
