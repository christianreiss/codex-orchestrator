import { describe, expect, it } from 'vitest';
import { versions as versionsTable } from '../../../src/db/schema.js';
import { buildManagedPlanTidySkill, MANAGED_PLAN_TIDY_SKILL_SLUG } from '../../../src/services/managed-plan-tidy-skill.js';
import { findManagedSkill, isManagedSkillSlug, listManagedSkills } from '../../../src/services/managed-skills.js';
import { planTools } from '../../../src/services/mcp-tools/plans.js';
import { PLANS_ENABLED_FLAG } from '../../../src/services/plans/contract.js';
import { createDbFake } from '../../helpers/db-fake.js';

const skill = buildManagedPlanTidySkill('2026-12-29T00:00:00Z');
const db = (enabled: boolean) => {
  const fake = createDbFake();
  if (enabled) fake.tables.set(versionsTable, [{ id: 1, name: PLANS_ENABLED_FLAG, version: '1', updatedAt: '2026-12-29T00:00:00Z' }]);
  return fake as never;
};

describe('the plan-tidy Skill', () => {
  it('is served while Plans are on, and its slug stays managed while they are off', async () => {
    expect((await listManagedSkills(db(true))).map((entry) => entry.slug)).toContain(MANAGED_PLAN_TIDY_SKILL_SLUG);
    expect(await findManagedSkill(db(false), MANAGED_PLAN_TIDY_SKILL_SLUG)).toBeNull();
    expect(isManagedSkillSlug('Plan-Tidy')).toBe(true);
  });

  it('names only plan tools that exist', () => {
    const known = new Set(planTools({ plans: {} } as never).map((tool) => tool.definition.name));
    const named = new Set([...skill.manifest.matchAll(/`(plan_[a-z]+)`/g)].map((match) => match[1]!));
    expect(named.size).toBeGreaterThan(5);
    expect([...named].filter((name) => !known.has(name))).toEqual([]);
  });

  it('keeps the operator\'s rules: proof first, their acceptance is theirs, and nothing is written into a plan left open', () => {
    expect(skill.manifest).toContain('Never close it, however finished it looks.');
    expect(skill.manifest).toContain('**Write nothing into a plan you leave open**');
    expect(skill.manifest).toContain('proves nothing');
    expect(skill.manifest).toContain('When in doubt, leave it open.');
  });
});
