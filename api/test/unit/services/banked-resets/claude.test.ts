import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { bankedResetKind, grantKey, parseCedarEmber } from '../../../../src/services/banked-resets/claude.js';

const live = JSON.parse(
  readFileSync(new URL('../../../fixtures/banked-resets/claude-cedar-ember-2026-12-01.json', import.meta.url), 'utf8'),
) as Record<string, unknown>;

describe('Claude banked resets (cedar_ember)', () => {
  it('reads the live answer: kinds, counts, expiry, no raw id', () => {
    const status = parseCedarEmber(live)!;
    expect(status).toMatchObject({ eligible: true, atLimit: false, weeklyResetsAt: '2026-12-06T15:00:00.000Z', cooldownUntil: null });
    expect(status.grants.map((g) => [g.kind, g.resetsLeft, g.resetsTotal, g.usableNow])).toEqual([
      ['weekly', 0, 1, false],
      ['fable', 0, 1, false],
      ['fable', 0, 1, false],
      ['fable', 1, 1, true],
    ]);
    expect(status.grants[0]).toMatchObject({
      label: 'One full limit reset (November 2026)',
      endsAt: '2026-12-10T22:00:00.000Z',
      useRequiresLimit: false,
      unavailableReason: 'unavailable',
      percentUsed: { seven_day: 44, seven_day_overage_included: 14 },
    });
    expect(JSON.stringify(status)).not.toContain('grant-fable-6-months');
  });

  it('keys a grant by sha256 of its id, the same vector as the clx wrapper', () => {
    // Shared test vector: wrappers/cxx/internal/claudequota/banked_test.go.
    const key = '3ead84e6f46e49c9e73228fe852731396c36a357b9b0cf6fbf1b23859dec2c7a';
    expect(grantKey('grant-fable-6-months')).toBe(key);
    expect(grantKey(`sha256:${key}`)).toBe(key);
    expect(parseCedarEmber({ eligible: true, grants: [{ id: `sha256:${key}`, resets_left: 1 }] })!.grants[0]!.grantKey).toBe(key);
  });

  it('derives the kind the way Claude Code 2.1.333 does', () => {
    expect(bankedResetKind({ givesBackWeekly: true, type: 'full', clears: ['seven_day'] })).toBe('fable');
    expect(bankedResetKind({ givesBackWeekly: false, type: 'session', clears: ['seven_day'] })).toBe('session');
    expect(bankedResetKind({ givesBackWeekly: false, type: null, clears: ['five_hour'] })).toBe('session');
    expect(bankedResetKind({ givesBackWeekly: false, type: null, clears: ['seven_day', 'seven_day_opus'] })).toBe('weekly');
    expect(bankedResetKind({ givesBackWeekly: false, type: null, clears: ['five_hour', 'seven_day'] })).toBe('full');
    expect(bankedResetKind({ givesBackWeekly: false, type: 'bogus', clears: [] })).toBe('full');
  });

  it('keeps an ineligible block without grants and rejects a missing one', () => {
    expect(parseCedarEmber({ eligible: false, ineligible_reason: 'surface', grants: [{ id: 'x', resets_left: 1 }] })).toMatchObject({
      eligible: false,
      ineligibleReason: 'surface',
      grants: [],
    });
    expect(parseCedarEmber(undefined)).toBeNull();
    expect(parseCedarEmber({ grants: [] })).toBeNull();
  });

  it('drops a malformed grant on its own and keeps the rest', () => {
    const status = parseCedarEmber({
      eligible: true,
      grants: [{ id: 'ok-1', resets_left: 2, resets_total: 1 }, { id: 'no-count' }, { resets_left: 1 }, 'junk', { id: 'ok-1', resets_left: 0 }],
    })!;
    expect(status.grants).toHaveLength(1);
    // A total below what is left is raised to it; a missing limit flag means "needs the limit".
    expect(status.grants[0]).toMatchObject({ resetsLeft: 2, resetsTotal: 2, useRequiresLimit: true, kind: 'full' });
  });
});
