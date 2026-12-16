/**
 * The native-child document (card #8, proposal §9 M7).
 *
 * Native subagents are about 87 % of guidance loads on biest and 71 % of them never call a
 * fleet tool, yet each loads the whole document. This renders the short text a child needs:
 * the scope clause, the safety floor, hard stops and standing authorizations (with the duties a
 * grant carries) for the host's posture, and the Child lane with the closing lane sentence.
 * Everything else (Director, Messaging, Memory, Secrets, Skills and the rest) is left to the
 * parent, which holds the full document.
 *
 * Unlike `profiles.ts` this is read at runtime: `HostAgentsService.retrieveChild` serves it
 * through `/sync/bootstrap` (`agents_child`) when a wrapper asks for it. The text is derived
 * from the same constants that render the main document, never copied, so the child copy
 * cannot drift from what the parent reads; a test checks every sentence occurs in the main
 * document rendered for the same engine and posture.
 */
import { renderSecurityPolicyMarkdown, type SecurityLevels } from '../agent-security-levels.js';
import { WORK_LANES_GUIDANCE, type ManagedAgentFeatureContext } from '../managed-agents-features.js';

/** The only sentence of the child document that the main document does not carry. */
export const CHILD_DOCUMENT_INTRO =
  'This is the shortened fleet policy for a native subagent. The parent session holds the full policy and coordinates everything this copy leaves out.';

export const CHILD_DOCUMENT_HEADING = '## Native subagent';

const CHILD_LANE_PREFIX = '- **Child:** ';

/** The Child lane bullet of `WORK_LANES_GUIDANCE`, without its list marker. */
export function childLaneSentence(): string {
  const line = WORK_LANES_GUIDANCE.split('\n').find((each) => each.startsWith(CHILD_LANE_PREFIX));
  if (!line) throw new Error('work lanes guidance has no Child lane');
  const text = line.slice(CHILD_LANE_PREFIX.length);
  return text.charAt(0).toUpperCase() + text.slice(1);
}

/** The closing paragraph of the work lanes: no lane lowers a grant duty, stop or host rule. */
function laneFloorParagraph(): string {
  const paragraphs = WORK_LANES_GUIDANCE.split('\n\n');
  const last = paragraphs[paragraphs.length - 1];
  if (!last || !last.startsWith('No lane lowers')) throw new Error('work lanes guidance lost its closing paragraph');
  return last;
}

/**
 * The fleet part of the child document, or `null` where the main document renders no work
 * lanes (neither Agent Messaging nor the Git Director is on): there the full document is
 * short of the Child lane too, and a wrapper keeps serving children the main file.
 */
export function renderChildGuidance(context: ManagedAgentFeatureContext, posture: SecurityLevels): string | null {
  if (!context.agentMessaging.enabled && !context.gitDirector.enabled) return null;
  const policy = renderSecurityPolicyMarkdown(posture);
  // The policy markdown opens with `# Fleet Agent Policy` and the scope clause; keep both.
  const [title, scope] = policy.markdown.split('\n\n');
  const parts = [
    title,
    scope,
    policy.sections.safety_floor,
    policy.sections.hard_stops,
    // The lane sentence below says no lane lowers a duty a grant carries; the duties are here.
    policy.sections.standing_authorizations,
    `${CHILD_DOCUMENT_HEADING}\n\n${CHILD_DOCUMENT_INTRO}\n\n${childLaneSentence()}\n\n${laneFloorParagraph()}`,
  ].filter((each): each is string => typeof each === 'string' && each.length > 0);
  return `${parts.join('\n\n')}\n`;
}
