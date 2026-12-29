import type { ManagedSkillManifest } from './managed-skills.js';
import { sha256Hex } from '../security/hash.js';

/**
 * Guidance M3 (proposal §6.5, card #6): the rare claim cases. Each begins with a tool response
 * that names the situation (a waiting or refused claim, `claim_connection_required`, a claim of
 * an earlier binding), so the core keeps a pointer row and these sentences, which stood in the
 * core until 2026-12-16, live here word for word (`services/guidance/rules.ts` quotes them).
 * Recorded decisions behind them: connection-proof recovery (2026-10-25), own-claim continuation
 * and the sole-agent release (operator decision 2026-11-29). The fleet setting
 * `guidance_claims_inline` puts them back into the core. Feedback b7c4c3fb (2026-12-29) added the
 * target of a lab VM claim and the server's 24-hour release.
 */
const description =
  'Reserving a lab VM, a claim that waits or is refused, the 120-second isolation rule, claim_connection_required recovery, continuing an own earlier claim, and releasing a stale claim as the sole agent present.';
const manifest = `---
name: claims
description: "${description}"
---

# Claim cases

Read this before you reserve a lab VM, and when \`resource_claim_acquire\` or \`resource_claim_status\`
answers with a waiting or refused claim, with \`claim_connection_required\`, or with a claim that is not yours. It extends the Scope
Coordination section of your fleet guidance; it grants nothing.

## Reserving a lab VM

Reserve lab VMs before tests, reinstall or re-enrollment:
\`{kind:"remote",fqdn:"lab.example.org",service:"vm:cm-debian12"}\`.
Use the same canonical target/key across workstreams; Git claims do not reserve VMs.

## A claim that waits

Waiting claims contact owners; coordinate via \`resource_claim_status\` response wait/isolate.
After 120s unanswered, the response may permit a worktree from recorded HEAD; never copy dirty changes
or take over resources. System targets stay blocked.

## claim_connection_required

On \`claim_connection_required\`, inspect host/generation/proof; run read-only
\`cxx communicator status\` and the engine's \`doctor\` there. Reconnect the original process;
naming/context updates do not restore proof. Coordinate shared-owner restarts with users.
Retry the same acquire request UUID.

## A claim that is not yours, or not this session's

Own claim of an earlier binding/resumed transcript: renew:true
continues, release ends it. Sole agent present (owner offline 60s+, no other agent on its hosts; fleet if
remote): release another's uncertain/waiting claim, completed/canceled plus reason. Never a connected
agent's active claim; an agent UUID alone never permits takeover.
The server releases an agent's Git registrations, merge leases and path/git claims once it has been offline 24h.
`;

export const isManagedClaimsSlug = (slug: string) => slug.trim().toLowerCase() === 'claims';

export function buildManagedClaimsSkill(updatedAt: string): ManagedSkillManifest {
  return {
    slug: 'claims',
    display_name: 'Claim cases',
    description,
    manifest,
    sha256: sha256Hex(manifest),
    updated_at: updatedAt,
    deleted_at: null,
    engine: null,
    uri: 'skill://claims',
    canonical_uri: 'skill://claims',
    managed: true,
  };
}
