import * as argon2 from '@node-rs/argon2';
import bcrypt from 'bcryptjs';
import { randomHex } from './hash.js';
import { check as phpassCheck } from './phpass.js';

/**
 * Verifies a password against the three legacy hash formats and rehashes to
 * argon2id on successful verification of an older format.
 *
 * - `$argon2id$…` → @node-rs/argon2 verify
 * - `$2y$…` / `$2a$…` / `$2b$…` → bcryptjs compare, then rehash
 * - `$P$…` / `$H$…` → inline phpass check, then rehash
 *
 * NOTE: bcryptjs accepts $2y/$2a/$2b prefixes interchangeably.
 */

export interface VerifyResult {
  ok: boolean;
  /** When set, caller should overwrite the stored hash with this new argon2id hash. */
  rehash?: string;
}

const ARGON2_OPTS: argon2.Options = {
  memoryCost: 19456, // 19 MiB
  timeCost: 2,
  outputLen: 32,
  parallelism: 1,
  algorithm: argon2.Algorithm.Argon2id,
};

export async function hash(password: string): Promise<string> {
  return argon2.hash(password, ARGON2_OPTS);
}

let nobody: Promise<string> | undefined;
/** The hash of a password nobody knows, checked when there is no account to check. */
export function nobodyHash(): Promise<string> {
  return (nobody ??= hash(randomHex(32)));
}

/**
 * How long a failed check takes at least, so that a failure takes the same
 * time whatever format the stored hash has. Above bcrypt cost 12 the check
 * itself may take longer; an imported hash is replaced by argon2id on the
 * next successful sign-in.
 */
export const FAILED_VERIFY_FLOOR_MS = 300;

/** The clock `verify` pads failures with; tests pass their own. */
export interface VerifyTiming {
  now(): number;
  sleep(ms: number): Promise<void>;
}

const realTiming: VerifyTiming = {
  now: () => performance.now(),
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
};

/**
 * Checks `candidate` against `stored`. A failure, whatever the stored format,
 * returns no earlier than `FAILED_VERIFY_FLOOR_MS` after the call; a success
 * is not delayed.
 */
export async function verify(stored: string, candidate: string, timing: VerifyTiming = realTiming): Promise<VerifyResult> {
  const started = timing.now();
  const result = await check(stored, candidate);
  if (!result.ok) {
    const left = started + FAILED_VERIFY_FLOOR_MS - timing.now();
    if (left > 0) await timing.sleep(left);
  }
  return result;
}

async function check(stored: string, candidate: string): Promise<VerifyResult> {
  if (!stored || !candidate) return { ok: false };

  if (stored.startsWith('$argon2')) {
    try {
      const ok = await argon2.verify(stored, candidate);
      return { ok };
    } catch {
      return { ok: false };
    }
  }

  if (stored.startsWith('$2y$') || stored.startsWith('$2a$') || stored.startsWith('$2b$')) {
    const normalised = stored.startsWith('$2y$') ? '$2a$' + stored.slice(4) : stored;
    let ok: boolean;
    try {
      ok = await bcrypt.compare(candidate, normalised);
    } catch {
      return { ok: false };
    }
    if (!ok) return { ok: false };
    return { ok: true, rehash: await hash(candidate) };
  }

  if (stored.startsWith('$P$') || stored.startsWith('$H$')) {
    let ok = false;
    try {
      ok = phpassCheck(candidate, stored);
    } catch {
      return { ok: false };
    }
    if (!ok) return { ok: false };
    return { ok: true, rehash: await hash(candidate) };
  }

  return { ok: false };
}
