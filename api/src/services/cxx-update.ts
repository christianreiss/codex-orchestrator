/**
 * The latest cxx self-update attempt of each host, as the host reported it.
 *
 * A host's cxx reports the phases of an update it runs (`started`,
 * `downloaded`, `verified`, `swapped`, or `failed` with a reason) to
 * `POST /host/cxx-update/report`. The server keeps one record per host in the
 * `versions` key/value table (`cxx_update_host_<id>`, no migration) and stamps
 * each phase with its own receipt time. The last step, the new version
 * running, is not reported: it is read from the host's recorded cxx version.
 * A host whose cxx predates the report sends nothing and has no record, so the
 * console shows no steps for it.
 */
import type { CxxUpdatePhase, CxxUpdateStatus, CxxUpdateView } from '../contracts/hosts.js';
import { ValidationError } from '../http/errors.js';
import { wsPublisher } from '../ws/publisher.js';
import type { SettingsService } from './settings.js';
import { compareWrapperVersions, hostRunningWrapperVersion } from './wrapper-rollout.js';

export const CXX_UPDATE_PHASES: readonly CxxUpdatePhase[] = ['started', 'downloaded', 'verified', 'swapped'];
export type { CxxUpdatePhase, CxxUpdateStatus, CxxUpdateView };

/** An unfinished attempt that stayed silent this long is shown as stalled, not as moving. */
export const CXX_UPDATE_STALL_MS = 30 * 60_000;

export const cxxUpdateKey = (hostId: number) => `cxx_update_host_${hostId}`;

/** What is stored per host. */
export interface CxxUpdateRecord {
  attempt_id: string;
  target_version: string;
  from_version: string | null;
  /** Receipt time of each reported phase. */
  reached: Partial<Record<CxxUpdatePhase, string>>;
  /** The last phase reached before the host reported a failure. */
  failed: { after: CxxUpdatePhase | null; reason: string; at: string } | null;
  started_at: string;
  updated_at: string;
}

