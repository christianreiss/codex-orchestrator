import { wireUtcDateTime } from '../../util/wire-datetime.js';
import { z } from 'zod';

export const daemonSettingsSchema = z
  .object({
    enabled: z.boolean().default(false),
    // Optional on input: legacy PUT clients must not clear stored residence.
    resident_enabled: z.boolean().optional(),
    lifetime_minutes: z.number().int().min(1).max(10080).nullable().optional(),
    expires_at: wireUtcDateTime.nullable().optional(),
    username: z
      .string()
      .regex(/^[a-z_][a-z0-9_-]*[$]?$/i)
      .max(64)
      .default('root'),
    default_cwd: z
      .string()
      .max(1024)
      .refine((v) => v === '' || (v.startsWith('/') && !v.includes('\0')), 'Use an absolute directory')
      .default(''),
    max_parallel: z.number().int().min(1).max(64).default(8),
    idle_minutes: z.number().int().min(1).max(1440).default(60),
    question_minutes: z.number().int().min(1).max(10080).default(1440),
  })
  .strict();
export type DaemonSettings = z.infer<typeof daemonSettingsSchema> & {
};
export interface DaemonRuntime {
  instance_id: string;
  generation: string;
  username: string;
  version: string;
  heartbeat_at: string;
  connected: boolean;
  engines: string[];
  error: string | null;
  /** Hello capability (cxx 0.9.146+): the wrapper passes per-session permission modes. */
  permission_mode_version?: number;
  /** Hello capability (cxx 1.1.9+): the wrapper passes a per-session reasoning effort. */
  effort_version?: number;
}
export interface DaemonHealth {
  state: 'disabled' | 'green' | 'yellow' | 'red';
  reasons: string[];
  /** When the daemon connected, or once it is gone when it was last connected. */
  heartbeat_at: string | null;
  used_slots: number;
  max_slots: number;
  evaluated_at: string;
  /** The daemon's open connection decides, so this health does not age. */
  presence_source?: 'connection';
}
/** A lost connection may come back for this long (an update, a restart); after that the daemon is gone. */
export const DAEMON_GONE_MS = 5 * 60_000;
/** Nobody on the host would take a start right now. */
export const daemonDisconnected = (health: Pick<DaemonHealth, 'reasons'>) =>
  health.reasons.some((reason) => ['reconnecting', 'heartbeat_expired', 'installation_pending'].includes(reason));
export function daemonHealth(
  settings: DaemonSettings,
  runtime: DaemonRuntime | null,
  enabledAt: string | null,
  used: number,
  engines: string[],
  now = Date.now(),
  connectionOwned = false,
  /** This server has been up long enough for every daemon to have come back (`ownerSettled`). */
  settled = true,
): DaemonHealth {
  const result: DaemonHealth = {
    state: 'green',
    reasons: [],
    heartbeat_at: runtime?.heartbeat_at ?? null,
    used_slots: used,
    max_slots: settings.max_parallel,
    evaluated_at: new Date(now).toISOString(),
    ...(connectionOwned ? { presence_source: 'connection' as const } : {}),
  };
  if (!settings.enabled) return { ...result, state: 'disabled' };
  const red: string[] = [],
    yellow: string[] = [];
  if (!runtime) {
    (enabledAt && now - Date.parse(enabledAt) >= 300_000 ? red : yellow).push('installation_pending');
  } else {
    const age = now - Date.parse(runtime.heartbeat_at);
    if (connectionOwned) {
      if (!runtime.connected) {
        if (settled && !(age < DAEMON_GONE_MS)) red.push('heartbeat_expired');
        else yellow.push('reconnecting');
      }
    }
    else if (!Number.isFinite(age) || age >= 90_000) red.push('heartbeat_expired');
    else if (!runtime.connected || age >= 45_000) yellow.push('reconnecting');
    if (runtime.error) red.push(runtime.error);
    if (runtime.username !== settings.username) red.push('service_user_mismatch');
    const ready = engines.filter((e) => runtime.engines.includes(e));
    if (!ready.length) red.push('no_engine_ready');
    else if (ready.length < engines.length) yellow.push('engines_partially_ready');
  }
  if (used >= settings.max_parallel) yellow.push('busy');
  result.state = red.length ? 'red' : yellow.length ? 'yellow' : 'green';
  result.reasons = [...red, ...yellow];
  return result;
}
export const daemonStartSchema = z
  .object({
    host_id: z.number().int().positive(),
    engine: z.enum(['codex', 'claude', 'grok', 'kimi']),
    cwd: z.string().max(1024).optional(),
    title: z.string().trim().min(1).max(160),
    prompt: z.string().trim().min(1).max(100_000),
    client_message_id: z.guid(),
  })
  .strict();

/** Fixed deadline; reconnects and restarts never renew it. */
export function daemonExpired(settings: Pick<DaemonSettings, 'expires_at'>, now = Date.now()): boolean {
  if (!settings.expires_at) return false;
  const deadline = Date.parse(settings.expires_at);
  return !Number.isFinite(deadline) || deadline <= now;
}
export function daemonExecutionEnabled(settings: DaemonSettings): boolean {
  return settings.enabled && !daemonExpired(settings);
}

export function daemonResident(settings: DaemonSettings): boolean {
  return settings.resident_enabled === true || daemonExecutionEnabled(settings);
}

/**
 * Persistence belongs to the daemon's account, not the whole host: only that OS user may run a per-user relay or
 * have dormant agents resumed (docs/host-runtime-policy.md). Another user on a persistent host is a normal user.
 */
export function daemonResidentFor(settings: DaemonSettings, username: string): boolean {
  return daemonResident(settings) && settings.username === username;
}
