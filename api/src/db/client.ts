import { drizzle } from 'drizzle-orm/mysql2';
import mysql from 'mysql2/promise';
import type { Env } from '../env.js';
import { scopedDatabase } from './fresh-read.js';
import * as schema from './schema.js';

export type Database = ReturnType<typeof createDb>['db'];

/**
 * MySQL 8.4 signs users in with caching_sha2_password. The first sign-in after
 * a server start (or FLUSH PRIVILEGES) is a full exchange that needs TLS or the
 * server's RSA key; mysql2 refuses to fetch that key unless allowed, so a fresh
 * install or a restarted MySQL could not be reached over the plain connection.
 * Fetching the key unverified lets an active attacker on the network path
 * substitute it, so it is allowed by default only for the bundled `mysql`
 * service on the private compose network. DB_ALLOW_PUBLIC_KEY_RETRIEVAL=true
 * or false overrides that.
 */
export function allowPublicKeyRetrieval(env: Pick<Env, 'DB_HOST' | 'DB_ALLOW_PUBLIC_KEY_RETRIEVAL'>): boolean {
  const raw = env.DB_ALLOW_PUBLIC_KEY_RETRIEVAL?.trim().toLowerCase() ?? '';
  if (raw === '') return env.DB_HOST === 'mysql';
  return raw === '1' || raw === 'true' || raw === 'yes' || raw === 'on';
}

export function createDb(env: Env) {
  const pool = mysql.createPool({
    host: env.DB_HOST,
    port: env.DB_PORT,
    user: env.DB_USERNAME,
    password: env.DB_PASSWORD,
    database: env.DB_DATABASE,
    charset: env.DB_CHARSET ?? 'utf8mb4',
    waitForConnections: true,
    connectionLimit: env.DB_POOL_SIZE ?? 10,
    queueLimit: 0,
    enableKeepAlive: true,
    timezone: 'Z',
    decimalNumbers: true,
    dateStrings: true,
    allowPublicKeyRetrieval: allowPublicKeyRetrieval(env),
  });

  const db = scopedDatabase(drizzle(pool, { schema, mode: 'default' }));

  return { db, pool };
}
