/**
 * Byte ceilings of the served fleet guidance, per production profile and engine (proposal §9).
 *
 * Every byte is paid on every turn of every agent. A profile must stay at or below its ceiling
 * and above `ceiling - GUIDANCE_FLOOR_BYTES`: a cut that leaves more slack than the floor fails
 * until the ceiling is lowered, so slack cannot pile up for the next addition. Raise a ceiling only with a dated reason below, after `rules.ts` names the
 * rule that needs the bytes and why no tool response, tool description, delivery prompt or
 * Skill can carry it. `docs/reports/guidance-size.md` shows the current sizes.
 *
 * History of the single ceiling this replaces (`managed-agents-features.test.ts`): 24,750 B on
 * 2026-10-16, raised 13 times to 33,050 B by 2026-12-15, while its fixture had stopped matching
 * production (no Subagent Model Selection, the short commit style). Its raises, as recorded:
 *
 * 2026-10-17: +650 for the opt-in Fleet Advisor block, which is served only
 * while an operator has an advisor host enabled; the block itself is capped below.
 * 2026-10-18: +2000 for the new mandatory scope/claim protocol (bounded below).
 * 2026-10-20: +500 for the opt-in Workflows pointer; shared-chat guidance was condensed first.
 * +400 bytes for the required pre-heavy-work quota check and recovery invariant.
 * 2026-10-21: +550 for ordinary proactive Portal updates and explicit attention criteria.
 * 2026-10-25: +1100 for shared-native-child safety and exact-proof recovery.
 * 2026-11-04: +500 for the one-line session greeting in the Model Class Check.
 * 2026-11-05: +500 for the always-present formal/informal Address Form policy line.
 * 2026-11-29: +200 for own-claim and sole-agent claim release (operator decision).
 * 2026-12-04: +200 for owner-stamped room events as operator instructions (feedback db2cafa8,
 * operator decision); the Orchestrator Feedback section was cut by 74 bytes first.
 * 2026-12-04: +150 for answer-once Portal replies (feedback b655f5d1) and one retry of a
 * retryable occupancy check (feedback 8e2444b9).
 * 2026-12-09: +200 so native children never run the parent's closing cleanup (feedback 09f237f6);
 * the Session name cross-reference was cut by 49 bytes first.
 * 2026-12-12: +100 for the sentence that names the orchestrator server as a sender.
 * 2026-12-15: +150 for the requester's agent_processed acknowledgement (feedback b42fd40d,
 * operator decision), +800 for the opt-in Plans section (card #2), served only while plans_enabled
 * is on or a host's agent drains an open plan, and +250 for the board line of the Projects section
 * (card #3), served only while the board is on. No cut elsewhere: every other section is pinned by
 * the byte-invariance digests.
 *
 * 2026-12-15: first ceilings, from the production profiles (M0). No served byte changed.
 */
export const GUIDANCE_FLOOR_BYTES = 300;

export const GUIDANCE_CEILINGS: Readonly<Record<string, Readonly<Record<string, number>>>> = {
  fleet: { codex: 31_600, claude: 31_500, grok: 31_100, kimi: 31_000 },
  'fleet-vip': { codex: 32_400, claude: 32_200, grok: 31_800, kimi: 31_800 },
  'all-on': { codex: 33_400, claude: 33_100, grok: 32_700, kimi: 32_700 },
  'all-on-standard': { codex: 34_200, claude: 34_000, grok: 33_600, kimi: 33_500 },
};
