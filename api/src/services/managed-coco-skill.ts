import { eq } from 'drizzle-orm';
import type { Database } from '../db/client.js';
import { versions } from '../db/schema.js';
import { sha256Hex } from '../security/hash.js';

export const PROJECTS_ENABLED_FLAG = 'projects_module_enabled';
export const MANAGED_COCO_SKILL_SLUG = 'coco';
export const MANAGED_COCO_DISPLAY_NAME = 'CoCo Project Coordination';
export const MANAGED_COCO_DESCRIPTION =
  'Use #coco to coordinate shared handoffs through project_* MCP tools and project:// resources.';

const MANAGED_COCO_MANIFEST = `---
name: coco
description: "${MANAGED_COCO_DESCRIPTION}"
---

# CoCo Project Coordination

Use #coco when work needs shared multi-agent state across hosts or sessions.

CoCo coordination state is project-only — projects carry notes, todos, files, feedback and an append-only event log, none of which shared memories have:
- Start with project_summary for the active slug. It is the one call to make first: it carries what the project is, what it holds, what is open on the board and what you already hold, and it stays small because it lists files by name and size rather than by content.
- Use project_list or project_create to find or create shared workspaces.
- Use project_changes to catch up, passing payloads "preview" so a long note does not arrive in full.
- Write durable handoffs with project_note_upsert, project_file_upsert, project_memory_upsert, and project_feedback_create.
- When project_changelog_* tools are available, record what changed and why with project_changelog_append after meaningful work (pass card_id for card work), and read project_changelog_search or project_changelog_list before picking up a workstream. Correct your own entries with project_changelog_update; another host's entry gets a new entry, not an edit.
- Keep the about block true as the work moves: project_update merges what you pass into it, so recording a new status or verification date does not mean restating owner and scope. If what a project says about itself is stale, correcting it is part of the task you are already doing.
- Upload a local file without sending bytes through model context: \`cxx project file put SLUG FILE --json\` (also \`cdx\`, \`clx\`, \`cgx\`; \`--stored-name\`, \`--description\`, \`--mime-type\` optional). The CLI verifies server SHA-256 and size and replaces a same-name file.
- Attach an inline binary artifact — a PDF, an archive, a screenshot — with project_file_upsert and encoding "base64". The size and sha256 then describe the file itself, so they can be checked against the copy on disk. Files cap at 4 MiB decoded; anything larger belongs in transfer_put or a repository.
- Close a review item with project_feedback_update rather than leaving it open: status moves through open, acknowledged, resolved and dismissed. An inbox nobody closes is one nobody reads.
- Finish with project_archive when the work is done. The project leaves project_list and stays readable by slug, and project_unarchive reopens it.
- Read shared artifacts with project_files, project_notes, project_feedback_list, project_memory_list, project_memory_get, project://{slug}/summary, project://{slug}/files/{stored_name}, and project://{slug}/memory/{key}.
- Read one file with project_file_read. When you only need part of it, or it is large, pass offset and limit and follow next_offset while truncated is true — the same contract shared_memory_read uses.
- Avoid project_bootstrap, project_detail and project://{slug} unless you specifically want every byte a project holds. They inline every file body and every note body, which on a project carrying real artifacts is hundreds of kilobytes and can exhaust your context before you have done any work. project_summary, project_files and project_notes are the same information without the payload.

Coordinated work lives on the project board, not in a list. project_summary already carries its lanes, open cards, your leases and the cards waiting for your answer; board_get tells you the template:
- Sync first: board_changes_since without a cursor returns the head cursor; keep it, read the cards with board_cards_search and board_cards_get, then catch up from the cursor. cursor_expired means sync again.
- Take a card before you change it: board_claim_acquire returns {lease_id, generation}. Every change (board_card_update, board_card_transition, board_card_reorder, board_evidence_add) sends that proof as lease and the revision you read as expected_revision. version_conflict: read the card again and re-decide; claim_*: take the lease again or report the conflict.
- Every write takes a unique request_id (a UUID). After a timeout retry with the same request_id: the stored result comes back with replayed true. dry_run true checks rights, rules and inputs without writing. Errors carry code, field_errors and next_step.
- Your lease stays live while this session is connected and lapses an hour after it disconnects; console leases need board_claim_renew. Release with board_claim_release the moment you stop. On a free board advance moves the card on: next, done, blocked (note becomes the reason) or a lane key.
- A free board lets any card move to any lane; a role or WIP mismatch comes back as advisories. due_at and depends_on order the work; a card whose dependencies are open is not ready.
- An evidence board enforces its rules (board_rules, allowed_actions in board_cards_get): solution, verifications with real results (board_evidence_add), and To test only when the change is live in production (production_confirmed with release_version; a commit is not a deployment). After moving a card to To test, release your lease: the customer accepts or returns it, and your lease would block them. Record an acceptance only by quoting the feedback that actually exists. QA follows acceptance.
- Ask with question_ask when the answer may come after this turn, when you ask another agent, or when the question belongs to a card; recipients are ids from board_members_list. The card stays in its lane and shows in the Questions lane. Read answers in inbox_get or questions_list, then record what you did with inbox_record_handling. A BOARD-QUESTION/1 notice tells you when one arrives. Use agent_portal_ask only when you are blocked in this turn.
- project_create takes board_template: "software" (plan, code, review, verify) and "migration" (discovery, plan, cutover, verify) are free boards; "evidence" is the strict workflow. Pick it at creation.
- project_todo_* still works and writes the same cards: a todo id is its card number.

Pick the right memory substrate — there are three and they are not interchangeable:
- project_memory_* — short durable facts belonging to THIS workstream. Project-scoped, visible from every host, one fact per key. Use project_memory_replace with memory.sha256 from project_memory_get to correct one exact fact on its existing key.
- shared_memory_* — fleet-wide reference documents that outlive any single project: runbooks, architecture notes, accumulated findings. Scoped to neither host nor project, up to 1 MiB each, chunked and searchable. Start with shared_memory_list (it needs no query), narrow with shared_memory_search, read with shared_memory_read. Append for concurrency, replace for correction: shared_memory_append adds new material without a read-modify-write race, and shared_memory_replace corrects one fact in place without re-sending the body. Before replacing an existing shared document through shared_memory_write or resource_create/resource_update on shared://, reconstruct the complete body from offset 0 through every next_offset with one stable memory.sha256, preserve unaffected content, and pass that digest as expected_sha256. Never replace from an excerpt, preview, chunk, or partial read. Use shared_memory_delete or resource_delete on shared:// only when the whole record is invalid or superseded. Appending beside a stale fact leaves both standing, and the next agent cannot tell which one is true.
- memory_* / memory:// — host-scoped scratch. Never valid for cross-host handoffs, and it cannot be listed, so another agent cannot discover what it holds.

Choosing between them: if the next agent on a DIFFERENT project would want it, it is a shared memory. If it is a sentence you would tell the next agent on THIS work, it is a project memory. If it is something they would copy or run, it is a project file — store those under stable names beginning \`context/\`.

Load the project context before acting, even when the task looks self-evident:
1. shared_memory_list for the fleet-wide index (it needs no query, so never guess search terms), narrow with shared_memory_search, then shared_memory_read what the task touches. Reads come back windowed: follow next_offset while truncated is true.
2. Resolve the project slug — an explicit slug wins, otherwise derive it from the git repo or working directory and confirm with project_list. Never invent one.
3. project_summary, then project_memory_list for the full index, then project_memory_get for the entries the task touches.
4. project_files, then project_file_read for artifacts the task needs.
5. If resuming, project_changes since the stored latest_seq. It returns at most 200 events per call, so iterate until you reach latest_seq.
6. State in one line what you loaded and what you believe the current state is, then act.
`;

