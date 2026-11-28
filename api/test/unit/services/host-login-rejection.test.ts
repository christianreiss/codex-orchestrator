import { describe, expect, it } from 'vitest';
import { ValidationError } from '../../../src/http/errors.js';
import {
  HOST_LOGIN_REJECTION_REASON,
  hostLoginRejectionReason,
  isHostLoginRejection,
  parseHostLoginRejection,
} from '../../../src/services/host-login-rejection.js';

const digest = 'a'.repeat(64);

describe('parseHostLoginRejection', () => {
  it('accepts the minimal and the full report and ignores unknown keys', () => {
    expect(parseHostLoginRejection({ digest, reason: HOST_LOGIN_REJECTION_REASON }, 'claude')).toEqual({ digest, lastRefresh: null, accountUuid: null });
    expect(
      parseHostLoginRejection({ digest, reason: 'refresh_rejected', last_refresh: '2026-11-26T13:25:00Z', account_uuid: ' acc-1 ', extra: 1 }, 'claude'),
    ).toEqual({ digest, lastRefresh: '2026-11-26T13:25:00Z', accountUuid: 'acc-1' });
  });

  it.each(['codex', 'grok', 'kimi'] as const)('refuses the field from %s', (engine) => {
    expect(() => parseHostLoginRejection({ digest, reason: 'refresh_rejected' }, engine)).toThrow(ValidationError);
  });

  it.each([
    null,
    [],
    'x',
    { reason: 'refresh_rejected' },
    { digest: digest.toUpperCase(), reason: 'refresh_rejected' },
    { digest: 'a'.repeat(63), reason: 'refresh_rejected' },
    { digest },
    { digest, reason: 'logout' },
    { digest, reason: 'refresh_rejected', last_refresh: 12 },
    { digest, reason: 'refresh_rejected', last_refresh: '26.11.2026' },
    { digest, reason: 'refresh_rejected', account_uuid: '  ' },
    { digest, reason: 'refresh_rejected', account_uuid: 'x'.repeat(201) },
  ])('refuses %j', (value) => {
    expect(() => parseHostLoginRejection(value, 'claude')).toThrow(ValidationError);
  });
});

describe('host login rejection reason', () => {
  it('names the host and time and is recognised, other reasons are not', () => {
    const reason = hostLoginRejectionReason('mail.example', '2026-11-28T16:17:05Z');
    expect(reason).toBe('Claude Code on mail.example could not refresh this login (rejected by the provider) at 2026-11-28T16:17:05Z');
    expect(isHostLoginRejection(reason)).toBe(true);
    expect(isHostLoginRejection('runner: invalid_grant')).toBe(false);
    expect(isHostLoginRejection(null)).toBe(false);
  });
});
