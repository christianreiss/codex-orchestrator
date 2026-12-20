import type { ManagedSkillManifest } from './managed-skills.js';
import { sha256Hex } from '../security/hash.js';

const description =
  'Inspect the engine\'s account pool and switch this session (Claude) or the next launch (Codex, Grok, Kimi) to another account instead of stopping at one account\'s quota.';
const manifest = `---
name: account-switch
description: "${description}"
---

# Account switch

A fleet can hold several subscriptions per engine (Claude, Codex, Grok, Kimi).
One account near its quota is not the agent's limit while another account in
the pool has headroom.

## Read the pool

Call account_status. It returns the bound account, every account's short and
weekly usage, the distribution policy (auto or manual; balanced, exhaust or
reset_aware, which uses the account closest to its weekly reset first, and
an account with a 5-hour window early while it is not ahead of its weekly pace), a
pending switch and recommendation.action:

- continue: keep working. In auto mode the policy moves the session itself.
- switch: another account should take over; recommendation.account_id names it.
- pause: every usable account is at its limit. Save a continuation checkpoint.

quota_get carries the same recommendation under pool, and QUOTA/1 notices in a
pool name the other accounts. Its pace (when present) is advisory: room means
fanning out work is fine, hot means defer optional fan-out; pace never says
pause, recommendation keeps that meaning.

## Drains

An operator can drain an account: the pool loads it on purpose up to a weekly
target, then moves its sessions back. While you run on a draining account,
recommendation.action is continue and the message says so, even near the
quota. Keep working; do not switch away. The policy moves the session at the
target (a switch with reason drain). A switch onto a draining account says so
in its ACCOUNT/1 notice, and no QUOTA/1 warning comes for it while the drain
is open (the limit notice still does). account_status shows the drain on the
account. An operator may run a drain in overdrive: it also spends the
account's quota reserve, so the account's reserve_percent reads 0 until the
drain ends. That is intended; keep working. In the last hours before an
account's weekly reset its reserve also shrinks, down to the policy's
reserve_floor_percent (the policy's reserve_release_hours), so reserve_percent
reads lower then; also intended.

## Banked resets (Claude)

account_status lists each Claude account's banked usage-limit resets under
banked_resets (kind session, weekly, full or fable; resets_left; ends_at; and
the pace's advice with its time corridor), plus one pool summary at the top
level. Point out a reset that expires soon or that the advice says to use now.
Never redeem one yourself: the operator spends it on claude.ai (Settings →
Usage) or with /limit-reset in Claude Code. Switching accounts is no substitute
for a reset the advice recommends.

## Switch

Call account_switch with target set to an account id from account_status, or
"auto" for the policy's choice. The switch is a request: the wrapper performs it
after the current turn ends, flushes the old account's token rotation and writes
the new credentials; the next prompt runs on the new account without a restart.

- Every session sharing this host user's credentials of that engine moves together.
- The first request on the new account rebuilds the prompt cache once; avoid
  switching back and forth. In auto mode the policy waits its minimum dwell.
- A target that is paused, unverified or removed is refused.
- Switch only when the recommendation says so or the operator asks.
- clx|cdx|cgx|ckx accounts list and ... accounts use <id|auto> are the CLI
  equivalents.

Codex, Grok and Kimi switch a running session only when the operator turned on
live switching for that engine and the launch can do it (account_status says
live_switch). Otherwise account_switch records the account for the next launch
of that engine and says so; this session keeps its account.
`;

export const isManagedAccountSwitchSlug = (slug: string) => slug.trim().toLowerCase() === 'account-switch';

export function buildManagedAccountSwitchSkill(updatedAt: string): ManagedSkillManifest {
  return {
    slug: 'account-switch',
    display_name: 'Account Switch',
    description,
    manifest,
    sha256: sha256Hex(manifest),
    updated_at: updatedAt,
    deleted_at: null,
    engine: null,
    uri: 'skill://account-switch',
    canonical_uri: 'skill://account-switch',
    managed: true,
  };
}
