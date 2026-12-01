import type { Database } from '../../db/client.js';
import { readFleetEngineState } from '../engine-switch.js';
import { spanText } from '../quota-pace.js';
import { EARLY_RESET_SHOW_MS, earlyResetWindowWords, readEarlyReset, type EarlyResetRecord } from '../quota-reset-early.js';

/**
 * Off-schedule reset pushes (any engine): one push per device and detected
 * reset, `early:<account>:<detected_at ms>`, for a day after detection. Kind
 * `quota_reset`; like `banked_reset` only to devices with push protocol 3, so
 * an older app never spends the occasion on a kind it cannot show.
 */
export const EARLY_RESET_PUSH_PREFIX = 'early:';
export const EARLY_RESET_PUSH_KIND = 'quota_reset';

export interface EarlyResetAlert {
  accountId: number;
  detectedAt: number;
  expiresAt: string;
}

export const earlyResetSourceKey = (a: Pick<EarlyResetAlert, 'accountId' | 'detectedAt'>) =>
  `${EARLY_RESET_PUSH_PREFIX}${a.accountId}:${a.detectedAt}`;

export function parseEarlyResetSourceKey(key: string): Pick<EarlyResetAlert, 'accountId' | 'detectedAt'> | null {
  const m = /^early:(\d+):(\d+)$/.exec(key);
  return m ? { accountId: Number(m[1]), detectedAt: Number(m[2]) } : null;
}

const ENGINE_WORDS: Record<string, string> = { codex: 'Codex', claude: 'Claude', grok: 'Grok', kimi: 'Kimi' };
type Accounts = ReadonlyArray<{ id: number; engine: string; state: string }>;

/** Detected resets still to announce, over accounts of switched-on engines. */
export async function earlyResetAlerts(db: Pick<Database, 'select'>, accounts: Accounts, now = Date.now()): Promise<EarlyResetAlert[]> {
  const fleet: Record<string, boolean> = { ...(await readFleetEngineState(db)) };
  const out: EarlyResetAlert[] = [];
  for (const a of accounts) {
    if (a.state === 'removed' || fleet[a.engine] === false) continue;
    const record = await readEarlyReset(db, a.id, now);
    if (!record) continue;
    const at = Date.parse(record.detected_at);
    out.push({ accountId: a.id, detectedAt: at, expiresAt: new Date(at + EARLY_RESET_SHOW_MS).toISOString() });
  }
  return out;
}

/** e.g. "Work (Codex): the weekly limit is back at 0 % (was 62 %), 3 d 4 h before its scheduled reset." */
export function earlyResetSummary(label: string, engine: string, record: EarlyResetRecord): string {
  const observed = Date.parse(record.observed_at);
  const parts = record.resets.map((r) => {
    const ahead = Date.parse(r.scheduled_reset_at) - observed;
    return `the ${earlyResetWindowWords(r.window)} limit is back at ${r.after} % (was ${r.before} %)${Number.isFinite(ahead) && ahead > 0 ? `, ${spanText(ahead)} before its scheduled reset` : ''}`;
  });
  return `${label} (${ENGINE_WORDS[engine] ?? engine}): ${parts.join('; ')}.`;
}

/** FCM data, read fresh at send time; null (canceled) when the record is gone or a newer one replaced it. */
export async function earlyResetPushData(
  db: Pick<Database, 'select'>,
  job: { sourceKey: string },
  account: { id: number; engine: string; label: string; state: string } | undefined,
  now = Date.now(),
): Promise<Record<string, string> | null> {
  const key = parseEarlyResetSourceKey(job.sourceKey);
  if (!key || !account || account.state === 'removed' || key.accountId !== account.id) return null;
  if (({ ...(await readFleetEngineState(db)) } as Record<string, boolean>)[account.engine] === false) return null;
  const record = await readEarlyReset(db, account.id, now);
  if (!record || Date.parse(record.detected_at) !== key.detectedAt) return null;
  return {
    engine: account.engine,
    account_id: String(account.id),
    account_label: account.label,
    windows: record.resets.map((r) => r.window).join(','),
    detected_at: record.detected_at,
    conversation_key: `quota_reset:${account.engine}`,
    summary: earlyResetSummary(account.label, account.engine, record),
  };
}
