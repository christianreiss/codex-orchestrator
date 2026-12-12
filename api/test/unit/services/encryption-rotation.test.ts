import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { Keyring } from '../../../src/security/keyring.js';
import { decrypt, encrypt } from '../../../src/security/secret-box.js';
import { rewrapText, type RewrapCounts } from '../../../src/services/encryption-rotation.js';

const ring = () => Keyring.single(randomBytes(32).toString('base64'));
const zero = (): RewrapCounts => ({ rewrapped: 0, current: 0, unreadable: 0 });

describe('rewrapText', () => {
  it('moves an envelope to the new key and leaves the old key without access', () => {
    const from = ring(), to = ring(), counts = zero();
    const next = rewrapText(encrypt('höchst geheim', from), from, to, counts);
    expect(decrypt(next, to)).toBe('höchst geheim');
    expect(() => decrypt(next, from)).toThrow();
    expect(counts).toEqual({ rewrapped: 1, current: 0, unreadable: 0 });
  });

  it('handles empty values, kid-less envelopes and envelopes inside JSON and inside other envelopes', () => {
    const from = ring(), to = ring(), counts = zero();
    const legacy = encrypt('old format', from).replace(/kid=[^:]+:/, '');
    const nested = encrypt(JSON.stringify({ token: encrypt('inner', from) }), from);
    const next = JSON.parse(rewrapText(JSON.stringify({ empty: encrypt('', from), legacy, nested, plain: 'x' }), from, to, counts)) as Record<string, string>;
    expect(decrypt(next.empty!, to)).toBe('');
    expect(decrypt(next.legacy!, to)).toBe('old format');
    expect(decrypt((JSON.parse(decrypt(next.nested!, to)) as { token: string }).token, to)).toBe('inner');
    expect(next.plain).toBe('x');
    expect(counts.rewrapped).toBe(4);
  });

  it('is a no-op on values already under the new key', () => {
    const from = ring(), to = ring(), counts = zero();
    const value = encrypt('done', to);
    expect(rewrapText(value, from, to, counts)).toBe(value);
    expect(counts).toEqual({ rewrapped: 0, current: 1, unreadable: 0 });
  });

  it('keeps and counts what neither key opens, and ignores prose about the format', () => {
    const from = ring(), to = ring(), counts = zero();
    const foreign = encrypt('lost', ring());
    const text = `sbox:v1[:kid=…]:<b64> and sbox:v1:abc, then ${foreign}`;
    expect(rewrapText(text, from, to, counts)).toBe(text);
    expect(counts).toEqual({ rewrapped: 0, current: 0, unreadable: 1 });
  });
});

describe('key configuration errors', () => {
  it('never repeat key material', () => {
    const key = randomBytes(32).toString('base64');
    for (const list of [key, `:${key}`]) {
      let message = '';
      try {
        Keyring.fromEnv({ ENCRYPTION_KEYS: list } as Parameters<typeof Keyring.fromEnv>[0]);
      } catch (error) {
        message = (error as Error).message;
      }
      expect(message).toContain('Key list entry 1');
      expect(message).not.toContain(key);
    }
  });
});
