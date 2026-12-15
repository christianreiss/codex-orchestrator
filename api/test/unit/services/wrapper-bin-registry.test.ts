import { describe, it, expect } from 'vitest';
import { compareWrapperVersions } from '../../../src/services/wrapper-rollout.js';
import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, readFile, rename, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import {
  createWrapperBinRegistry,
  BinaryNotFoundError,
  validatePlatformManifest,
  versionCompare,
  SUPPORTED_WRAPPER_PLATFORMS,
} from '../../../src/services/wrapper-bin-registry.js';

const BIN_ROOT = resolve(import.meta.dirname, '..', '..', 'fixtures', 'wrapper-v2', 'bin');

describe('wrapper-bin-registry', () => {
  it('loads the manifest of a platform', async () => {
    const reg = createWrapperBinRegistry({ binRoot: BIN_ROOT });
    const m = await reg.manifestForPlatform('linux-amd64');
    expect(m?.engine).toBe('cxx');
    expect(m?.current).toBe('1.0.1');
    expect(m?.builds.map(({ version }) => version)).toEqual(['1.0.0', '1.0.1']);
  });

  it('returns null for an unknown platform', async () => {
    const reg = createWrapperBinRegistry({ binRoot: BIN_ROOT });
    expect(await reg.manifestForPlatform('nope-zzz')).toBeNull();
    expect(await reg.manifestForPlatform('not-a-platform-string-2!!')).toBeNull();
  });

  it('offers a current build once every platform has published that version', async () => {
    const root = await mkdtemp(join(tmpdir(), 'cxx-matrix-'));
    try {
      const registry = createWrapperBinRegistry({ binRoot: root });
      for (const platform of SUPPORTED_WRAPPER_PLATFORMS) {
        expect(await registry.resolveCurrentBuild('linux', 'amd64')).toBeNull();
        const [os, arch] = platform.split('-');
        const base = join(root, 'cxx', platform);
        await mkdir(join(base, 'v2.0.0'), { recursive: true });
        await writeFile(join(base, 'v2.0.0', 'cxx'), platform);
        await writeFile(join(base, 'manifest.json'), JSON.stringify({
          engine: 'cxx', os, arch, current: '2.0.0',
          builds: [{ version: '2.0.0', sha256: createHash('sha256').update(platform).digest('hex'), size_bytes: platform.length }],
        }));
      }
      expect((await registry.resolveCurrentBuild('darwin', 'arm64'))?.version).toBe('2.0.0');
      await writeFile(join(root, 'cxx', 'freebsd-amd64', 'v2.0.0', 'cxx'), 'damaged-bytes');
      expect(await registry.resolveCurrentBuild('darwin', 'arm64')).toBeNull();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('never serves an unmanifested canonical cxx binary', async () => {
    const root = await mkdtemp(join(tmpdir(), 'wrapper-registry-orphan-cxx-'));
    const binary = join(root, 'cxx', 'linux-amd64', 'v2.0.0', 'cxx');
    await mkdir(dirname(binary), { recursive: true });
    await writeFile(binary, 'orphan common binary');
    try {
      const reg = createWrapperBinRegistry({ binRoot: root });
      await expect(reg.resolveVersion('linux', 'amd64', '2.0.0')).resolves.toBeNull();
      await expect(reg.openBinary('linux', 'amd64', '2.0.0')).rejects.toBeInstanceOf(
        BinaryNotFoundError,
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('accepts nonnegative size metadata but never serves a zero-byte executable', async () => {
    const root = await mkdtemp(join(tmpdir(), 'wrapper-registry-empty-cxx-'));
    const binary = join(root, 'cxx', 'linux-amd64', 'v2.0.0', 'cxx');
    await mkdir(dirname(binary), { recursive: true });
    await writeFile(binary, '');
    const emptySha = createHash('sha256').update('').digest('hex');
    await writeFile(
      join(root, 'cxx', 'linux-amd64', 'manifest.json'),
      JSON.stringify({
        engine: 'cxx',
        os: 'linux',
        arch: 'amd64',
        current: '2.0.0',
        builds: [{ version: '2.0.0', sha256: emptySha, size_bytes: 0 }],
      }),
    );
    try {
      const reg = createWrapperBinRegistry({ binRoot: root });
      expect(await reg.manifestForPlatform('linux-amd64')).not.toBeNull();
      await expect(reg.resolveVersion('linux', 'amd64', '2.0.0')).resolves.toBeNull();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('returns null when no binaries are published', async () => {
    const reg = createWrapperBinRegistry({ binRoot: BIN_ROOT });
    expect(await reg.resolveCurrentBuild('plan9', 'mips64')).toBeNull();
  });

  it('strictly validates manifest identity, build fields, membership, and metadata', () => {
    const build = {
      version: '2.0.0',
      sha256: 'a'.repeat(64),
      size_bytes: 0,
      signature: 'signed',
      published_at: '2026-07-29T12:00:00Z',
    };
    const manifest = {
      engine: 'cxx',
      os: 'linux',
      arch: 'amd64',
      current: '2.0.0',
      builds: [build],
    };

    expect(validatePlatformManifest(manifest, 'linux-amd64')).toEqual(manifest);

    const invalid = [
      {},
      { ...manifest, builds: null },
      { ...manifest, engine: 'codex' },
      { ...manifest, os: 'darwin' },
      { ...manifest, arch: 'arm64' },
      { ...manifest, current: '2.0.1' },
      { ...manifest, current: '../../escape', builds: [{ ...build, version: '../../escape' }] },
      { ...manifest, builds: [build, { ...build, version: 'v2.0.0' }] },
      { ...manifest, builds: [{ ...build, sha256: 'not-a-sha' }] },
      { ...manifest, builds: [{ ...build, size_bytes: -1 }] },
      { ...manifest, builds: [{ ...build, size_bytes: 1.5 }] },
      { ...manifest, builds: [{ ...build, size_bytes: Number.MAX_SAFE_INTEGER + 1 }] },
      { ...manifest, builds: [{ ...build, signature: 'x'.repeat(16_385) }] },
      { ...manifest, builds: [{ ...build, published_at: 'not-rfc3339' }] },
    ];
    for (const candidate of invalid) {
      expect(validatePlatformManifest(candidate, 'linux-amd64')).toBeNull();
    }
  });

  it.each([
    ['an empty object', {}],
    [
      'null builds',
      { engine: 'cxx', os: 'linux', arch: 'amd64', current: '2.0.0', builds: null },
    ],
    [
      'a mismatched identity',
      {
        engine: 'claude',
        os: 'darwin',
        arch: 'arm64',
        current: '2.0.0',
        builds: [{ version: '2.0.0', sha256: 'a'.repeat(64), size_bytes: 14 }],
      },
    ],
  ])('treats a present manifest with %s as authoritative invalid state', async (_label, manifest) => {
    const root = await mkdtemp(join(tmpdir(), 'wrapper-registry-invalid-manifest-'));
    const binary = join(root, 'cxx', 'linux-amd64', 'v2.0.0', 'cxx');
    await mkdir(dirname(binary), { recursive: true });
    await writeFile(binary, 'common payload');
    await writeFile(
      join(root, 'cxx', 'linux-amd64', 'manifest.json'),
      JSON.stringify(manifest),
    );

    try {
      const reg = createWrapperBinRegistry({ binRoot: root });
      await expect(reg.manifestForPlatform('linux-amd64')).resolves.toBeNull();
      await expect(reg.resolveCurrentBuild('linux', 'amd64')).resolves.toBeNull();
      await expect(reg.resolveVersion('linux', 'amd64', '2.0.0')).resolves.toBeNull();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('rejects traversal-like requested versions before resolving a filesystem path', async () => {
    const reg = createWrapperBinRegistry({ binRoot: BIN_ROOT });
    await expect(
      reg.resolveVersion('linux', 'amd64', '../../1.0.1'),
    ).resolves.toBeNull();
  });

  it('describes a specific binary file', async () => {
    const reg = createWrapperBinRegistry({ binRoot: BIN_ROOT });
    const desc = await reg.resolveVersion('linux', 'amd64', '1.0.1');
    expect(desc).not.toBeNull();
    expect(desc!.sha256).toBe('9fffd05c3633248e9442c56817d5bd9b6861e1ebcb63d856d42774277d5f0a66');
    expect(desc!.size_bytes).toBeGreaterThan(0);
  });

  it('opens the canonical cxx artifact by its artifact identity', async () => {
    const reg = createWrapperBinRegistry({ binRoot: BIN_ROOT });
    const opened = await reg.openBinary('linux', 'amd64', '1.0.1');
    opened.stream.destroy();
    expect(opened.fileName).toBe('cxx');
    expect(opened.sha256).toBe('9fffd05c3633248e9442c56817d5bd9b6861e1ebcb63d856d42774277d5f0a66');
  });

  it('returns null for a non-existent binary', async () => {
    const reg = createWrapperBinRegistry({ binRoot: BIN_ROOT });
    expect(await reg.resolveVersion('linux', 'amd64', '9.9.9')).toBeNull();
  });

  it('accepts a v-prefixed version', async () => {
    const reg = createWrapperBinRegistry({ binRoot: BIN_ROOT });
    const opened = await reg.openBinary('linux', 'amd64', 'v1.0.1');
    opened.stream.destroy();
  });

  it('throws BinaryNotFoundError when opening a missing binary', async () => {
    const reg = createWrapperBinRegistry({ binRoot: BIN_ROOT });
    await expect(reg.openBinary('linux', 'amd64', '9.9.9')).rejects.toBeInstanceOf(
      BinaryNotFoundError,
    );
  });

  it('versionCompare handles numeric segments numerically', () => {
    expect(versionCompare('1.0.1', '1.0.2')).toBeLessThan(0);
    expect(versionCompare('1.0.10', '1.0.2')).toBeGreaterThan(0);
    expect(versionCompare('1.0.0', '1.0.0')).toBe(0);
    expect(versionCompare('1.0.0-rc1', '1.0.0')).toBeLessThan(0);
  });

  it('orders the 1.0.0 release after every 0.9.x build, in both comparisons the server uses', () => {
    for (const old of ['0.9.248', '0.9.251', '0.9.258', '0.9.999']) {
      expect(versionCompare('1.0.0', old)).toBeGreaterThan(0);
      expect(compareWrapperVersions('1.0.0', old)).toBeGreaterThan(0);
      expect(compareWrapperVersions(`v${old}`, 'v1.0.0')).toBeLessThan(0);
    }
    expect(versionCompare('1.0.1', '1.0.0')).toBeGreaterThan(0);
  });

  it('reloads an atomically replaced manifest with the original build time and length', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'wrapper-manifest-'));
    try {
      const path = join(dir, 'cxx', 'linux-amd64', 'manifest.json');
      const manifest = JSON.parse(await readFile(join(BIN_ROOT, 'cxx', 'linux-amd64', 'manifest.json'), 'utf8'));
      const source = JSON.stringify(manifest);
      await mkdir(dirname(path), { recursive: true });
      await writeFile(path, source);
      await utimes(path, 1_800_000_000, 1_800_000_000);
      const reg = createWrapperBinRegistry({ binRoot: dir });
      expect((await reg.manifestForPlatform('linux-amd64'))?.current).toBe('1.0.1');
      const updated = JSON.stringify({ ...manifest, current: '1.0.0' });
      expect(updated).toHaveLength(source.length);
      await writeFile(path + '.new', updated);
      await utimes(path + '.new', 1_800_000_000, 1_800_000_000);
      await rename(path + '.new', path);
      expect((await reg.manifestForPlatform('linux-amd64'))?.current).toBe('1.0.0');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('invalidate() drops cached manifest reads', async () => {
    const reg = createWrapperBinRegistry({ binRoot: BIN_ROOT });
    await reg.manifestForPlatform('linux-amd64');
    reg.invalidate(); // no throw; cache is dropped
    const again = await reg.manifestForPlatform('linux-amd64');
    expect(again!.current).toBe('1.0.1');
  });
});
