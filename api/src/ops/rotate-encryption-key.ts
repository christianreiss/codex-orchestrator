import { createDb } from '../db/client.js';
import { loadEnv } from '../env.js';
import { Keyring } from '../security/keyring.js';
import { rotateEncryptionKey } from '../services/encryption-rotation.js';
import { acquireOfflineDatabase } from './offline-database.js';

/**
 * Moves an installation to one new encryption key.
 *
 * The old key comes from the environment the API runs with; the new one is
 * read from stdin so it never appears in a process list. Stop the API first:
 * the owner lock refuses the run otherwise. See docs/SECURITY.md.
 */
const USAGE = 'usage: node rotate-encryption-key.js check|rotate [--allow-unreadable] < NEW_KEY_FILE';

async function main(): Promise<void> {
  const [command, ...flags] = process.argv.slice(2);
  if ((command !== 'check' && command !== 'rotate') || flags.some((flag) => flag !== '--allow-unreadable')) throw new Error(USAGE);
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
  const next = Buffer.concat(chunks).toString('utf8').trim();
  if (!next) throw new Error(`no new key on stdin\n${USAGE}`);

  const env = loadEnv();
  const from = Keyring.fromEnv(env);
  const to = Keyring.single(next);
  const { pool } = createDb(env);
  try {
    const offline = await acquireOfflineDatabase(pool, env.DB_DATABASE);
    try {
      const report = await rotateEncryptionKey(await offline.pool.getConnection(), from, to, {
        dryRun: command === 'check',
        allowUnreadable: flags.includes('--allow-unreadable'),
        onTable: (table, envelopes) => process.stderr.write(`${table}: ${envelopes}\n`),
      });
      process.stdout.write(JSON.stringify(report) + '\n');
    } finally {
      await offline.close();
    }
  } finally {
    await pool.end();
  }
}

main().catch((error: unknown) => {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
});
