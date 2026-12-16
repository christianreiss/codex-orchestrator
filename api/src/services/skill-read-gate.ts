/**
 * Skill-read gate (fleet guidance stage 2, card #7, M6).
 *
 * Three tool families have a procedure whose omission is expensive: a planned
 * reboot (`agent_reboot` rearming a consumed transcript), a conference
 * (`agent_conf_open`, a turn discipline the tools enforce) and a persistent
 * Wake (`schedule_create` with `persistent: true`, recovery without operator
 * intent). Their entry call is refused with `skill_read_required` until the
 * session has read the family's Skill through this server: MCP `resource_read`
 * or `resources/read` of `skill://<slug>`, or `skill_retrieve`. The refusal
 * names the Skill, so it is also the family's first-use pointer and the core
 * document no longer has to carry the "read it first" sentence.
 *
 * Reads are keyed by the native agent session id: the `X-Agent-Session-Id`
 * the wrapper's broker attaches to `/mcp`, which is the same id as `:id` in
 * `/host/agent-sessions/:id/agent-messaging/*`. An `/mcp` call without a native
 * principal records nothing. A session is gated only once it has reached
 * `/mcp` with its session id, because only then can a read satisfy the gate:
 * a session whose engine reads Skills from disk and never calls the fleet MCP
 * (native-transport Claude, a Grok or Kimi session without MCP use) is not
 * locked out of reboot or conferences. A session that does use the fleet MCP
 * must read the Skill there, whatever its Skills transport; the refusal says how.
 *
 * In memory, like the traffic census: one API process. A restart forgets the
 * receipts, which costs a session one more read of the Skill.
 */
import { ApiError } from '../http/errors.js';

export type GatedSkill = 'reboot-safe' | 'conference' | 'wake-cron';

/** How long a read counts. Longer than any session that would reach a gated call. */
const RECEIPT_TTL_MS = 7 * 24 * 3600 * 1000;
/** Sessions kept; the oldest is dropped first. */
const MAX_SESSIONS = 20_000;

export class SkillReadRequiredError extends ApiError {
  constructor(slug: GatedSkill, tool: string) {
    super(
      `${tool} needs the ${slug} Skill read first in this session: call MCP resource_read with uri skill://${slug} (or skill_retrieve slug ${slug}), follow it, then repeat the call. Nothing was done.`,
      {
        status: 409,
        code: 'skill_read_required',
        type: 'precondition_error',
        extra: { skill: `skill://${slug}`, tool },
      },
    );
  }
}

export class SkillReadGate {
  private readonly sessions = new Map<string, Map<string, number>>();

  constructor(private readonly now: () => number = Date.now) {}

  /** Note that `sessionId` reached `/mcp`: from now on its gated calls need the read. */
  markSeen(sessionId: string | null | undefined): void {
    if (sessionId) this.touch(sessionId);
  }

  /** Record that `sessionId` read the manifest of `slug`. No session, no receipt. */
  recordRead(sessionId: string | null | undefined, slug: string): void {
    if (sessionId) this.touch(sessionId).set(slug, this.now());
  }

  private touch(sessionId: string): Map<string, number> {
    let reads = this.sessions.get(sessionId);
    if (reads) this.sessions.delete(sessionId);
    else reads = new Map();
    this.sessions.set(sessionId, reads); // re-insert: most recently used last
    while (this.sessions.size > MAX_SESSIONS) {
      const oldest = this.sessions.keys().next().value;
      if (oldest === undefined) break;
      this.sessions.delete(oldest);
    }
    return reads;
  }

  hasRead(sessionId: string, slug: string): boolean {
    const at = this.sessions.get(sessionId)?.get(slug);
    return at !== undefined && this.now() - at <= RECEIPT_TTL_MS;
  }

  /**
   * Throw `skill_read_required` unless `sessionId` read `slug`. A call without a
   * session, or from a session never seen on `/mcp`, is not gated.
   */
  assertRead(sessionId: string | null | undefined, slug: GatedSkill, tool: string): void {
    if (!sessionId || !this.sessions.has(sessionId)) return;
    if (!this.hasRead(sessionId, slug)) throw new SkillReadRequiredError(slug, tool);
  }

  /** Test hook. */
  reset(): void {
    this.sessions.clear();
  }
}

/** Process-wide, like the traffic census: `/mcp` records, the agent-messaging routes check. */
export const skillReadGate = new SkillReadGate();