export interface ManagedCocoSkill {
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

export function managedCocoSkillUri(): string {
  return `skill://${MANAGED_COCO_SKILL_SLUG}`;
}

export function isManagedCocoSlug(slug: string): boolean {
  return slug.trim().toLowerCase() === MANAGED_COCO_SKILL_SLUG;
}

export function managedCocoManifest(): string {
  return MANAGED_COCO_MANIFEST;
}

export function buildManagedCocoSkill(updatedAt: string): ManagedCocoSkill {
  const manifest = managedCocoManifest();
  return {
    slug: MANAGED_COCO_SKILL_SLUG,
    sha256: sha256Hex(manifest),
    display_name: MANAGED_COCO_DISPLAY_NAME,
    description: MANAGED_COCO_DESCRIPTION,
    manifest,
    updated_at: updatedAt,
    deleted_at: null,
    engine: null,
    uri: managedCocoSkillUri(),
    canonical_uri: managedCocoSkillUri(),
    managed: true,
  };
}

export async function getManagedCocoSkillIfEnabled(db: Database): Promise<ManagedCocoSkill | null> {
  const rows = await db
    .select()
    .from(versions)
    .where(eq(versions.name, PROJECTS_ENABLED_FLAG))
    .limit(1);
  const row = rows[0];
  if (row?.version !== '1') return null;
  return buildManagedCocoSkill(row.updatedAt);
}

export function managedCocoBootstrapGuidance(): {
  skill: { slug: string; uri: string; canonical_uri: string; managed: true };
  instructions: string;
  quickstart: string[];
} {
  return {
    skill: {
      slug: MANAGED_COCO_SKILL_SLUG,
      uri: managedCocoSkillUri(),
      canonical_uri: managedCocoSkillUri(),
      managed: true,
    },
    instructions:
      'Use #coco with project_* MCP tools and project:// resources for coordination. Call project_summary first: it carries the project, its artifacts as metadata, and the board in one cheap call. Take the lease of a card with board_claim_acquire before changing it and release it with board_claim_release when you stop. Keep handoffs in project notes, files, memories, feedback, and changes; host-scoped memory:// entries are not shared CoCo state. Use project_memory_* for facts about this workstream, and shared_memory_* for fleet-wide reference documents that outlive it. Prefer project_summary, project_files and project_notes over project_bootstrap and project_detail, which inline every file and note body.',
    quickstart: [
      'Read project_summary for the slug before acting: it carries the about block, artifact metadata, recent previews and the board together.',
      'Use project_changes since the last known seq to catch up, with payloads "preview" so long note bodies arrive as previews.',
      'Use project_memory_list to enumerate durable project memory without guessing search terms.',
      'Read one artifact with project_file_read; pass offset and limit on a large one and follow next_offset while truncated is true.',
      'project_summary already shows the board. Use board_cards_search to filter it and board_changes_since to follow it. Take a lease with board_claim_acquire, send its proof, expected_revision and a request_id with every change, and board_claim_release the moment you stop.',
      'Write durable results with project_note_upsert, project_file_upsert, project_memory_upsert, or project_feedback_create. Use encoding "base64" on project_file_upsert for a binary artifact.',
      'Keep the project honest as you go: project_update to correct the about block, project_feedback_update to close a review item, project_archive when the work is finished.',
      'For knowledge that is not specific to this project, use shared_memory_list to see what the fleet already knows, then shared_memory_write or shared_memory_append.',
      'If anything you read turns out to be wrong, correct it before you finish. Before replacing an existing shared document through shared_memory_write or resource_create/resource_update on shared://, reconstruct the complete body from offset 0 through every next_offset with one stable memory.sha256, preserve unaffected content, and pass it as expected_sha256. Use shared_memory_delete or resource_delete on shared:// only when the whole record is invalid or superseded. Do not leave the correction sitting next to the stale record.',
    ],
  };
}
