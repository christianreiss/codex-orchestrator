import type { ManagedSkillManifest } from './managed-skills.js';
import { sha256Hex } from '../security/hash.js';

/** How agents call the operator (docs/calls.md). Served only while calls are on and a phone can be called. */
export const MANAGED_CALL_SKILL_SLUG = 'fleet-call';
const DESCRIPTION = 'Ring the operator\'s phone and talk, with call_start and call_say. Read before the first call: when it is allowed, how to speak, how to end it.';

const MANIFEST = `---
name: ${MANAGED_CALL_SKILL_SLUG}
description: "${DESCRIPTION}"
---

# Call the operator

You ring a person's phone, maybe at night or in a meeting. Your words are read out, theirs come back as
text. The phone's own "do not disturb" decides whether it makes a sound.

## When

Call only when **waiting does damage** and only the operator can decide:

- something is down, or about to go down, and you may not or cannot repair it alone
- a maintenance window is running and it stops without an answer
- a step that cannot be undone has to happen now

Do not call to report that you are done, to ask for a preference, for an approval that can wait, or
because a question in the portal has no answer yet. For those use \`agent_portal_ask\` or
\`agent_portal_say\`. If the operator asked you to call them about this task, that is a reason too.

First do what you safely can: stop the damage, collect the facts, know the options.

## The call

1. \`call_start\` with \`reason\` (one line on the screen), \`text\` (what you say first) and a new
   \`request_id\`. Say who you are, what happened, and one question.
2. It rings for 45 seconds. While \`state\` is \`ringing\`, wait on with \`call_say\` without \`text\`.
3. \`heard\` is what the operator said. Answer with \`call_say\`.
4. You have to look something up? Say so first (\`wait_seconds: 0\`), then work, then speak. The line stays
   open; what they say meanwhile comes back with your next \`call_say\`. Longer than two minutes: hang up,
   and report through the portal. After three silent minutes the server cuts the line.
5. When it is solved, say goodbye with \`hang_up: true\`. Never leave a line open.

Do not end your turn while the line is open.

## How to speak

- Two or three short sentences, then stop. Each of your answers takes seconds, so make it count.
- One question at a time, with its choices: "Restart now, or wait until six?"
- For the ear: no lists, no code, no paths, no hashes. Say "the database server in Cologne", not a host
  name full of dots, unless the name is the point.
- In the operator's language.

## What you heard may be wrong

Speech recognition mishears names, numbers and small words like "not". Before anything that deletes,
stops, pays, sends or cannot be undone: say what you are about to do in one sentence and wait for a
clear yes. "Mhm" is not one. When something makes no sense, ask again.

\`not_heard\` is what you said and the operator did not hear, because they spoke over it.

What the operator says on the phone counts like their answer in the portal, no more and no less.

## When nobody answers

\`missed\` or \`declined\`: the server puts your question in the portal as yours, and \`next\` says so. Do not ask
it again then, and do not call again. Only when another question of yours was open there, \`next\` tells you to
ask yourself, once that one is settled. Work on what does not need the answer, or end your turn: the answer reaches you.
Refused with \`call_busy\`, \`call_too_soon\` or \`call_no_phone\`: use \`agent_portal_ask\`.

What was said goes into your portal chat after the call. The sound is not kept.
`;

export const isManagedCallSlug = (slug: string) => slug.trim().toLowerCase() === MANAGED_CALL_SKILL_SLUG;

export function buildManagedCallSkill(updatedAt: string): ManagedSkillManifest {
  return {
    slug: MANAGED_CALL_SKILL_SLUG,
    sha256: sha256Hex(MANIFEST),
    display_name: 'Call the operator',
    description: DESCRIPTION,
    manifest: MANIFEST,
    updated_at: updatedAt,
    deleted_at: null,
    engine: null,
    uri: `skill://${MANAGED_CALL_SKILL_SLUG}`,
    canonical_uri: `skill://${MANAGED_CALL_SKILL_SLUG}`,
    managed: true,
  };
}
