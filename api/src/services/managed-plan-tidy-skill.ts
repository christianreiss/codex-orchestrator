import type { ManagedSkillManifest } from './managed-skills.js';
import { sha256Hex } from '../security/hash.js';

/**
 * How an agent goes through the plans nobody works on any more (docs/plans.md, "Unfinished plans").
 * The console's button "Check unfinished plans" starts an agent with this Skill. Nothing in the server
 * closes or deletes a plan by itself (operator decision 2026-12-29): whether a plan is done is a
 * judgement on evidence, so an agent makes it, and what it cannot prove stays open.
 */
export const MANAGED_PLAN_TIDY_SKILL_SLUG = 'plan-tidy';
const DESCRIPTION =
  'Go through the open plans no agent works on: close those that are provably done, leave the others untouched and report them. Only on the operator\'s request.';

const MANIFEST = `---
name: ${MANAGED_PLAN_TIDY_SKILL_SLUG}
description: "${DESCRIPTION}"
---

# Check unfinished plans

Agents often do the work and leave without closing their plan. You find out which plans are done, close
those, and tell the operator what is left. You finish the record, never the work: no code, no push, no
deploy, no clean-up on a machine.

## 1. Find them

\`plan_list\` with \`limit: 50\`, following \`next_cursor\`. Take every plan whose \`standing\` is \`open\` or
\`resting\`. Leave \`working\` alone: its agent is connected. Look once more right before you write
(\`plan_next\` with \`plan\`: \`coordinator_connected\` must be false).

## 2. Look for evidence

Read \`brief\`, \`steps\`, \`target\`, \`ledger\`, \`complaints\`, \`decisions\` and the last \`journal\` pages with
\`plan_get\`. Then check the facts where they are, read-only:

- the commits of the steps are in the target branch (\`git fetch\`, \`git merge-base --is-ancestor\`);
- the release is out, the service runs, the file or page is there;
- what the ledger still lists as \`active\` or \`removed\` is really gone.

A step in \`review\`, a journal line or a recorded check is what an agent said. It tells you where to look
and proves nothing. Step status is often stale: \`pending\` does not mean undone. A later plan or commit may
have finished or replaced the work.

## 3. Decide

- **Done:** every step and every target criterion has evidence you saw yourself. Close it.
- **Waits for the operator:** their test, approval, decision or login. Never close it, however finished it looks.
- **Not done, replaced, or not checkable from your host:** leave it open.

Read each criterion as it is written: one that is met only in other words, or only according to a report,
is not proven. CI proves only the suites that ran for that commit, so look which ones did, or run the named
tests yourself where that changes nothing.

When in doubt, leave it open. **Write nothing into a plan you leave open**, not even a journal line: every
write starts its three quiet days again and makes it look alive.

## 4. Close, one plan at a time

Finish one plan before you take the next: while you hold two, the server records nothing for either.

1. \`plan_coordinate\` with the reason. It is refused while the old agent is connected or another one is assigned; leave the plan then.
2. Each step that is not terminal:
   - \`pending\` or \`reopened\`: \`plan_step\` \`claim\` with \`status: review\`, \`result\` (what was done, the commits) and \`force: true\` if it is not ready; then \`plan_review\` with the coordinator token. For several steps both take \`steps\` in one call, all or nothing, each entry with its own result or evidence.
   - \`in_progress\`: \`plan_step\` \`release\` first, then as above. \`blocked\`: \`plan_step\` \`update\` back to the status it had, then as above.
   - \`review\`: \`plan_review\`. If your token is refused as the one that submitted it, take \`plan_step\` \`handoff\` with \`purpose: review\` and review with that token.
   - Work that was dropped on purpose: \`dropped\` with the reason. Never accept it.
3. \`plan_update\` \`criteria_assess\` with your evidence. A criterion that was not met is \`met: false\`.
4. Ledger: \`mark_removed\` and \`verify\` what you saw is gone. Something still there belongs to the plan: leave the plan open and report it.
5. \`plan_complete\` with \`dry_run: true\`, then for real. \`succeeded\` only if every criterion is met, otherwise \`partial\`. The summary names your evidence and says that you closed it afterwards.

If a step in between fails, stop there and report the plan as half closed.

## 5. Report

One table: plan, what you found, the evidence, closed or left open. For each one left open say in one line
what is missing and what the operator can do: continue it, test it, or cancel it on its page. Cancelling is
theirs.
`;

export const isManagedPlanTidySlug = (slug: string) => slug.trim().toLowerCase() === MANAGED_PLAN_TIDY_SKILL_SLUG;

export function buildManagedPlanTidySkill(updatedAt: string): ManagedSkillManifest {
  return {
    slug: MANAGED_PLAN_TIDY_SKILL_SLUG,
    sha256: sha256Hex(MANIFEST),
    display_name: 'Check unfinished plans',
    description: DESCRIPTION,
    manifest: MANIFEST,
    updated_at: updatedAt,
    deleted_at: null,
    engine: null,
    uri: `skill://${MANAGED_PLAN_TIDY_SKILL_SLUG}`,
    canonical_uri: `skill://${MANAGED_PLAN_TIDY_SKILL_SLUG}`,
    managed: true,
  };
}
