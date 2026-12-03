import { KIMI_MIN_CLIENT_VERSION } from './kimi-auth.js';
export { KIMI_MIN_CLIENT_VERSION } from './kimi-auth.js';
/**
 * Reads and writes engine client/wrapper version metadata from the `versions`
 * table. /admin/versions/check additionally queries the upstream release
 * endpoint (GitHub for Codex, npm for Claude Code and Grok Build), caching the result back
 * into `versions` under a key like `github_release_<name>` with a 1-hour TTL.
 */

import { SettingsService } from './settings.js';
import { nowIso, parseIso } from '../util/timestamp.js';
import type { Engine } from '../util/engine.js';
import { wsPublisher } from '../ws/publisher.js';

// Widen the logger contract so any pino-compatible logger (Fastify's
// FastifyBaseLogger included) can be passed in.
type Logger = {
  info?: (...args: unknown[]) => void;
  warn?: (...args: unknown[]) => void;
  error?: (...args: unknown[]) => void;
};

export interface VersionSummary {
  client_version: string | null;
  wrapper_version: string | null;
  client_version_checked_at: string | null;
  client_version_lock: string | null;
  client_version_lock_updated_at: string | null;
  client_version_enforce_exact: boolean;
}

export interface AvailableRelease {
  name: string;
  version: string;
  url?: string | null;
  published_at?: string | null;
  fetched_at: string;
  cached: boolean;
}

export const CACHE_TTL_SECONDS = 3600;

/**
 * How old `VersionSnapshot.client_version_fetched_at` may get before the fleet
 * target counts as stale. Two TTLs, so a single missed refresh window is not
 * reported as a fault — only a cache that has stopped refreshing altogether.
 */
export const STALE_AFTER_SECONDS = CACHE_TTL_SECONDS * 2;

/** True when a cached-release `fetched_at` is old enough to warn about. */
export function isClientVersionStale(fetchedAt: string | null | undefined, now = Date.now()): boolean {
  if (!fetchedAt) return false;
  const ts = parseIso(fetchedAt)?.getTime();
  if (ts === undefined) return false;
  return (now - ts) / 1000 > STALE_AFTER_SECONDS;
}

/**
 * Oldest Codex CLI the server supports: canonical config.toml renders
 * `[features].memories = true` by default, which older CLIs reject.
 */
export const CODEX_MIN_CLIENT_VERSION = '0.125.0';

/** Native config floor (`[ui].timestamps`, 1.0.50). Not a target: Grok follows the latest release unless pinned. */
export const GROK_MIN_CLIENT_VERSION = '1.0.50';

interface ReleaseCheck {
  force: boolean;
  result: Promise<AvailableRelease | null>;
}
const activeReleaseChecks = new WeakMap<object, Map<Engine, ReleaseCheck>>();

export class ClientVersionsService {
  constructor(
    private readonly settings: SettingsService,
    private readonly log?: Logger,
  ) {}

  async versionSummary(engine: Engine = 'codex'): Promise<VersionSummary> {
    const suffix = `_${engine}`;
    // Codex retains its unsuffixed legacy lock; newer engines use their own suffix.
    const lockKey = engine === 'codex' ? 'client_version_lock' : `client_version_lock_${engine}`;
    const [client, wrapper, checkedAt, lock, enforceExact] = await Promise.all([
      this.settings.getString(`client_version${suffix}`),
      this.settings.getString(`wrapper_version${suffix}`),
      this.settings.getString(`client_version_checked_at${suffix}`),
      this.settings.getWithMeta(lockKey),
      this.settings.getFlag(`client_version_enforce_exact${suffix}`, false),
    ]);
    const target = client ?? (engine === 'codex' ? await this.settings.getString('client_version') : null);
    return {
      client_version: engine === 'kimi' ? coerceKimiVersionToMinimum(lock.value ?? client ?? 'latest') : engine === 'grok'
        ? coerceGrokVersionToMinimum(lock.value ?? client ?? 'latest')
        : target,
      wrapper_version: wrapper,
      client_version_checked_at: checkedAt,
      client_version_lock: lock.value,
      client_version_lock_updated_at: lock.updatedAt,
      client_version_enforce_exact: lock.value !== null || enforceExact,
    };
  }

  async availableClientVersion(force = false, engine: Engine = 'codex'): Promise<AvailableRelease | null> {
    const scope = this.settings.storageScope ?? this.settings;
    let active = activeReleaseChecks.get(scope);
    if (!active) {
      active = new Map();
      activeReleaseChecks.set(scope, active);
    }
    const pending = active.get(engine);
    if (pending) {
      if (force) pending.force = true;
      return pending.result;
    }
    // Install the check before reading metadata. A force arriving during that read upgrades it.
    const check: ReleaseCheck = {
      force,
      result: Promise.resolve().then(() => this.checkRelease(engine, check, active)),
    };
    active.set(engine, check);
    return check.result;
  }