export interface CxxUpdateReport {
  attempt_id: string;
  target_version: string;
  phase: CxxUpdatePhase | 'failed';
  reason: string | null;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const VERSION = /^[0-9A-Za-z][0-9A-Za-z.+_-]{0,63}$/;

export function validateCxxUpdateReport(body: unknown): CxxUpdateReport {
  if (body == null || typeof body !== 'object' || Array.isArray(body)) throw new ValidationError('Invalid cxx update report');
  const b = body as Record<string, unknown>;
  if (Object.keys(b).some((k) => !['attempt_id', 'target_version', 'phase', 'reason'].includes(k))) {
    throw new ValidationError('Invalid cxx update report fields');
  }
  if (typeof b.attempt_id !== 'string' || !UUID.test(b.attempt_id)) throw new ValidationError('attempt_id must be a UUID', { param: 'attempt_id' });
  if (typeof b.target_version !== 'string' || !VERSION.test(b.target_version)) throw new ValidationError('Invalid target_version', { param: 'target_version' });
  const phase = b.phase;
  if (typeof phase !== 'string' || !([...CXX_UPDATE_PHASES, 'failed'] as string[]).includes(phase)) {
    throw new ValidationError('phase must be started, downloaded, verified, swapped or failed', { param: 'phase' });
  }
  let reason: string | null = null;
  if (b.reason !== undefined && b.reason !== null && b.reason !== '') {
    if (typeof b.reason !== 'string') throw new ValidationError('reason must be text', { param: 'reason' });
    // Control characters out, one line, bounded: the console prints it.
    reason = [...b.reason].map((ch) => (ch.charCodeAt(0) < 32 || ch.charCodeAt(0) === 127 ? ' ' : ch)).join('').replace(/ +/g, ' ').trim().slice(0, 300) || null;
  }
  if (phase === 'failed' && !reason) reason = 'The host reported a failure without a reason.';
  return { attempt_id: b.attempt_id, target_version: b.target_version, phase: phase as CxxUpdateReport['phase'], reason: phase === 'failed' ? reason : null };
}

export function parseCxxUpdate(raw: string | null | undefined): CxxUpdateRecord | null {
  if (!raw) return null;
  try {
    const v = JSON.parse(raw) as Partial<CxxUpdateRecord>;
    if (typeof v.attempt_id !== 'string' || typeof v.target_version !== 'string' || typeof v.started_at !== 'string') return null;
    return {
      attempt_id: v.attempt_id,
      target_version: v.target_version,
      from_version: typeof v.from_version === 'string' ? v.from_version : null,
      reached: v.reached && typeof v.reached === 'object' ? v.reached : {},
      failed: v.failed && typeof v.failed === 'object' ? v.failed : null,
      started_at: v.started_at,
      updated_at: typeof v.updated_at === 'string' ? v.updated_at : v.started_at,
    };
  } catch {
    return null;
  }
}

const rank = (phase: CxxUpdatePhase) => CXX_UPDATE_PHASES.indexOf(phase);

/** The last phase a record reached, null when none. */
function lastReached(reached: CxxUpdateRecord['reached']): CxxUpdatePhase | null {
  let last: CxxUpdatePhase | null = null;
  for (const phase of CXX_UPDATE_PHASES) if (reached[phase]) last = phase;
  return last;
}

/**
 * The record after a report, or null when the report changes nothing: a phase
 * already reached, one that arrives after the attempt ended, or one of an
 * attempt that a newer one replaced (a different attempt id always replaces).
 */
export function applyCxxUpdateReport(
  previous: CxxUpdateRecord | null,
  report: CxxUpdateReport,
  now: string,
  fromVersion: string | null,
): CxxUpdateRecord | null {
  const same = previous && previous.attempt_id === report.attempt_id ? previous : null;
  const base: CxxUpdateRecord = same ?? {
    attempt_id: report.attempt_id,
    target_version: report.target_version,
    from_version: fromVersion,
    reached: {},
    failed: null,
    started_at: now,
    updated_at: now,
  };
  if (same && (same.failed || same.reached.swapped)) return null;
  if (report.phase === 'failed') {
    return { ...base, failed: { after: lastReached(base.reached), reason: report.reason ?? '', at: now }, updated_at: now };
  }
  if (same && same.reached[report.phase]) return null;
  // Reports arrive in order from one process; a skipped phase stays unreached rather than invented.
  if (same && lastReached(same.reached) && rank(report.phase) < rank(lastReached(same.reached)!)) return null;
  return { ...base, reached: { ...base.reached, [report.phase]: now }, updated_at: now };
}

/**
 * The console's view of a record. `runningVersion` is the highest cxx version
 * the host reported over any engine: when it reaches the target after the swap,
 * the new version is running.
 */
export function cxxUpdateView(record: CxxUpdateRecord | null, runningVersion: string | null, nowMs: number): CxxUpdateView | null {
  if (!record) return null;
  const reached: Record<CxxUpdatePhase, string | null> = {
    started: record.reached.started ?? null,
    downloaded: record.reached.downloaded ?? null,
    verified: record.reached.verified ?? null,
    swapped: record.reached.swapped ?? null,
  };
  const running = Boolean(reached.swapped) && !record.failed && runningVersion !== null && compareWrapperVersions(runningVersion, record.target_version) >= 0;
  const last = lastReached(record.reached);
  const status: CxxUpdateStatus = record.failed ? 'failed' : running ? 'running' : (last ?? 'started');
  const finished = status === 'failed' || status === 'running';
  const updatedMs = Date.parse(record.updated_at);
  return {
    attempt_id: record.attempt_id,
    target_version: record.target_version,
    from_version: record.from_version,
    status,
    reached,
    failed_after: record.failed?.after ?? null,
    reason: record.failed?.reason ?? null,
    started_at: record.started_at,
    updated_at: record.updated_at,
    stalled: !finished && Number.isFinite(updatedMs) && nowMs - updatedMs >= CXX_UPDATE_STALL_MS,
  };
}

/** The view for a host row; `setting` reads the settings snapshot. */
export function hostCxxUpdateView(
  setting: (name: string) => string | null | undefined,
  host: Parameters<typeof hostRunningWrapperVersion>[0] & { id: number },
  nowMs = Date.now(),
): CxxUpdateView | null {
  return cxxUpdateView(parseCxxUpdate(setting(cxxUpdateKey(host.id))), hostRunningWrapperVersion(host), nowMs);
}

/** Store one report of a host and tell the console. Returns whether it changed the record. */
export async function recordCxxUpdateReport(
  settings: SettingsService,
  host: Parameters<typeof hostRunningWrapperVersion>[0] & { id: number },
  report: CxxUpdateReport,
  now = new Date().toISOString(),
): Promise<{ recorded: boolean }> {
  const previous = parseCxxUpdate(await settings.getRaw(cxxUpdateKey(host.id)));
  const next = applyCxxUpdateReport(previous, report, now, hostRunningWrapperVersion(host));
  if (!next) return { recorded: false };
  await settings.set(cxxUpdateKey(host.id), JSON.stringify(next), { publish: false });
  wsPublisher.publish('host.cxx_update', { id: host.id, status: report.phase });
  return { recorded: true };
}
