/**
 * Registry of skills derived from code rather than stored as `skills` rows.
 *
 * A managed skill ships with the API image: its manifest is a constant, its
 * sha256 changes when the text does, and the fleet picks up a change on the next
 * sync with no admin action. That is the point — a skill that lives only in the
 * database drifts from the repo and needs a manual store to ship, which is how
 * `#context` ended up with two disagreeing versions and no way to tell which one
 * hosts were running.
 *
 * Managed slugs SHADOW any same-named `skills` row (the row is skipped, not
 * deleted, so an existing deployment needs no migration) and are rejected by the
 * admin store/delete paths.
 */
import { isManagedWorkflowSlug, managedWorkflowSkills } from './managed-workflows-skill.js';
import { buildManagedWatchdogSkill, isManagedWatchdogSlug } from './managed-watchdog-skill.js';
import { buildManagedWakeCronSkill, isManagedWakeCronSlug } from './managed-wake-cron-skill.js';
import type { Database } from '../db/client.js';
import { getManagedCocoSkillIfEnabled, isManagedCocoSlug } from './managed-coco-skill.js';
import { buildManagedAfkSkill, isManagedAfkSlug } from './managed-afk-skill.js';
import { buildManagedConferenceSkill, isManagedConferenceSlug } from './managed-conference-skill.js';
import { buildManagedSkillManager, isManagedSkillManagerSlug } from './managed-skill-manager.js';
import { buildManagedRebootSafeSkill, isManagedRebootSafeSlug } from './managed-reboot-safe-skill.js';
import { buildManagedAccountSwitchSkill, isManagedAccountSwitchSlug } from './managed-account-switch-skill.js';

export interface ManagedSkillManifest {
  slug: string;
  sha256: string;
  display_name: string;
  description: string;
  manifest: string;
  updated_at: string;
  deleted_at: null;
  engine: null;
  uri: string;
  canonical_uri: string;
  managed: true;
}

/**
 * `context` is retired (its manifest is no longer built or served); only the
 * slug reservation remains. See `listManagedSkills` and `ops/retire-context-skill.ts`.
 */
export const MANAGED_CONTEXT_SKILL_SLUG = 'context';

export function isManagedContextSlug(slug: string): boolean {
  return slug.trim().toLowerCase() === MANAGED_CONTEXT_SKILL_SLUG;
}

/**
 * `roles` is retired together with agent roles (2026-12-11). Like `context`,
 * only the slug reservation remains, so the admin store/delete paths keep
 * refusing it and no stored row can start serving under the old name.
 */
export const MANAGED_ROLES_SKILL_SLUG = 'roles';

export function isManagedRolesSlug(slug: string): boolean {
  return slug.trim().toLowerCase() === MANAGED_ROLES_SKILL_SLUG;
}

/**
 * Stable stand-in for a row timestamp. Managed skills have no row, and a moving
 * value would make every sync look like a change; clients compare `sha256`.
 */
const MANAGED_UPDATED_AT = '2026-07-31T00:00:00Z';

/** True for any slug owned by code, whether or not it is currently served. */
export function isManagedSkillSlug(slug: string): boolean {
  return (
    isManagedWorkflowSlug(slug) || isManagedWatchdogSlug(slug) || isManagedWakeCronSlug(slug)
    || isManagedCocoSlug(slug)
    || isManagedContextSlug(slug)
    || isManagedAfkSlug(slug)
    || isManagedConferenceSlug(slug)
    || isManagedSkillManagerSlug(slug)
    || isManagedRolesSlug(slug)
    || isManagedRebootSafeSlug(slug)
    || isManagedAccountSwitchSlug(slug)
  );
}

/**
 * Every managed skill currently served. `coco` is gated on the Projects module.
 *
 * `context` is RETIRED and deliberately absent. Its memory doctrine — add,
 * update, delete — now lives in the always-on managed AGENTS.md/CLAUDE.md block
 * (managed-agents-memory.ts), because a skill only loads when it is invoked and
 * this one was invoked exactly once in 9354 sessions, to test itself. Its project
 * bootstrap and substrate-routing halves moved to `#coco`.
 *
 * It stays in `isManagedSkillSlug` on purpose: that keeps the slug reserved so
 * the admin store/delete paths still refuse it, and — critically — the shadowing
 * in host-skills.ts is computed from THIS list, so an un-reserved slug with a
 * surviving `skills` row would start serving that row to the fleet. See
 * retireManagedContextRow().
 */
export async function listManagedSkills(db: Database): Promise<ManagedSkillManifest[]> {
  const out: ManagedSkillManifest[] = [buildManagedWakeCronSkill(MANAGED_UPDATED_AT),buildManagedWatchdogSkill(MANAGED_UPDATED_AT)];
  const coco = await getManagedCocoSkillIfEnabled(db);
  if (coco) out.push(coco as unknown as ManagedSkillManifest);
  out.push(buildManagedAfkSkill(MANAGED_UPDATED_AT));
  out.push(buildManagedConferenceSkill(MANAGED_UPDATED_AT));
  out.push(buildManagedSkillManager(MANAGED_UPDATED_AT));
  out.push(buildManagedRebootSafeSkill(MANAGED_UPDATED_AT));
  out.push(buildManagedAccountSwitchSkill(MANAGED_UPDATED_AT));
  out.push(...await managedWorkflowSkills(db, MANAGED_UPDATED_AT));
  out.sort((a, b) => (a.slug < b.slug ? -1 : a.slug > b.slug ? 1 : 0));
  return out;
}

/** The managed skill for `slug`, or null when the slug is not managed (or not served). */
export async function findManagedSkill(db: Database, slug: string): Promise<ManagedSkillManifest | null> {
  const normalized = slug.trim().toLowerCase();
  if (!isManagedSkillSlug(normalized)) return null;
  const all = await listManagedSkills(db);
  return all.find((s) => s.slug === normalized) ?? null;
}