  private async checkRelease(engine: Engine, check: ReleaseCheck, active: Map<Engine, ReleaseCheck>) {
    const releaseName = engine === 'kimi' ? 'kimi-cli' : engine === 'grok' ? 'grok-cli' : engine === 'claude' ? 'claude-cli' : 'codex-cli';
    const cacheKey = `github_release_${releaseName}`;
    try {
      const cached = await this.settings.getWithMeta(cacheKey);
      const cachedAgeSeconds = cached.value && cached.updatedAt
        ? (Date.now() - (parseIso(cached.updatedAt)?.getTime() ?? 0)) / 1000 : null;
      if (!check.force && cachedAgeSeconds !== null && cachedAgeSeconds < CACHE_TTL_SECONDS) {
        const parsed = this.safeParse(cached.value!);
        if (parsed) return parsed;
      }
      const fresh = await this.fetchUpstream(releaseName);
      if (fresh) {
        await this.settings.set(cacheKey, JSON.stringify(fresh), { publish: false });
        return { ...fresh, cached: false };
      }
      if (!cached.value) return null;
      // Preserve the timestamp so an upstream outage remains visible in VersionSnapshot.
      this.log?.warn?.({
        name: releaseName,
        cache_key: cacheKey,
        stale_seconds: cachedAgeSeconds === null ? null : Math.round(cachedAgeSeconds),
        ttl_seconds: CACHE_TTL_SECONDS,
      }, 'upstream release fetch failed; serving stale cached version');
      return this.safeParse(cached.value);
    } finally {
      active.delete(engine);
    }
  }

  private safeParse(raw: string): AvailableRelease | null {
    try {
      const parsed = JSON.parse(raw) as AvailableRelease;
      return { ...parsed, cached: true };
    } catch {
      return null;
    }
  }

  private async fetchUpstream(name: string): Promise<AvailableRelease | null> {
    if (name === 'kimi-cli') {
      try {
        const response = await fetch('https://code.kimi.com/kimi-code/latest', { redirect: 'follow', signal: AbortSignal.timeout(10000) });
        if (!response.ok) return null;
        const version = normalizeVersion((await response.text()).trim());
        if (!version || !isSupportedKimiVersion(version)) return null;
        return { name, version, url: `https://code.kimi.com/kimi-code/binaries/${version}/manifest.json`, published_at: null, fetched_at: nowIso(), cached: false };
      } catch { return null; }
    }
    // Claude Code ships on npm, not GitHub.
    if (name === 'claude-cli') return this.fetchNpm('@anthropic-ai/claude-code', name);
    if (name === 'grok-cli') return this.fetchNpm('@xai-official/grok', name);

    const repo = 'openai/codex';
    const url = `https://api.github.com/repos/${repo}/releases/latest`;
    try {
      const ac = new AbortController();
      const timer = setTimeout(() => ac.abort(), 5000);
      let resp: Response | null = null;
      try {
        resp = await fetch(url, {
          headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'codex-orchestrator' },
          signal: ac.signal,
        });
      } catch (err) {
        this.log?.warn?.({ err, name }, 'github release fetch failed');
        resp = null;
      } finally {
        clearTimeout(timer);
      }
      if (!resp || !resp.ok) return null;
      const json = (await resp.json()) as {
        tag_name?: string;
        name?: string;
        html_url?: string;
        published_at?: string;
      };
      const version = normalizeVersion(json.name) ?? normalizeVersion(json.tag_name);
      if (!version || !isSemanticVersion(version)) return null;
      return {
        name,
        version,
        url: json.html_url ?? null,
        published_at: json.published_at ?? null,
        fetched_at: nowIso(),
        cached: false,
      };
    } catch (err) {
      this.log?.warn?.({ err, name }, 'github release fetch errored');
      return null;
    }
  }

  private async fetchNpm(pkg: string, name: string): Promise<AvailableRelease | null> {
    const encoded = pkg.startsWith('@') ? pkg.replace('/', '%2F') : pkg;
    const url = `https://registry.npmjs.org/${encoded}/latest`;
    try {
      const ac = new AbortController();
      const timer = setTimeout(() => ac.abort(), 5000);
      let resp: Response | null = null;
      try {
        resp = await fetch(url, {
          headers: { Accept: 'application/json', 'User-Agent': 'codex-orchestrator' },
          signal: ac.signal,
        });
      } catch (err) {
        this.log?.warn?.({ err, pkg }, 'npm release fetch failed');
        resp = null;
      } finally {
        clearTimeout(timer);
      }
      if (!resp || !resp.ok) return null;
      const json = (await resp.json()) as { version?: string };
      const version = normalizeVersion(json.version);
      if (!version || !isSemanticVersion(version) || (name === 'grok-cli' && !isSupportedGrokVersion(version))) return null;
      return {
        name,
        version,
        url: `https://www.npmjs.com/package/${pkg}/v/${version}`,
        published_at: null,
        fetched_at: nowIso(),
        cached: false,
      };
    } catch (err) {
      this.log?.warn?.({ err, pkg }, 'npm release fetch errored');
      return null;
    }
  }

  async setCodexVersionLock(
    value: string | null,
  ): Promise<{ locked_version: string | null; locked_at: string | null }> {
    if (value === null) {
      await this.settings.delete('client_version_lock');
    } else {
      await this.settings.set('client_version_lock', value);
    }
    wsPublisher.publish('settings.changed', { key: 'client_version_lock' });
    const meta = await this.settings.getWithMeta('client_version_lock');
    return { locked_version: meta.value, locked_at: meta.updatedAt };
  }

  async setClaudeVersionLock(
    value: string | null,
  ): Promise<{ locked_version: string | null; locked_at: string | null }> {
    if (value === null) {
      await this.settings.delete('client_version_lock_claude');
    } else {
      await this.settings.set('client_version_lock_claude', value);
    }
    wsPublisher.publish('settings.changed', { key: 'client_version_lock_claude' });
    const meta = await this.settings.getWithMeta('client_version_lock_claude');
    return { locked_version: meta.value, locked_at: meta.updatedAt };
  }
  async setGrokVersionLock(
    value: string | null,
  ): Promise<{ locked_version: string | null; locked_at: string | null }> {
    if (value === null) {
      await this.settings.delete('client_version_lock_grok');
    } else {
      await this.settings.set('client_version_lock_grok', value);
    }
    wsPublisher.publish('settings.changed', { key: 'client_version_lock_grok' });
    const meta = await this.settings.getWithMeta('client_version_lock_grok');
    return { locked_version: meta.value, locked_at: meta.updatedAt };
  }
  async setKimiVersionLock(
    value: string | null,
  ): Promise<{ locked_version: string | null; locked_at: string | null }> {
    if (value === null) {
      await this.settings.delete('client_version_lock_kimi');
    } else {
      await this.settings.set('client_version_lock_kimi', value);
    }
    wsPublisher.publish('settings.changed', { key: 'client_version_lock_kimi' });
    const meta = await this.settings.getWithMeta('client_version_lock_kimi');
    return { locked_version: meta.value, locked_at: meta.updatedAt };
  }
}

