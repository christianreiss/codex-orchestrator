import { stat, readFile } from 'node:fs/promises';
import { createReadStream, type ReadStream } from 'node:fs';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { isRfc3339 } from '../util/timestamp.js';

/**
 * Read-only view over the published wrapper: one `cxx` binary per platform
 * under `storage/wrapper/v2/bin/cxx/<os>-<arch>/`, next to the
 * `manifest.json` that lists it:
 *
 *   {
 *     "engine": "cxx", "os": "linux", "arch": "amd64", "current": "0.9.0",
 *     "builds": [{ "version": "0.9.0", "sha256": "...", "size_bytes": 12345,
 *                  "signature": "...", "published_at": "2026-05-12T10:00:00Z" }]
 *   }
 *
 * The manifest is authoritative: a file it does not list, or whose size or
 * digest differs, is never served. Manifests are cached by path and stat
 * identity, so an atomic replacement that keeps the timestamp is still seen.
 */

export interface BinaryBuild {
  version: string;
  sha256: string;
  size_bytes: number;
  signature?: string | null;
  published_at?: string | null;
}

export interface PlatformManifest {
  engine: string;
  os: string;
  arch: string;
  current: string;
  builds: BinaryBuild[];
}

/** Directory, file name and manifest identity of the wrapper. */
export const CXX_ARTIFACT = 'cxx';

export interface ResolvedWrapperBuild extends BinaryBuild {
  path: string;
}

interface CacheEntry {
  revision: string;
  data: PlatformManifest | null;
}

interface DigestCacheEntry {
  revision: string;
  sha256: string;
}

function fileRevision(st: Awaited<ReturnType<typeof stat>>): string {
  return [st.dev, st.ino, st.size, st.mtimeMs, st.ctimeMs].join(':');
}

export interface WrapperBinRegistry {
  /** The manifest of an `os-arch` platform, or null when missing or invalid. */
  manifestForPlatform(platform: string): Promise<PlatformManifest | null>;
  /** The current build, once every platform has published that version. */
  resolveCurrentBuild(os: string, arch: string): Promise<ResolvedWrapperBuild | null>;
  /** One exact published version. */
  resolveVersion(os: string, arch: string, version: string): Promise<ResolvedWrapperBuild | null>;
  /** A read stream for one exact published version. */
  openBinary(
    os: string,
    arch: string,
    version: string,
  ): Promise<{ stream: ReadStream; sha256: string; size: number; fileName: string }>;
  /** Drops the cached manifests and digests. */
  invalidate(): void;
}

export interface WrapperBinRegistryOptions {
  binRoot: string;
}

