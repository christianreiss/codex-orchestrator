/**
 * Reads on the credential ledger (`auth_payloads`). A rotating login adds a row
 * every few minutes to hours, so no request may load the ledger: these return
 * the rows a question needs, without the encrypted bodies. A body is read by
 * id, one at a time (`credentialBodies`).
 */
import { and, asc, eq, getTableColumns, gt, inArray, isNull, ne, or } from 'drizzle-orm';
import type { Database } from '../db/client.js';
import { authPayloads } from '../db/schema.js';
import { canonicalState } from '../control-plane/streams/canonical-context.js';
import type { Engine } from '../util/engine.js';

const { body: _body, ...metadataColumns } = getTableColumns(authPayloads);
export type CredentialRow = Omit<typeof authPayloads.$inferSelect, 'body'>;
type Reader = Pick<Database, 'select'>;

const ofAccount = (accountId: number | undefined) =>
  accountId === undefined ? isNull(authPayloads.accountId) : eq(authPayloads.accountId, accountId);

/** The highest generation above `floor`, or `floor`; of one account, or of the whole engine. */
export async function highestGeneration(db: Reader, engine: Engine, floor: number, accountId?: number): Promise<number> {
  const table = canonicalState(db)?.table('authPayloads');
  const rows = table
    ? accountId === undefined ? table.by('engine', engine) : table.by('accountId', accountId)
    : await db
        .select({ generation: authPayloads.generation })
        .from(authPayloads)
        .where(and(eq(authPayloads.engine, engine), accountId === undefined ? undefined : eq(authPayloads.accountId, accountId), gt(authPayloads.generation, floor)));
  return rows.reduce((max, row) => Math.max(max, row.generation ?? 0), floor);
}

/** Rows of one lineage in `state`, or not in it, above a generation (null: any). */
export async function lineageRows(db: Reader, engine: Engine, accountId: number | undefined, filter: { state: string; not?: boolean; above?: number | null }): Promise<CredentialRow[]> {
  const above = filter.above ?? null;
  const rows = canonicalState(db)?.table('authPayloads').by('accountId', accountId ?? null) ?? await db
    .select(metadataColumns)
    .from(authPayloads)
    .where(and(
      eq(authPayloads.engine, engine),
      ofAccount(accountId),
      filter.not ? ne(authPayloads.verificationState, filter.state) : eq(authPayloads.verificationState, filter.state),
      above === null ? undefined : gt(authPayloads.generation, above),
    ));
  return rows.filter((row) => row.engine === engine && (row.verificationState === filter.state) !== (filter.not === true) && (above === null || (row.generation ?? 0) > above));
}

export interface CredentialMatch {
  /** Rows to return whatever they hold, e.g. the account heads. */
  ids?: readonly number[];
  /** Fingerprints of one credential under every key in use. */
  access?: readonly string[];
  refresh?: readonly string[];
  pair?: readonly string[];
  /** Also the rows written before fingerprints existed. */
  unfingerprinted?: boolean;
}

/** Rows of an engine that hold the credential, oldest first. */
export async function matchingCredentials(db: Reader, engine: Engine, match: CredentialMatch): Promise<CredentialRow[]> {
  const { ids = [], access = [], refresh = [], pair = [] } = match;
  const held = (value: string | null, of: readonly string[]) => value !== null && of.includes(value);
  const rows = canonicalState(db)?.table('authPayloads').by('engine', engine) ?? await db
    .select(metadataColumns)
    .from(authPayloads)
    .where(and(eq(authPayloads.engine, engine), or(
      ids.length ? inArray(authPayloads.id, [...ids]) : undefined,
      access.length ? inArray(authPayloads.accessFingerprint, [...access]) : undefined,
      refresh.length ? inArray(authPayloads.refreshFingerprint, [...refresh]) : undefined,
      pair.length ? inArray(authPayloads.pairFingerprint, [...pair]) : undefined,
      match.unfingerprinted ? isNull(authPayloads.fingerprintKid) : undefined,
    )))
    .orderBy(asc(authPayloads.id));
  return rows.filter((row) =>
    ids.includes(row.id) || held(row.accessFingerprint, access) || held(row.refreshFingerprint, refresh) || held(row.pairFingerprint, pair) || (match.unfingerprinted === true && !row.fingerprintKid));
}

export async function credentialBodies(db: Reader, ids: readonly number[]): Promise<Map<number, string | null>> {
  if (!ids.length) return new Map();
  const rows = await db.select({ id: authPayloads.id, body: authPayloads.body }).from(authPayloads).where(inArray(authPayloads.id, [...ids]));
  return new Map(rows.map((row) => [row.id, row.body]));
}