export function isSupportedGrokVersion(version: string): boolean {
  if (!isSemanticVersion(version)) return false;
  const compared = comparableVersion(version);
  const minimum = comparableVersion(GROK_MIN_CLIENT_VERSION);
  return compared > minimum || (compared === minimum && !version.split('+', 1)[0]!.includes('-'));
}

/** Resolve an older stored pin to the supported floor without rewriting its history. */
export function coerceGrokVersionToMinimum(version: string): string {
  return isSemanticVersion(version) && !isSupportedGrokVersion(version)
    ? GROK_MIN_CLIENT_VERSION
    : version;
}

export function isSemanticVersion(s: string): boolean {
  return /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/.test(s);
}

/**
 * Raises an explicit Codex pin below CODEX_MIN_CLIENT_VERSION up to it; pins
 * at or above the floor are returned unchanged. Expects an already-normalized
 * semver (prerelease/build tails are ignored for the comparison).
 */
export function coerceCodexVersionToMinimum(normalized: string): string {
  return comparableVersion(normalized) < comparableVersion(CODEX_MIN_CLIENT_VERSION)
    ? CODEX_MIN_CLIENT_VERSION
    : normalized;
}

// Zero-pads each numeric segment so plain string compare orders versions.
function comparableVersion(version: string): string {
  return version
    .replace(/[-+].*$/, '')
    .split('.')
    .map((part) => part.padStart(6, '0'))
    .join('.');
}

export function normalizeVersion(s: string | null | undefined): string | null {
  if (s === null || s === undefined) return null;
  const trimmed = String(s).trim();
  if (trimmed === '') return null;
  return trimmed.match(/\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?/)?.[0] ?? trimmed.replace(/^v/i, '');
}

export function isSupportedKimiVersion(version: string): boolean {
  if (!isSemanticVersion(version)) return false;
  const compared = comparableVersion(version);
  const minimum = comparableVersion(KIMI_MIN_CLIENT_VERSION);
  return compared > minimum || (compared === minimum && !version.split('+', 1)[0]!.includes('-'));
}

/** Resolve an older stored pin to the supported floor without rewriting its history. */
export function coerceKimiVersionToMinimum(version: string): string {
  return isSemanticVersion(version) && !isSupportedKimiVersion(version)
    ? KIMI_MIN_CLIENT_VERSION
    : version;
}
