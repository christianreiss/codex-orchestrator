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
import { buildManagedMessagingSkill, isManagedMessagingSlug } from './managed-messaging-skill.js';
import { buildManagedClaimsSkill, isManagedClaimsSlug } from './managed-claims-skill.js';
import { buildManagedBrowserSkill, isManagedBrowserSlug } from './managed-browser-skill.js';
import { buildManagedCallSkill, isManagedCallSlug } from './managed-call-skill.js';
import { callsAvailable } from './calls/ring.js';
import { ownerRuntimeFor } from '../control-plane/state/runtime.js';
import { buildManagedPlanTidySkill, isManagedPlanTidySlug } from './managed-plan-tidy-skill.js';
import { BROWSER_ENABLED_FLAG } from './browser/config.js';
import { PLANS_ENABLED_FLAG } from './plans/contract.js';
import { SettingsService } from './settings.js';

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
 * Stable stand-in for a row timestamp. Managed skills have no row, and a moving
 * value would make every sync look like a change; clients compare `sha256`.
 */
const MANAGED_UPDATED_AT = '2026-07-31T00:00:00Z';

/** True for any slug owned by code, whether or not it is currently served. */
export function isManagedSkillSlug(slug: string): boolean {
  return (
    isManagedWorkflowSlug(slug) || isManagedWatchdogSlug(slug) || isManagedWakeCronSlug(slug)
    || isManagedCocoSlug(slug)
    || isManagedAfkSlug(slug)
    || isManagedConferenceSlug(slug)
    || isManagedSkillManagerSlug(slug)
    || isManagedRebootSafeSlug(slug)
    || isManagedAccountSwitchSlug(slug)
    || isManagedMessagingSlug(slug)
    || isManagedClaimsSlug(slug)
    || isManagedBrowserSlug(slug)
    || isManagedCallSlug(slug)
    || isManagedPlanTidySlug(slug)
  );
}

/**
 * Every managed skill currently served. `coco` is gated on the Projects module, `fleet-browser` on the browser, `fleet-call` on a phone that agents can call, `plan-tidy` on Plans.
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
  out.push(buildManagedMessagingSkill(MANAGED_UPDATED_AT));
  out.push(buildManagedClaimsSkill(MANAGED_UPDATED_AT));
  const settings = new SettingsService(db);
  if (await settings.getFlag(BROWSER_ENABLED_FLAG, false)) out.push(buildManagedBrowserSkill(MANAGED_UPDATED_AT));
  if (callsAvailable(ownerRuntimeFor(db).state.snapshot())) out.push(buildManagedCallSkill(MANAGED_UPDATED_AT));
  if (await settings.getFlag(PLANS_ENABLED_FLAG, false)) out.push(buildManagedPlanTidySkill(MANAGED_UPDATED_AT));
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
