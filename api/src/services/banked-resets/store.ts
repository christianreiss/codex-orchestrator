import { eq, inArray } from 'drizzle-orm';
import type { Database } from '../../db/client.js';
import { providerBankedResets, versions } from '../../db/schema.js';
import { mutateOwnerState, ownerRuntimeFor } from '../../control-plane/state/runtime.js';
import { persistAuditLog } from '../audit-log.js';
import type { BankedResetGrant, BankedResetKind, BankedResetStatus } from './claude.js';

export type BankedResetRow = typeof providerBankedResets.$inferSelect;
export type BankedResetSource = 'host' | 'server_read';

/**
 * Durable per-account record of the last banked-reset read, in `versions`
 * (`banked_resets_read:<account id>`). `checked_at` is the last answer that
 * carried the block; `eligible_at` the last one that listed the account's
 * grants (an ineligible answer says nothing about them).
 */
export interface BankedResetReadState {
  checked_at: string;
  eligible_at: string | null;
  source: BankedResetSource;
  eligible: boolean;
  ineligible_reason: string | null;
  at_limit: boolean;
  cooldown_until: string | null;
  weekly_resets_at: string | null;
}

export const bankedResetReadKey = (accountId: number) => `banked_resets_read:${accountId}`;

export function parseBankedResetReadState(raw: string | null | undefined): BankedResetReadState | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as BankedResetReadState;
    return parsed && typeof parsed === 'object' && typeof parsed.checked_at === 'string' ? parsed : null;
  } catch {
    return null;
  }
}

/** Every stored grant and read record, for the given accounts (all when omitted). */
export async function readBankedResets(
  reader: Pick<Database, 'select'>,
  accountIds?: readonly number[],
): Promise<{ rows: BankedResetRow[]; reads: Map<number, BankedResetReadState> }> {
  const ids = accountIds ? [...new Set(accountIds)] : null;
  const reads = new Map<number, BankedResetReadState>();
  if (ids && !ids.length) return { rows: [], reads };
  const owner = ownerRuntimeFor(reader as Database);
  if (owner) {
    const snapshot = owner.state.snapshot();
    const table = snapshot.table('providerBankedResets');
    const rows = ids ? ids.flatMap((id) => [...table.by('accountId', id)]) : [...table.all()];
    const versionsTable = snapshot.table('versions');
    for (const id of ids ?? [...new Set(rows.map((r) => r.accountId))]) {
      const state = parseBankedResetReadState(versionsTable.get(bankedResetReadKey(id))?.version);
      if (state) reads.set(id, state);
    }
    return { rows: rows as BankedResetRow[], reads };
  }
  const rows = await reader
    .select()
    .from(providerBankedResets)
    .where(ids ? inArray(providerBankedResets.accountId, ids) : undefined);
  const keyIds = ids ?? [...new Set(rows.map((r) => r.accountId))];
  if (keyIds.length) {
    const stored = await reader
      .select({ name: versions.name, version: versions.version })
      .from(versions)
      .where(inArray(versions.name, keyIds.map(bankedResetReadKey)));
    for (const row of stored) {
      const state = parseBankedResetReadState(row.version);
      if (state) reads.set(Number(row.name.slice('banked_resets_read:'.length)), state);
    }
  }
  return { rows, reads };
}

export interface BankedResetSpend {
  grant_key: string;
  label: string;
  kind: BankedResetKind;
  resets_left_before: number;
  resets_left: number;
  weekly_resets_at_before: string | null;
  weekly_resets_at: string | null;
}

export interface ApplyBankedResetsResult {
  /** Grants whose remaining count fell since the last reading (a reset was used). */
  spent: BankedResetSpend[];
  /** Grants listed for the first time. */
  added: string[];
  /** Anything the console shows changed. */
  changed: boolean;
}

const flag = (v: boolean) => (v ? 1 : 0);

function grantRow(
  accountId: number,
  engine: string,
  grant: BankedResetGrant,
  source: BankedResetSource,
  hostId: number | null,
  at: string,
  prior: BankedResetRow | undefined,
): BankedResetRow {
  return {
    accountId,
    grantKey: grant.grantKey,
    engine,
    label: grant.label,
    kind: grant.kind,
    clears: grant.clears,
    percentUsed: grant.percentUsed,
    resetsTotal: grant.resetsTotal,
    resetsLeft: grant.resetsLeft,
    startsAt: grant.startsAt,
    endsAt: grant.endsAt,
    paused: flag(grant.paused),
    usableNow: flag(grant.usableNow),
    useRequiresLimit: flag(grant.useRequiresLimit),
    unavailableReason: grant.unavailableReason,
    source,
    hostId,
    firstSeenAt: prior?.firstSeenAt ?? at,
    lastSeenAt: at,
  };
}

/** What the console shows of a grant; a reading that changes none of it is not news. */
const shown = (row: BankedResetRow | undefined) =>
  row
    ? JSON.stringify([row.label, row.kind, row.resetsTotal, row.resetsLeft, row.startsAt, row.endsAt, row.paused, row.usableNow, row.unavailableReason])
    : '';

