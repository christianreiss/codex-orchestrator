import { isManagedSkillSlug } from '../managed-skills.js';

/**
 * Soft scope hint for orchestrator feedback drafts (operator decision 2026-12-04:
 * the inbox is only for the orchestrator itself). Deterministic and advisory:
 * nothing is rejected, dropped or stored, so a replayed submit returns the same
 * hint. Kept deliberately small; a miss costs nothing, a false positive only a
 * conditional sentence. Known false positive: an in-scope report about the
 * served BrowserOS guidance section still gets the BrowserOS hint.
 */

/** Fleet Skills whose text the orchestrator serves besides the code-managed slugs. */
const FLEET_SKILLS = new Set(['fleet-reflect']);

const ANYWHERE: [RegExp, string][] = [
  [/\bbrowser\s?os\b/i, 'BrowserOS'],
  [/\bupstream\s+(?:cli|tool|bug|issue|release|regression)s?\b/i, 'an upstream tool'],
  [/\blocal\s+hooks?\b/i, 'local hooks'],
];

/** Component values that name a non-orchestrator owner outright. */
const COMPONENT: [RegExp, string][] = [
  // Exactly "upstream": "upstream source"/"upstream fallback" are orchestrator gateway terms.
  [/^upstream$/i, 'an upstream tool'],
  [/^(?:codex|claude(?:\s+code)?|grok(?:\s+build)?|kimi(?:\s+code)?)\s+cli\b/i, 'an upstream CLI'],
  // "project: x" / "project/x" names another project; "project board" is the orchestrator's own module.
  [/^project\s*[:/]/i, 'another project'],
];

function skillSlug(title: string, component: string): string | null {
  const uri = /\bskill:(?:\/\/)?\s*([a-z0-9][a-z0-9._-]*)/i.exec(`${component} ${title}`);
  if (uri) return uri[1]!.toLowerCase();
  const named = /^(?:skill\s+([a-z0-9][a-z0-9._-]*)|([a-z0-9][a-z0-9._-]*)\s+skill)$/i.exec(component.trim());
  return named ? (named[1] ?? named[2])!.toLowerCase() : null;
}

export function feedbackScopeHint(input: { title: string; component?: string | null }): string | null {
  const title = input.title ?? '';
  const component = (input.component ?? '').trim();
  let reason = ANYWHERE.find(([re]) => re.test(title) || re.test(component))?.[1]
    ?? COMPONENT.find(([re]) => re.test(component))?.[1];
  if (!reason) {
    const slug = skillSlug(title, component);
    if (slug && !isManagedSkillSlug(slug) && !FLEET_SKILLS.has(slug)) reason = `the Skill ${slug}`;
  }
  if (!reason) return null;
  return `This draft may concern ${reason}, not the orchestrator. feedback_submit is only for the orchestrator itself `
    + '(server, API, console, cxx wrappers, fleet MCP tools, runner, communicator, served guidance). Send problems in '
    + 'other projects, their Skills, hosts or services, and upstream CLIs or tools to project_feedback_create or your '
    + 'report to the user. Nothing was rejected.';
}
