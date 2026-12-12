import { describe, expect, it } from 'vitest';
import {
  AdminAuthThrottle,
  FAILURES_PER_ADDRESS,
  FAILURES_PER_ADDRESS_AND_USER,
  FAILURES_PER_ADDRESS_UNDER_ATTACK,
  FAILURES_PER_USER,
  FAILURE_WINDOW_MS,
  REQUESTS_PER_ADDRESS,
} from '../../../src/services/admin-auth-throttle.js';

function setup() {
  const clock = { now: 1_000_000 };
  const throttle = new AdminAuthThrottle(() => clock.now);
  /** Attempts that were let through out of `tries`. */
  const passed = (address: string, user: string | ((i: number) => string), tries: number) =>
    Array.from({ length: tries }, (_, i) => throttle.attempt(address, typeof user === 'string' ? user : user(i))).filter(
      (refusal) => refusal === null,
    ).length;
  return { clock, throttle, passed };
}

describe('AdminAuthThrottle', () => {
  it('limits one address on one account, whatever the spelling, until the window ends', () => {
    const { clock, throttle, passed } = setup();
    expect(passed('192.0.2.1', (i) => (i % 2 ? ' Owner ' : 'owner'), 15)).toBe(FAILURES_PER_ADDRESS_AND_USER);
    expect(throttle.attempt('192.0.2.1', 'owner')?.error).toMatchObject({
      status: 429,
      code: 'too_many_attempts',
      headers: { 'Retry-After': String(FAILURE_WINDOW_MS / 1000) },
    });
    clock.now += FAILURE_WINDOW_MS;
    expect(throttle.attempt('192.0.2.1', 'owner')).toBeNull();
  });

  it('limits one address across accounts', () => {
    expect(setup().passed('192.0.2.1', (i) => `user${i}`, 50)).toBe(FAILURES_PER_ADDRESS);
  });

  it('counts an IPv6 /64 as one address', () => {
    const { passed } = setup();
    expect(passed('2001:db8:1:2::1', 'owner', 6) + passed('2001:db8:1:2:ffff::9', 'owner', 6)).toBe(FAILURES_PER_ADDRESS_AND_USER);
    expect(passed('2001:db8:1:3::1', 'owner', 1)).toBe(1);
  });

  it('gives each address fewer tries on an account under attack, but never none', () => {
    const { passed } = setup();
    for (let i = 0; i < FAILURES_PER_USER / 5; i++) expect(passed(`198.51.100.${i}`, 'owner', 5)).toBe(5);
    expect(passed('203.0.113.1', 'owner', 10)).toBe(FAILURES_PER_ADDRESS_UNDER_ATTACK);
    expect(passed('203.0.113.1', 'other', 10)).toBe(FAILURES_PER_ADDRESS_AND_USER);
  });

  it('forgets the failures of an address once it signs in', () => {
    const { throttle, passed } = setup();
    expect(passed('192.0.2.1', 'owner', 9)).toBe(9);
    expect(throttle.attempt('192.0.2.1', 'owner')).toBeNull();
    throttle.succeeded('192.0.2.1', 'owner');
    expect(passed('192.0.2.1', 'owner', 15)).toBe(FAILURES_PER_ADDRESS_AND_USER);
  });

  it('caps requests and reports only the first refusal of a window', () => {
    const { clock, throttle } = setup();
    const refusals = Array.from({ length: REQUESTS_PER_ADDRESS + 3 }, () => throttle.request('192.0.2.1')).filter(Boolean);
    expect(refusals.map((refusal) => refusal!.first)).toEqual([true, false, false]);
    expect(throttle.request('192.0.2.2')).toBeNull();
    clock.now += 60_000;
    expect(throttle.request('192.0.2.1')).toBeNull();
  });
});
