import type { OwnerStateSnapshot } from '../control-plane/state/store.js';
import type { OwnerWorkObligation } from './owner-worker.js';
import type { Engine } from '../util/engine.js';
import { engineDisabled } from '../services/engine-switch/flags.js';
import { GROK_USAGE_INTERVAL_MS } from '../services/grok-usage.js';
import { KIMI_USAGE_INTERVAL_MS } from '../services/kimi-usage.js';
import { RESET_READ_GRACE_MS } from '../services/account-selection.js';
import { claudeUsageReadDueAt, claudeUsageReadKey, parseClaudeUsageReadState } from '../services/claude-usage-read.js';
import { claudeModelAccessDueAt, claudeModelAccessStateOf, modelAccessMismatch } from '../services/claude-model-access.js';
import { MATTPOCOCK_STATE_KEY } from '../services/mattpocock-skills.js';
import { FEEDBACK_CONFIG_KEY, FEEDBACK_MODE_KEY } from '../services/feedback/contract.js';
import type { BuildIdentity } from '../services/feedback/build-identity.js';
import { sha256Hex } from '../security/hash.js';

const enabled = (snapshot: OwnerStateSnapshot, engine: Engine) => !engineDisabled(snapshot, engine);
const stamp = (value: string | null | undefined) => (value ? Date.parse(value) : NaN);
export function grokUsageObligations(snapshot: OwnerStateSnapshot): OwnerWorkObligation[] {
  if (!enabled(snapshot, 'grok')) return [];
  return snapshot.accounts
    .all()
    .filter(
      (account) => account.engine === 'grok' && account.state === 'enabled' && !account.mergedIntoAccountId,
    )
    .map((account) => {
      const previous = snapshot.table('grokUsageSnapshots').get(account.id);
      const checked = stamp(previous?.checkedAt);
      return {
        key: String(account.id),
        revision: `${account.updatedAt}:${previous?.checkedAt ?? 'new'}`,
        dueAt: Number.isFinite(checked) ? checked + GROK_USAGE_INTERVAL_MS : 0,
      };
    });
}
export function kimiUsageObligations(snapshot: OwnerStateSnapshot): OwnerWorkObligation[] {
  if (!enabled(snapshot, 'kimi')) return [];
  return snapshot.accounts
    .all()
    .filter(
      (account) => account.engine === 'kimi' && account.state === 'enabled' && !account.mergedIntoAccountId,
    )
    .map((account) => {
      const previous = snapshot.table('kimiUsageSnapshots').get(account.id);
      const checked = stamp(previous?.checkedAt);
      return {
        key: String(account.id),
        revision: `${account.updatedAt}:${previous?.checkedAt ?? 'new'}`,
        dueAt: Number.isFinite(checked) ? checked + KIMI_USAGE_INTERVAL_MS : 0,
      };
    });
}
/**
 * Claude accounts whose newest reading has a window that reset more than the
 * grace ago with nothing newer since (`claude-usage-read.ts`). Deadline-driven:
 * every account with a known reset has one obligation at reset + grace; a newer
 * report, a recorded attempt (backoff) or a new login changes the revision.
 */
export function claudeUsageReadObligations(snapshot: OwnerStateSnapshot): OwnerWorkObligation[] {
  if (!enabled(snapshot, 'claude')) return [];
  return snapshot.accounts
    .all()
    .filter(
      (account) => account.engine === 'claude' && account.state === 'enabled' && !account.mergedIntoAccountId,
    )
    .flatMap((account) => {
      const row =
        [...snapshot.table('claudeUsageSnapshots').by('accountId', account.id)].sort((a, b) => b.id - a.id)[0] ?? null;
      const state = parseClaudeUsageReadState(snapshot.table('versions').get(claudeUsageReadKey(account.id))?.version);
      const payloadId = account.payloadId ?? null;
      const dueAt = claudeUsageReadDueAt({ row, payloadId, state });
      return dueAt === null || !row
        ? []
        : [{ key: String(account.id), revision: `${row.id}:${payloadId ?? 'none'}:${state?.attempted_at ?? 'none'}`, dueAt }];
    });
}
/**
 * Claude accounts whose current canonical head has no model-list reading yet,
 * or whose last reading was inconclusive and its backoff ran out
 * (`claude-model-access.ts`): one read per head, never a periodic poll.
 */