/**
 * Stores one banked-reset answer for an account. An ineligible answer only
 * updates the read record; an eligible one upserts every listed grant. A grant
 * the provider stopped listing keeps its row (its `last_seen_at` then trails
 * the read record's `eligible_at`). A fall in `resets_left` is a spent reset and
 * leaves an `accounts.banked_reset.used` audit line, with the weekly reset
 * before and after, so the paper trail shows whether spending moved the window.
 */
export async function applyBankedResetReading(
  db: Database,
  input: {
    accountId: number;
    engine: string;
    status: BankedResetStatus;
    source: BankedResetSource;
    hostId: number | null;
    at?: number;
  },
): Promise<ApplyBankedResetsResult> {
  const at = new Date(input.at ?? Date.now()).toISOString();
  const { accountId, engine, status, source, hostId } = input;

  const plan = (priorRows: readonly BankedResetRow[], priorState: BankedResetReadState | null) => {
    const byKey = new Map(priorRows.map((r) => [r.grantKey, r]));
    const state: BankedResetReadState = {
      checked_at: at,
      eligible_at: status.eligible ? at : (priorState?.eligible_at ?? null),
      source,
      eligible: status.eligible,
      ineligible_reason: status.ineligibleReason,
      at_limit: status.atLimit,
      cooldown_until: status.cooldownUntil,
      weekly_resets_at: status.weeklyResetsAt ?? priorState?.weekly_resets_at ?? null,
    };
    const rows = status.eligible
      ? status.grants.map((g) => grantRow(accountId, engine, g, source, hostId, at, byKey.get(g.grantKey)))
      : [];
    const spent: BankedResetSpend[] = [];
    const added: string[] = [];
    let changed = !priorState || priorState.eligible !== state.eligible;
    for (const row of rows) {
      const prior = byKey.get(row.grantKey);
      if (!prior) added.push(row.grantKey);
      else if (row.resetsLeft < prior.resetsLeft)
        spent.push({
          grant_key: row.grantKey,
          label: row.label,
          kind: row.kind,
          resets_left_before: prior.resetsLeft,
          resets_left: row.resetsLeft,
          weekly_resets_at_before: priorState?.weekly_resets_at ?? null,
          weekly_resets_at: status.weeklyResetsAt,
        });
      if (shown(prior) !== shown(row)) changed = true;
    }
    if (status.eligible) {
      const listed = new Set(rows.map((r) => r.grantKey));
      if (priorRows.some((r) => !listed.has(r.grantKey) && priorState?.eligible_at && r.lastSeenAt >= priorState.eligible_at))
        changed = true;
    }
    return { state, rows, spent, added, changed };
  };

  const stateRow = (state: BankedResetReadState) => ({
    name: bankedResetReadKey(accountId),
    version: JSON.stringify(state),
    updatedAt: at,
  });
  const auditRows = (spent: BankedResetSpend[]) =>
    spent.map((s) => ({
      hostId,
      action: 'accounts.banked_reset.used',
      details: JSON.stringify({ account_id: accountId, engine, source, ...s }),
      createdAt: at,
    }));

  const owner = ownerRuntimeFor(db);
  if (owner) {
    let result: ApplyBankedResetsResult = { spent: [], added: [], changed: false };
    await mutateOwnerState(owner, {
      kind: 'usage.banked_resets',
      payload: { account_id: accountId, engine, source, eligible: status.eligible, grants: status.grants.length },
      prepare(ctx) {
        const priorRows = [...ctx.snapshot.table('providerBankedResets').by('accountId', accountId)] as BankedResetRow[];
        const priorState = parseBankedResetReadState(ctx.snapshot.table('versions').get(bankedResetReadKey(accountId))?.version);
        const next = plan(priorRows, priorState);
        result = { spent: next.spent, added: next.added, changed: next.changed };
        const versionRow = stateRow(next.state);
        ctx.draft.upsert('versions', versionRow);
        for (const row of next.rows) ctx.draft.upsert('providerBankedResets', row);
        ctx.write(async (tx) => {
          await tx
            .insert(versions)
            .values(versionRow)
            .onDuplicateKeyUpdate({ set: { version: versionRow.version, updatedAt: versionRow.updatedAt } });
          for (const row of next.rows) {
            const { accountId: _a, grantKey: _g, firstSeenAt: _f, ...set } = row;
            await tx.insert(providerBankedResets).values(row).onDuplicateKeyUpdate({ set });
          }
          for (const line of auditRows(next.spent)) await persistAuditLog(tx, line);
        });
        return null;
      },
    });
    return result;
  }

  const prior = await db.select().from(providerBankedResets).where(eq(providerBankedResets.accountId, accountId));
  const priorRaw = (
    await db.select({ version: versions.version }).from(versions).where(eq(versions.name, bankedResetReadKey(accountId)))
  )[0]?.version;
  const next = plan(prior, parseBankedResetReadState(priorRaw));
  const versionRow = stateRow(next.state);
  await db
    .insert(versions)
    .values(versionRow)
    .onDuplicateKeyUpdate({ set: { version: versionRow.version, updatedAt: versionRow.updatedAt } });
  for (const row of next.rows) {
    const { accountId: _a, grantKey: _g, firstSeenAt: _f, ...set } = row;
    await db.insert(providerBankedResets).values(row).onDuplicateKeyUpdate({ set });
  }
  for (const line of auditRows(next.spent)) await persistAuditLog(db, line);
  return { spent: next.spent, added: next.added, changed: next.changed };
}
