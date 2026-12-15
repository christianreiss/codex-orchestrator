import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { GUIDANCE_CEILINGS, GUIDANCE_FLOOR_BYTES } from '../../../src/services/guidance/budget.js';
import { GUIDANCE_ENGINES, GUIDANCE_PROFILES, renderGuidanceProfile } from '../../../src/services/guidance/profiles.js';
import { renderGuidanceSizeReport } from '../../../src/services/guidance/size-report.js';

const REPORT = new URL('../../../../docs/reports/guidance-size.md', import.meta.url);

/**
 * The served fleet guidance per production profile, against its own ceiling (proposal §9).
 * Replaces the single ceiling whose fixture had drifted from production.
 */
describe('served guidance budget per profile', () => {
  const production = GUIDANCE_PROFILES.filter((profile) => profile.production);

  it('gives every production profile a ceiling on every engine, and no other profile one', () => {
    expect(Object.keys(GUIDANCE_CEILINGS).sort()).toEqual(production.map((profile) => profile.id).sort());
    for (const profile of production) expect(Object.keys(GUIDANCE_CEILINGS[profile.id]!).sort()).toEqual([...GUIDANCE_ENGINES].sort());
  });

  for (const profile of production) {
    it.each(GUIDANCE_ENGINES)(`${profile.id} on %s stays under its ceiling and within the floor below it`, (engine) => {
      const size = Buffer.byteLength(renderGuidanceProfile(engine, profile), 'utf8');
      const ceiling = GUIDANCE_CEILINGS[profile.id]![engine]!;
      // Over the ceiling: an addition needs a rule in services/guidance/rules.ts and a dated raise.
      expect(size, `${profile.id}/${engine} grew past its ceiling`).toBeLessThanOrEqual(ceiling);
      // More slack than the floor: lower the ceiling, so slack cannot pile up for the next addition.
      expect(size, `${profile.id}/${engine} left more than ${GUIDANCE_FLOOR_BYTES} B of slack; lower its ceiling`).toBeGreaterThan(ceiling - GUIDANCE_FLOOR_BYTES);
    });
  }

  it('keeps docs/reports/guidance-size.md current (regenerate with `npm run guidance:size`)', () => {
    expect(readFileSync(REPORT, 'utf8')).toBe(renderGuidanceSizeReport());
  });
});
