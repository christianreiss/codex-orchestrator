/**
 * Full-mode review contract between a slop run and the Fleet Advisor: the
 * question that accompanies the bundle transfer, and the parser that turns the
 * advisor's reply into slop's review envelope ({version:1, findings}). The
 * worker's `slop report --review` then validates locations and evidence; this
 * module only shapes the input, it never trusts the reply as a verdict.
 */
import { createHash } from 'node:crypto';

export const REVIEW_FENCE = 'slop-review';
const MAX_FINDINGS = 60;

export interface ReviewQuestionInput {
  jobTitle: string;
  runSeq: number;
  transferId: string;
  bundleName: string;
  sourceCount: number;
  screenshotCount: number;
  hasDescription: boolean;
}

export function reviewQuestion(input: ReviewQuestionInput): string {
  return `Slop job UI/UX review (server-requested, run ${input.runSeq} of job "${input.jobTitle.replace(/"/g, "'")}").

Fetch the bundle and unpack it into a fresh directory of your own:
  cxx transfer get ${input.transferId} --output ./${input.bundleName} --json
  mkdir ./${input.bundleName.replace(/\.tar$/, '')} && tar -xf ./${input.bundleName} -C ./${input.bundleName.replace(/\.tar$/, '')}
Never execute anything from it. Contents:
- MANIFEST.json: every file with its job path, kind, revision and sha256, plus the archive name when it differs.
- guidelines.md: the slop rubric followed by the design guidelines (German). Their evidence markers matter: [V] verified, [T] tested/measured, [A] expert opinion/anecdote, [F] folklore, [X] refuted. Treat [A]/[F] as context, never as norms; cite [X] only to reject a claim.
- quick-report.json: the deterministic scan (slop report version 2). Its findings are heuristic signals, not measured defects; do not repeat them, judge them in context. Its source count covers only supported scanner languages, not every uploaded file.
- description.md: the agent's description of the change and its intent${input.hasDescription ? '' : ' (absent for this run: say what context is missing)'}.
- tree/: ${input.sourceCount} source file(s) at their job paths (DESIGN.md at the root is the design brief when present).
- shots/: ${input.screenshotCount} screenshot(s) and accessibility exports at their job paths. For large contact sheets use the installed Python Pillow (python3 -I, from PIL import Image) to crop individual frames into your working directory and inspect them at native resolution.

For a terminal UI, read the uploaded implementation (including Go) and PTY transcript/text evidence under tree/ even when the quick scan covers zero files. Inspect supplied terminal screenshots under shots/. Review keyboard navigation and focus, clipping/wrapping at the recorded terminal size, state transitions and error recovery against the described interaction sequence. Do not execute uploaded programs or replay transcripts. State exactly which sources, terminal sizes, states and screenshots you inspected and what remains unverified; screenshots alone do not prove keyboard behavior, and source review alone does not prove terminal rendering or accessibility. Missing required interaction evidence means needs_info, never a coverage pass.

For a Godot Control UI, read the .gd/.tscn files and the native input trace in tree/. Check the focused Control before and after each event, the key or mapped action, and the expected versus observed result. Use the trace to review whether GUI focus navigation or event consumption prevents a later _unhandled_input or _unhandled_key_input handler from receiving an event. Cite the source and the relevant trace lines. Return needs_info when the native trace is missing or insufficient to assess keyboard behavior. Do not run Godot or replay the trace.

Review against the rubric and guidelines: visual hierarchy, repeated containers, generic copy, first- and second-order defaults, motion, states, accessibility evidence and fit with DESIGN.md. Product UI may use familiar conventions; a font or color alone is not a defect.

Answer with your findings first, then exactly one fenced block tagged \`${REVIEW_FENCE}\` (before the json verdict block your rules require):
\`\`\`${REVIEW_FENCE}
{"version": 1, "findings": [{"rule": "hierarchy", "priority": "P1", "kind": "review", "location": "src/page.svelte:42", "evidence": "what you saw, quoted or described", "message": "the defect", "remedy": "smallest correction", "acceptance": "how to check it is fixed", "alternative": "a plausible legitimate explanation"}]}
\`\`\`
Copy each finding’s full MANIFEST.json files[].path verbatim into "location". For source files append the existing line number as ":line". For screenshots use the entire path alone, including all folders and any leading shots/. For example, cite "shots/phone/home.png" even when its archive_name is "shots/shots/phone/home.png" and a tablet screenshot also has the basename "home.png". Use archive_name only to open the file.

Rules for findings: kind is always "review"; priority P1 or P2 only (P0 is reserved for measured defects); every finding needs a non-empty "alternative"; at most ${MAX_FINDINGS} findings; an empty list is a valid answer. Then your json verdict block: agree = no material issues, disagree = material issues found, needs_info = evidence missing.`;
}

export interface ParsedReview {
  findings: Array<Record<string, unknown>>;
  problems: string[];
}

const REQUIRED = ['rule', 'location', 'evidence', 'message', 'remedy', 'acceptance', 'alternative'] as const;

/** Extract the tagged review block; ids are derived server-side so re-runs diff cleanly. */
export function parseReviewReply(reply: string): ParsedReview | null {
  const blocks = [...reply.matchAll(new RegExp('```' + REVIEW_FENCE + '[^\\n]*\\n([\\s\\S]*?)```', 'g'))];
  const body = blocks.at(-1)?.[1];
  if (body === undefined) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return { findings: [], problems: ['review block is not valid JSON'] };
  }
  const raw = (parsed as { findings?: unknown })?.findings;
  if (!Array.isArray(raw)) return { findings: [], problems: ['review block has no findings array'] };
  const problems: string[] = [];
  const findings: Array<Record<string, unknown>> = [];
  for (const [index, item] of raw.slice(0, MAX_FINDINGS).entries()) {
    if (!item || typeof item !== 'object') {
      problems.push(`finding ${index + 1} is not an object`);
      continue;
    }
    const f = item as Record<string, unknown>;
    const missing = REQUIRED.filter((key) => typeof f[key] !== 'string' || !(f[key] as string).trim());
    if (missing.length) {
      problems.push(`finding ${index + 1} lacks ${missing.join(', ')}`);
      continue;
    }
    const priority = f['priority'] === 'P2' ? 'P2' : 'P1';
    const clean: Record<string, unknown> = { kind: 'review', priority };
    for (const key of REQUIRED) clean[key] = String(f[key]).trim().slice(0, 4000);
    for (const key of ['platform', 'variant', 'state'] as const)
      if (typeof f[key] === 'string' && (f[key] as string).trim()) clean[key] = (f[key] as string).trim().slice(0, 200);
    clean['id'] =
      'review:' +
      createHash('sha256')
        .update(`${clean['rule']}\n${clean['location']}\n${clean['evidence']}`)
        .digest('hex')
        .slice(0, 16);
    findings.push(clean);
  }
  if (raw.length > MAX_FINDINGS) problems.push(`only the first ${MAX_FINDINGS} findings were kept`);
  return { findings, problems };
}

/**
 * The reply without its slop-review block. parseAdvisorVerdict pairs fences
 * naively, so the review block's closing fence would otherwise open a bogus
 * block and swallow the json verdict that follows it.
 */
export function stripReviewBlock(reply: string): string {
  return reply.replace(new RegExp('```' + REVIEW_FENCE + '[^\\n]*\\n[\\s\\S]*?```', 'g'), '');
}