export function claudeModelAccessObligations(snapshot: OwnerStateSnapshot): OwnerWorkObligation[] {
  if (!enabled(snapshot, 'claude')) return [];
  return snapshot.accounts
    .all()
    .filter(
      (account) => account.engine === 'claude' && account.state === 'enabled' && !account.mergedIntoAccountId,
    )
    .flatMap((account) => {
      const state = claudeModelAccessStateOf(snapshot, account.id);
      const payloadId = account.payloadId ?? null;
      // A decisive reading the flag does not follow is due at once (applied without a read).
      const dueAt = modelAccessMismatch(account, state) ? 0 : claudeModelAccessDueAt({ payloadId, state });
      return dueAt === null
        ? []
        : [{ key: String(account.id), revision: `${payloadId ?? 'none'}:${state?.checked_at ?? 'none'}:${account.cvpVerified ? 1 : 0}`, dueAt }];
    });
}
export function chatGptUsageObligations(
  snapshot: OwnerStateSnapshot,
  intervalMs: number,
): OwnerWorkObligation[] {
  if (!enabled(snapshot, 'codex')) return [];
  const accounts = snapshot.accounts
    .all()
    .filter(
      (account) => account.engine === 'codex' && account.state === 'enabled' && !account.mergedIntoAccountId,
    );
  const ids: Array<number | null> = accounts.map((account) => account.id);
  if (
    !ids.length &&
    snapshot
      .table('authCanonicalHeads')
      .all()
      .some((row) => row.engine === 'codex')
  )
    ids.push(null);
  return ids.map((id) => {
    const previous = snapshot
      .table('chatgptUsageSnapshots')
      .all()
      .filter((row) => row.accountId === id)
      .sort((a, b) => b.fetchedAt.localeCompare(a.fetchedAt) || b.id - a.id)[0];
    const fetched = stamp(previous?.fetchedAt);
    const eligible = stamp(previous?.nextEligibleAt);
    // A window that resets before the next interval is read again just after
    // its reset (`RESET_READ_GRACE_MS`), so a passed reset is not shown as the
    // old figure for up to one interval. Only resets after the reading count:
    // an earlier one says nothing about when the reading goes out of date.
    const resets = [previous?.primaryResetAt, previous?.secondaryResetAt]
      .map(stamp)
      .filter((at) => Number.isFinite(at) && at > fetched);
    const next = Math.min(fetched + intervalMs, ...resets.map((at) => at + RESET_READ_GRACE_MS));
    return {
      key: id === null ? 'canonical' : String(id),
      revision: String(previous?.id ?? 'new'),
      dueAt:
        previous && Number.isFinite(fetched)
          ? Math.max(next, Number.isFinite(eligible) ? eligible : fetched + 300_000)
          : 0,
    };
  });
}
export function skillSourceObligations(snapshot: OwnerStateSnapshot): OwnerWorkObligation[] {
  const raw = snapshot.setting(MATTPOCOCK_STATE_KEY);
  if (!raw) return [];
  const state = JSON.parse(raw) as { enabled?: boolean; auto_update?: boolean; last_checked_at?: string };
  if (!state.enabled || !state.auto_update) return [];
  const checked = stamp(state.last_checked_at);
  return [
    {
      key: 'mattpocock',
      revision: sha256Hex(raw),
      dueAt: Number.isFinite(checked) ? checked + 6 * 60 * 60_000 : 0,
    },
  ];
}
export function feedbackObligations(
  snapshot: OwnerStateSnapshot,
  identity: BuildIdentity,
): OwnerWorkObligation[] {
  const claims = snapshot
    .table('feedbackItems')
    .all()
    .flatMap((row) =>
      row.status === 'in_progress' && row.claimExpiresAt
        ? [{ key: `claim:${row.id}`, revision: String(row.version), dueAt: Date.parse(row.claimExpiresAt) }]
        : [],
    );
  if (
    !['1', 'true', 'yes', 'on'].includes(snapshot.setting('feedback_enabled')?.toLowerCase() ?? '') ||
    ['1', 'true', 'yes', 'on'].includes(snapshot.setting('api_disabled')?.toLowerCase() ?? '')
  )
    return claims;
  if (snapshot.setting(FEEDBACK_MODE_KEY) !== 'user') return claims;
  const raw = snapshot.setting(FEEDBACK_CONFIG_KEY);
  const config = raw ? (JSON.parse(raw) as { runner_enabled?: boolean }) : {};
  if (!config.runner_enabled) return claims;
  const lease = snapshot.setting('feedback_runner_lease');
  const until = lease ? stamp((JSON.parse(lease) as { until?: string }).until) : NaN;
  return [
    ...claims,
    ...snapshot
      .table('feedbackPipeline')
      .all()
      .flatMap((row) => {
        const work: OwnerWorkObligation[] =
          identity.commit &&
          !identity.dirty &&
          row.versionState === 'old_version' &&
          row.testedCommit !== identity.commit
            ? [{ key: `build:${row.feedbackId}`, revision: identity.commit, dueAt: 0 }]
            : [];
        const due = stamp(row.nextAttemptAt);
        if (!Number.isFinite(due)) return work;
        const rowLease = stamp(row.leaseExpiresAt);
        return [
          ...work,
          {
            key: row.feedbackId,
            revision: `${row.updatedAt}:${row.leaseToken ?? ''}:${row.nextAttemptAt}`,
            dueAt: Math.max(
              due,
              Number.isFinite(until) ? until : 0,
              Number.isFinite(rowLease) ? rowLease : 0,
            ),
          },
        ];
      }),
  ];
}
