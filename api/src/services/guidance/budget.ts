/**
 * Byte ceilings of the served fleet guidance, per profile and engine (proposal §9): the two
 * production profiles and the two upper bounds with every switch on.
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
 * 2026-12-15: +150 for the two operator-approved sentences that landed together: the server's
 * 24-hour offline release of Director state and the group:all announcement rule (33,200 B, the
 * last value of the single ceiling, set on overhaul/rel-2 and replaced here).
 *
 * 2026-12-15: first ceilings, from the production profiles (M0). No served byte changed.
 * 2026-12-15: +1,382 B on every engine for guidance M2 (owner decisions D1 and D2): Work lanes
 * +1,647 B, the Native children paragraph -732 B (it moved into the Child lane), the consent
 * sentence in the Safety Floor +230 B, the conditional closing review +244 B, the Director heading
 * -7 B. Rules P-CONFIRM, L-* and S-REFLECT. Stage 1 recovers it once M3/M4 move text to Skills.
 * 2026-12-15: +113 B on every engine for the Git Director package's sentence that the server releases
 * what an agent offline for 24 h holds (rule SC-OFFLINE), merged from overhaul/rel-2.
 * 2026-12-15: +116 B on every engine for the messaging package's group:all sentence (rule
 * AM-GROUP-ALL), merged from overhaul/rel-2.
 * 2026-12-16: every ceiling lowered by about 2,800 B for guidance M3/M4 (card #6): the pointer table
 * replaces "Read the Skill first"; 23 sentences of rare messaging and claim cases moved to the managed
 * `messaging` and `claims` Skills (plus the reboot sentence to `#reboot-safe`); six sentences that a
 * tool description or the wrapper prompt states were removed (rules with `place: 'source:…'`).
 * fleet/claude 33,019 → 30,249 B.
 * 2026-12-16: every ceiling raised by 100–200 B for guidance M6 (card #7): one sentence under the
 * pointer table says the server refuses `agent_reboot`, `agent_conf_open` and a persistent
 * `schedule_create` until the Skill was read (skill-read-gate.ts, rule K-GATE). fleet/claude 30,370 B.
 * 2026-12-16: `all-on` and `all-on-standard` raised by 500 B for the Plans paragraph on approved
 * native plans (rules PL-NATIVE, PL-NATIVE-ONCE, operator decision): only large work becomes an
 * orchestrator plan. Served only with the Plans module, so the other profiles are unchanged.
 * 2026-12-18: +313 B on every engine and profile for the time-estimate paragraph of the Operating
 * Contract (rule M-ESTIMATE, operator decision): estimates in the agent's own execution time instead
 * of the human person-days models default to, waits named apart, plans ordered by dependency. Core
 * because the question arrives in plain conversation: no tool call precedes it, so no tool response,
 * tool description, delivery prompt or Skill pointer is present to carry it. fleet/claude 30,683 B.
 * 2026-12-20: +363 B on every engine and profile for the shell-command paragraph of the Operating
 * Contract (rule M-SHELL, operator decision): an overnight job stopped at a Claude Code prompt
 * ("Dangerous rm operation") for `cd … && rm -rf ./*`, which no allow rule, hook or mode can
 * approve, so agents keep each command to one directory with absolute paths. Core because the
 * prompt is hit mid-run with no tool response or Skill in front of it. fleet/claude 31,046 B.
 * 2026-12-28: `all-on` and `all-on-standard` raised by 100 B on Codex and 300 B on the others for the Browser section
 * (rules BR-SKILL, BR-LOGINS, operator decision): the built-in browser replaces the Codex-only BrowserOS
 * sentence and reaches every engine. Core because an agent that does not know of it opens a local browser
 * without any call that could tell it. Served only while the browser is on, so `fleet` is unchanged.
 * 2026-12-29: `all-on` and `all-on-standard` raised by 100 B, on Codex by 200 B in `all-on`, for the sentence that a
 * coordinator closes its plan or says what is left (rule PL-CLOSE, operator decision): 17 of 21 open plans had no agent
 * left. Core because an agent that thinks it is done makes no further plan call that could remind it. Served only with
 * the Plans module, so the other profiles are unchanged.
 * 2026-12-29: +100 B where the 85 bytes did not fit, for the sentence that an agent asks for an AI API key with
 * `api_key_request` (rule SEC-KEYREQUEST, operator request). Core because an agent that does not know of the tool
 * asks in chat or takes another app's key, and neither passes a tool response that could tell it. Served only
 * while the secrets module is on.
 * 2026-12-29: +100 B, on Claude 200 B in `all-on` and on Kimi 200 B in `fleet`, for the two sentences that `call_start`
 * rings the operator's phone when something burns (rule AM-CALL, operator decision). Core because the moment it is meant
 * for passes no tool that could tell the agent of it. Served only while calls are on and a phone can be called.
 * 2026-12-29: every ceiling lowered by 4,500–5,500 B (feedback b7c4c3fb, operator request): the situational parts left
 * by the M3/M4 technique. To `#messaging`: finding a peer, `group:all`, a missing transcript, System Spawn, File
 * Transfer. To `#claims`: the target of a lab VM claim, the 24-hour release. To the tool description, refusal, answer
 * or delivery prompt that states it at the moment of use (rules with `place: 'source:…'`): reception, Portal answers,
 * progress and questions on held work, the slop job steps, feedback fields and fixing, how to use the advisor, four Plans
 * sentences, the sentence on the Skill gate, and how to merge, which every granted lease now answers as `next_step`.
 * What stayed although it looks movable has no tool call before it, or a delivery that some engine gets without the
 * prompt (AM-DIGEST on Kimi). fleet/claude 31,289 → 26,724 B.
 * 2026-12-30: +49 B everywhere, and +100 B on Kimi's ceiling in `fleet`, `fleet-vip` and `all-on`, where they did not fit,
 * for the sentence that a leaked app key is exchanged with `api_key_replace` (rule SEC-KEYREPLACE, operator request).
 * Core because an agent that finds a leaked key asks for a second one and leaves the first working; no tool response
 * tells it otherwise unless it happens to pick the same slug. Served only while the secrets module is on.
 */
export const GUIDANCE_FLOOR_BYTES = 300;

export const GUIDANCE_CEILINGS: Readonly<Record<string, Readonly<Record<string, number>>>> = {
  fleet: { codex: 26_900, claude: 26_800, grok: 26_400, kimi: 26_400 },
  'fleet-vip': { codex: 27_000, claude: 26_900, grok: 26_500, kimi: 26_500 },
  'all-on': { codex: 28_400, claude: 28_300, grok: 27_900, kimi: 27_900 },
  'all-on-standard': { codex: 29_300, claude: 29_200, grok: 28_800, kimi: 28_700 },
};
