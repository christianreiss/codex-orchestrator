import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * Migration 0197 drops schema that releases up to 0.9.249 read at startup, so
 * an upgrade across it cannot be rolled back by deploying an earlier commit.
 * scripts/deploy.sh says so once, before it migrates.
 */
const deploy = readFileSync(resolve(import.meta.dirname, '../../../../scripts/deploy.sh'), 'utf8');
const fn = /^log\(\) \{[\s\S]*?^\}\n[\s\S]*?^rollback_floor_notice\(\) \{[\s\S]*?^\}\n/m.exec(deploy)?.[0];
const state = (version: string, status: string) => ({ version, status });
const notice = (input: string) =>
  spawnSync('bash', ['-c', `${fn}\nrollback_floor_notice`], { input, encoding: 'utf8' }).stdout;

describe('deploy.sh rollback floor notice', () => {
  it('names the floor when a database with a ledger is about to apply 0197', () => {
    expect(fn).toBeDefined();
    const below = { states: [state('0193', 'applied'), ...['0194', '0195', '0196', '0197', '0198'].map((v) => state(v, 'pending'))] };
    expect(notice(JSON.stringify(below))).toBe(
      '[deploy] this upgrade cannot be rolled back below 0.9.250 without restoring the database from before it (migration 0197 drops schema older releases read)\n',
    );
    // Any recorded row is a ledger, also one whose file has drifted since.
    expect(notice(JSON.stringify({ states: [state('0193', 'drifted'), state('0197', 'pending')] }))).toContain('below 0.9.250');
  });

  it('stays quiet on a fresh install, past 0197, and on unreadable output', () => {
    expect(notice(JSON.stringify({ states: [state('0001', 'pending'), state('0197', 'pending')] }))).toBe('');
    expect(notice(JSON.stringify({ states: [state('0197', 'applied'), state('0199', 'pending')] }))).toBe('');
    expect(notice('not json')).toBe('');
    expect(notice('')).toBe('');
  });

  it('reads the ledger before it migrates', () => {
    const list = deploy.indexOf('node migrate.js --list --json 2>/dev/null | rollback_floor_notice || true');
    expect(list).toBeGreaterThan(0);
    expect(list).toBeLessThan(deploy.indexOf('"${compose[@]}" run --rm -T api node migrate.js\n'));
  });
});