const PLATFORM_RE = /^[a-z0-9]+-[a-z0-9]+$/;
const VERSION_RE = /^(?:v)?(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;
const SHA256_RE = /^[a-f0-9]{64}$/i;
const MAX_VERSION_LENGTH = 128;
const MAX_MANIFEST_BUILDS = 4096;
const MAX_SIGNATURE_LENGTH = 16_384;
const MAX_PUBLISHED_AT_LENGTH = 128;
export const SUPPORTED_WRAPPER_PLATFORMS = [
  'linux-amd64',
  'linux-arm64',
  'darwin-amd64',
  'darwin-arm64',
  'freebsd-amd64',
] as const;

/** Runtime validation for untrusted on-disk wrapper publication metadata. */
export function validatePlatformManifest(
  value: unknown,
  platform: string,
): PlatformManifest | null {
  if (!PLATFORM_RE.test(platform)) return null;
  const [expectedOs, expectedArch] = platform.split('-') as [string, string];
  if (!isRecord(value)) return null;
  if (
    value.engine !== CXX_ARTIFACT ||
    value.os !== expectedOs ||
    value.arch !== expectedArch ||
    !isSafeVersion(value.current) ||
    !Array.isArray(value.builds) ||
    value.builds.length < 1 ||
    value.builds.length > MAX_MANIFEST_BUILDS
  ) {
    return null;
  }

  const builds: BinaryBuild[] = [];
  const versions = new Set<string>();
  for (const candidate of value.builds) {
    if (!isRecord(candidate) || !isSafeVersion(candidate.version)) return null;
    const version = stripVPrefix(candidate.version);
    if (versions.has(version)) return null;
    versions.add(version);
    if (typeof candidate.sha256 !== 'string' || !SHA256_RE.test(candidate.sha256)) return null;
    if (
      typeof candidate.size_bytes !== 'number' ||
      !Number.isSafeInteger(candidate.size_bytes) ||
      candidate.size_bytes < 0
    ) {
      return null;
    }
    if (
      candidate.signature !== undefined &&
      candidate.signature !== null &&
      (typeof candidate.signature !== 'string' ||
        candidate.signature.length > MAX_SIGNATURE_LENGTH)
    ) {
      return null;
    }
    if (
      candidate.published_at !== undefined &&
      candidate.published_at !== null &&
      (typeof candidate.published_at !== 'string' ||
        candidate.published_at.length > MAX_PUBLISHED_AT_LENGTH ||
        !isRfc3339(candidate.published_at))
    ) {
      return null;
    }
    builds.push({
      version,
      sha256: candidate.sha256.toLowerCase(),
      size_bytes: candidate.size_bytes,
      ...(candidate.signature === undefined ? {} : { signature: candidate.signature }),
      ...(candidate.published_at === undefined
        ? {}
        : { published_at: candidate.published_at }),
    });
  }

  const current = stripVPrefix(value.current);
  if (!versions.has(current)) return null;
  return { engine: CXX_ARTIFACT, os: expectedOs, arch: expectedArch, current, builds };
}

export function wrapperBinaryUrl(
  publicBaseUrl: string,
  os: string,
  arch: string,
  version: string,
): string {
  const base = publicBaseUrl.replace(/\/+$/, '');
  return `${base}/wrapper/v2/bin/${CXX_ARTIFACT}/${os}-${arch}/v${stripVPrefix(version)}/${CXX_ARTIFACT}`;
}

export function createWrapperBinRegistry(opts: WrapperBinRegistryOptions): WrapperBinRegistry {
  const { binRoot } = opts;
  const cache = new Map<string, CacheEntry>();
  const digestCache = new Map<string, DigestCacheEntry>();

  async function safeStat(path: string) {
    try {
      return await stat(path);
    } catch {
      return null;
    }
  }

  const platformDir = (platform: string) => join(binRoot, CXX_ARTIFACT, platform);

  async function loadManifest(platform: string): Promise<PlatformManifest | null> {
    if (!PLATFORM_RE.test(platform)) return null;
    const path = join(platformDir(platform), 'manifest.json');
    const st = await safeStat(path);
    if (!st || !st.isFile()) return null;
    const revision = fileRevision(st);
    const cached = cache.get(path);
    if (cached && cached.revision === revision) return cached.data;
    let data: PlatformManifest | null = null;
    try {
      data = validatePlatformManifest(JSON.parse(await readFile(path, 'utf8')), platform);
    } catch {
      // Unreadable or not JSON: no publication.
    }
    cache.set(path, { revision, data });
    return data;
  }

  async function sha256File(path: string, st: Awaited<ReturnType<typeof stat>>): Promise<string | null> {
    const revision = fileRevision(st);
    const cached = digestCache.get(path);
    if (cached && cached.revision === revision) return cached.sha256;
    try {
      const hash = createHash('sha256');
      for await (const chunk of createReadStream(path)) hash.update(chunk as Buffer);
      const sha256 = hash.digest('hex');
      digestCache.set(path, { revision, sha256 });
      return sha256;
    } catch {
      return null;
    }
  }

  async function resolveVersion(os: string, arch: string, requested: string): Promise<ResolvedWrapperBuild | null> {
    const platform = `${os}-${arch}`;
    if (!PLATFORM_RE.test(platform) || !isSafeVersion(requested)) return null;
    const version = stripVPrefix(requested);
    const build = (await loadManifest(platform))?.builds.find((candidate) => candidate.version === version);
    if (!build) return null;
    const path = join(platformDir(platform), `v${version}`, CXX_ARTIFACT);
    const st = await safeStat(path);
    if (!st || !st.isFile() || st.size === 0 || st.size !== build.size_bytes) return null;
    return (await sha256File(path, st)) === build.sha256 ? { ...build, path } : null;
  }

  async function resolveCurrentBuild(os: string, arch: string): Promise<ResolvedWrapperBuild | null> {
    const manifest = await loadManifest(`${os}-${arch}`);
    return manifest ? resolveVersion(os, arch, manifest.current) : null;
  }

  return {
    manifestForPlatform: loadManifest,
    resolveVersion,

    async resolveCurrentBuild(os, arch) {
      const builds = await Promise.all(
        SUPPORTED_WRAPPER_PLATFORMS.map((platform) => {
          const [o, a] = platform.split('-') as [string, string];
          return resolveCurrentBuild(o, a);
        }),
      );
      const version = builds[0]?.version;
      if (!version || builds.some((build) => build?.version !== version)) return null;
      return builds[SUPPORTED_WRAPPER_PLATFORMS.findIndex((platform) => platform === `${os}-${arch}`)] ?? null;
    },

    async openBinary(os, arch, version) {
      const build = await resolveVersion(os, arch, version);
      if (!build)
        throw new BinaryNotFoundError(`wrapper binary not found: ${CXX_ARTIFACT}/${os}-${arch}/v${stripVPrefix(version)}`);
      return { stream: createReadStream(build.path), sha256: build.sha256, size: build.size_bytes, fileName: CXX_ARTIFACT };
    },

    invalidate() {
      cache.clear();
      digestCache.clear();
    },
  };
}

export class BinaryNotFoundError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'BinaryNotFoundError';
  }
}

function stripVPrefix(version: string): string {
  return version.startsWith('v') ? version.slice(1) : version;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function isSafeVersion(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length <= MAX_VERSION_LENGTH &&
    VERSION_RE.test(value) &&
    VERSION_RE.test(stripVPrefix(value))
  );
}

/**
 * Loose semver-ish compare for `<MAJOR>.<MINOR>.<PATCH>(-prerelease)?`.
 * Numeric segments compare numerically; a version with a prerelease tail
 * sorts *below* the same version without one (e.g. 1.0.0-rc1 < 1.0.0).
 */
export function versionCompare(a: string, b: string): number {
  const [aCore, aPre] = splitPre(a);
  const [bCore, bPre] = splitPre(b);
  const pa = aCore.split('.');
  const pb = bCore.split('.');
  const len = Math.max(pa.length, pb.length);
  for (let i = 0; i < len; i++) {
    const ai = pa[i] ?? '0';
    const bi = pb[i] ?? '0';
    const an = Number(ai);
    const bn = Number(bi);
    if (Number.isFinite(an) && Number.isFinite(bn)) {
      if (an !== bn) return an < bn ? -1 : 1;
      continue;
    }
    if (ai !== bi) return ai < bi ? -1 : 1;
  }
  // Cores equal: the version without a prerelease tail wins.
  if (aPre && !bPre) return -1;
  if (!aPre && bPre) return 1;
  if (aPre && bPre) return aPre < bPre ? -1 : aPre > bPre ? 1 : 0;
  return 0;
}

function splitPre(v: string): [string, string] {
  const idx = v.indexOf('-');
  if (idx === -1) return [v, ''];
  return [v.slice(0, idx), v.slice(idx + 1)];
}
