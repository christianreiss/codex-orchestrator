import type { PoolConnection, RowDataPacket } from 'mysql2/promise';
import { Keyring } from '../security/keyring.js';
import { decrypt, encrypt } from '../security/secret-box.js';
import { credentialMetadata, inspectCredential } from './auth-generation.js';
import { isEngine } from '../util/engine.js';

/**
 * Re-encrypts everything an installation stores under one new key.
 *
 * Columns are discovered from the live schema instead of a maintained list: a
 * forgotten column would become unreadable the moment the old key is gone.
 * The whole run is one transaction, so a failure leaves the database entirely
 * on the old key. Callers must hold the offline owner lock.
 */

// 24 nonce bytes + 16 MAC bytes are 56 base64 characters; anything shorter is
// prose about the format, not an envelope.
const ENVELOPE = /sbox:v1:(?:kid=[^:"\\\s]+:)?[A-Za-z0-9+/]{54,}={0,2}/g;
const TEXT_TYPES = ['char', 'varchar', 'tinytext', 'text', 'mediumtext', 'longtext', 'json'];
const BATCH = 200;

export interface RewrapCounts {
  rewrapped: number;
  current: number;
  unreadable: number;
}

export interface RotationReport {
  envelopes: number;
  rewrapped: number;
  already_current: number;
  unreadable: Record<string, number>;
  columns: Record<string, number>;
  fingerprints_recomputed: number;
  fingerprints_cleared: number;
  credential_identities_remapped: number;
  committed: boolean;
}

export class RotationError extends Error {}

function open(envelope: string, keyring: Keyring): string | null {
  try {
    return decrypt(envelope, keyring);
  } catch {
    return null;
  }
}

/** Replaces every envelope in `text`, including envelopes inside decrypted bodies. */
export function rewrapText(text: string, from: Keyring, to: Keyring, counts: RewrapCounts): string {
  return text.replace(ENVELOPE, (envelope) => {
    const already = open(envelope, to);
    if (already !== null) {
      const inner = rewrapText(already, from, to, counts);
      counts.current += 1;
      return inner === already ? envelope : encrypt(inner, to);
    }
    const plaintext = open(envelope, from);
    if (plaintext === null) {
      counts.unreadable += 1;
      return envelope;
    }
    counts.rewrapped += 1;
    return encrypt(rewrapText(plaintext, from, to, counts), to);
  });
}

interface TableShape {
  name: string;
  columns: string[];
  primary: string[];
}

const q = (name: string) => `\`${name.replaceAll('`', '``')}\``;

async function textTables(connection: PoolConnection): Promise<TableShape[]> {
  const [columns] = await connection.query<RowDataPacket[]>(
    `SELECT c.TABLE_NAME AS t, c.COLUMN_NAME AS c
       FROM information_schema.COLUMNS c
       JOIN information_schema.TABLES b ON b.TABLE_SCHEMA = c.TABLE_SCHEMA AND b.TABLE_NAME = c.TABLE_NAME
      WHERE c.TABLE_SCHEMA = DATABASE() AND b.TABLE_TYPE = 'BASE TABLE'
        AND c.DATA_TYPE IN (?) AND c.GENERATION_EXPRESSION = ''
      ORDER BY c.TABLE_NAME, c.ORDINAL_POSITION`,
    [TEXT_TYPES],
  );
  const [keys] = await connection.query<RowDataPacket[]>(
    `SELECT TABLE_NAME AS t, COLUMN_NAME AS c FROM information_schema.KEY_COLUMN_USAGE
      WHERE TABLE_SCHEMA = DATABASE() AND CONSTRAINT_NAME = 'PRIMARY' ORDER BY TABLE_NAME, ORDINAL_POSITION`,
  );
  const tables = new Map<string, TableShape>();
  for (const row of columns) {
    const table: TableShape = tables.get(row.t) ?? { name: row.t, columns: [], primary: [] };
    table.columns.push(row.c);
    tables.set(row.t, table);
  }
  for (const row of keys) tables.get(row.t)?.primary.push(row.c);
  return [...tables.values()];
}

/** Visits every row holding an envelope. `visit` returns the columns to change. */
async function eachRow(
  connection: PoolConnection,
  table: TableShape,
  visit: (column: string, value: string) => string,
): Promise<void> {
  const holds = table.columns.map((column) => `${q(column)} LIKE '%sbox:v1:%'`).join(' OR ');
  if (!table.primary.length) {
    const [rows] = await connection.query<RowDataPacket[]>(`SELECT 1 FROM ${q(table.name)} WHERE ${holds} LIMIT 1`);
    if (rows.length) throw new RotationError(`table ${table.name} holds encrypted values but has no primary key`);
    return;
  }
  const primary = table.primary.map(q).join(', ');
  const [keys] = await connection.query<RowDataPacket[]>(`SELECT ${primary} FROM ${q(table.name)} WHERE ${holds}`);
  const match = table.primary.map((column) => `${q(column)} = ?`).join(' AND ');
  // JSON columns come back parsed; read every candidate as text instead.
  const text = table.columns.map((column, i) => `CAST(${q(column)} AS CHAR) AS v${i}`).join(', ');
  const aliased = table.primary.map((column, i) => `${q(column)} AS k${i}`).join(', ');
  for (let start = 0; start < keys.length; start += BATCH) {
    const batch = keys.slice(start, start + BATCH).map((row) => table.primary.map((column) => row[column]));
    const [rows] = await connection.query<RowDataPacket[]>(
      `SELECT ${aliased}, ${text} FROM ${q(table.name)} WHERE ${batch.map(() => `(${match})`).join(' OR ')}`,
      batch.flat(),
    );
    if (rows.length !== batch.length) throw new RotationError(`table ${table.name} changed during the rotation`);
    for (const row of rows) {
      const changed: Array<[string, string]> = [];
      table.columns.forEach((column, i) => {
        const value: unknown = row[`v${i}`];
        if (typeof value !== 'string' || !value.includes('sbox:v1:')) return;
        const next = visit(column, value);
        if (next !== value) changed.push([column, next]);
      });
      if (!changed.length) continue;
      await connection.query(
        `UPDATE ${q(table.name)} SET ${changed.map(([column]) => `${q(column)} = ?`).join(', ')} WHERE ${match}`,
        [...changed.map(([, value]) => value), ...table.primary.map((_, i) => row[`k${i}`])],
      );
    }
  }
}

/** Credential fingerprints are keyed by the encryption key, so they move with it. */
async function refingerprint(connection: PoolConnection, to: Keyring, report: RotationReport): Promise<void> {
  const [rows] = await connection.query<RowDataPacket[]>(
    'SELECT id, engine, body, pair_fingerprint AS pair FROM auth_payloads WHERE fingerprint_kid IS NOT NULL OR pair_fingerprint IS NOT NULL',
  );
  const moved = new Map<string, string>();
  for (const row of rows) {
    let identity: ReturnType<typeof inspectCredential> = null;
    const plaintext = row.body ? open(row.body, to) : null;
    if (plaintext !== null && isEngine(row.engine)) {
      try {
        identity = inspectCredential(JSON.parse(plaintext) as Record<string, unknown>, row.engine);
      } catch {
        identity = null;
      }
    }
    const next = identity ? credentialMetadata(identity, to.active()) : null;
    await connection.query(
      'UPDATE auth_payloads SET fingerprint_kid = ?, access_fingerprint = ?, refresh_fingerprint = ?, pair_fingerprint = ? WHERE id = ?',
      [next?.fingerprintKid ?? null, next?.accessFingerprint ?? null, next?.refreshFingerprint ?? null, next?.pairFingerprint ?? null, row.id],
    );
    if (next) {
      report.fingerprints_recomputed += 1;
      if (row.pair) moved.set(row.pair, next.pairFingerprint);
    } else report.fingerprints_cleared += 1;
  }
  const [accounts] = await connection.query<RowDataPacket[]>(
    "SELECT id, identity_key AS identity FROM provider_accounts WHERE identity_key LIKE 'credential:%'",
  );
  for (const account of accounts) {
    const next = moved.get(String(account.identity).slice('credential:'.length));
    if (!next) continue;
    await connection.query('UPDATE provider_accounts SET identity_key = ? WHERE id = ?', [`credential:${next}`, account.id]);
    report.credential_identities_remapped += 1;
  }
}

export async function rotateEncryptionKey(
  connection: PoolConnection,
  from: Keyring,
  to: Keyring,
  options: { dryRun?: boolean; allowUnreadable?: boolean; onTable?: (table: string, envelopes: number) => void } = {},
): Promise<RotationReport> {
  if (from.all().some((old) => Buffer.from(old.key).equals(Buffer.from(to.active().key))))
    throw new RotationError('the new key is already one of the configured keys');
  const report: RotationReport = {
    envelopes: 0, rewrapped: 0, already_current: 0, unreadable: {}, columns: {},
    fingerprints_recomputed: 0, fingerprints_cleared: 0, credential_identities_remapped: 0, committed: false,
  };
  await connection.beginTransaction();
  try {
    const tables = await textTables(connection);
    for (const table of tables) {
      const before = report.envelopes;
      await eachRow(connection, table, (column, value) => {
        const counts: RewrapCounts = { rewrapped: 0, current: 0, unreadable: 0 };
        const next = rewrapText(value, from, to, counts);
        const name = `${table.name}.${column}`;
        const total = counts.rewrapped + counts.current + counts.unreadable;
        report.envelopes += total;
        report.rewrapped += counts.rewrapped;
        report.already_current += counts.current;
        if (total) report.columns[name] = (report.columns[name] ?? 0) + total;
        if (counts.unreadable) report.unreadable[name] = (report.unreadable[name] ?? 0) + counts.unreadable;
        return next;
      });
      if (report.envelopes > before) options.onTable?.(table.name, report.envelopes - before);
    }
    const unreadable = Object.values(report.unreadable).reduce((sum, count) => sum + count, 0);
    if (unreadable && !options.allowUnreadable && !options.dryRun)
      throw new RotationError(`${unreadable} value(s) cannot be read with the current key: ${JSON.stringify(report.unreadable)}`);
    await refingerprint(connection, to, report);

    // Read everything back with the new key alone before it becomes the only one.
    let readable = 0;
    for (const table of tables) {
      await eachRow(connection, table, (column, value) => {
        const counts: RewrapCounts = { rewrapped: 0, current: 0, unreadable: 0 };
        rewrapText(value, from, to, counts);
        if (counts.rewrapped) throw new RotationError(`${table.name}.${column} still holds a value under the old key`);
        readable += counts.current;
        return value;
      });
    }
    if (readable + unreadable !== report.envelopes)
      throw new RotationError(`read back ${readable} of ${report.envelopes - unreadable} values`);
    if (options.dryRun) await connection.rollback();
    else {
      await connection.commit();
      report.committed = true;
    }
    return report;
  } catch (error) {
    await connection.rollback();
    throw error;
  }
}
