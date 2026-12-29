import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { GUIDANCE_RULES, GUIDANCE_SCENARIOS, type GuidanceRule } from '../../../src/services/guidance/rules.js';
import { GUIDANCE_ENGINES, guidanceProfile, renderGuidanceProfile } from '../../../src/services/guidance/profiles.js';
import { AGENT_MESSAGING_TOOLS } from '../../../src/services/agent-messaging-tool-names.js';
import { MANAGED_BLOCK_UNNAMED_TOOLS } from '../../helpers/unnamed-tools.js';
import { buildManagedWakeCronSkill } from '../../../src/services/managed-wake-cron-skill.js';
import { buildManagedWatchdogSkill } from '../../../src/services/managed-watchdog-skill.js';
import { buildManagedConferenceSkill } from '../../../src/services/managed-conference-skill.js';
import { buildManagedRebootSafeSkill } from '../../../src/services/managed-reboot-safe-skill.js';
import { buildManagedMessagingSkill } from '../../../src/services/managed-messaging-skill.js';
import { buildManagedClaimsSkill } from '../../../src/services/managed-claims-skill.js';
import { managedCocoManifest } from '../../../src/services/managed-coco-skill.js';
import { buildManagedWorkflowSkills } from '../../../src/services/managed-workflows-skill.js';
import type { Engine } from '../../../src/util/engine.js';

/**
 * The guards of proposal §7 (M1): a rule cannot be lost, a released sentence cannot vanish
 * without a recorded new home, and a new sentence needs a rule with its evidence.
 * They read profile `all-on`, the document with every section the renderer can serve.
 */
const norm = (text: string): string => text.replace(/\s+/g, ' ').trim();

/** Sentences of a document: table rows, list items and prose split at sentence ends. */
function sentences(doc: string): string[] {
  const out: string[] = [];
  // The managed-block markers are not text; a marker line would glue itself to the sentence before it.
  const text = doc.split('\n').filter((line) => !/^<!--.*-->$/.test(line.trim())).join('\n');
  for (const block of text.split(/\n\s*\n/)) {
    const b = block.trim();
    if (b === '' || b === '---' || b.startsWith('<!--') || b.startsWith('#')) continue;
    if (b.startsWith('|')) {
      for (const line of b.split('\n')) if (!/^\|\s*-/.test(line)) out.push(norm(line));
      continue;
    }
    const items = /^(- |\d+\. )/.test(b) ? b.split(/\n(?=- |\d+\. | {2}- )/) : [b];
    for (const item of items) for (const s of norm(item).split(/(?<=[.!?])\s+(?=[A-Z`*"(])/)) if (s.length > 12) out.push(s);
  }
  return out;
}

const current = new Map<Engine, string>(GUIDANCE_ENGINES.map((engine) => [engine, renderGuidanceProfile(engine, guidanceProfile('all-on'))]));
const released = new Map<Engine, string>(GUIDANCE_ENGINES.map((engine) => [
  engine,
  readFileSync(new URL(`../../fixtures/guidance/released/${engine}.md`, import.meta.url), 'utf8'),
]));
const releaseName = readFileSync(new URL('../../fixtures/guidance/released/RELEASE', import.meta.url), 'utf8').trim();
const repoAgents = readFileSync(new URL('../../../../AGENTS.md', import.meta.url), 'utf8');

const at = '2026-07-31T00:00:00Z';
const SKILLS: Record<string, string> = {
  'fleet-reflect': readFileSync(new URL('../../../../docs/skills/fleet-reflect.SKILL.md', import.meta.url), 'utf8'),
  'wake-cron': buildManagedWakeCronSkill(at).manifest,
  watchdog: buildManagedWatchdogSkill(at).manifest,
  conference: buildManagedConferenceSkill(at).manifest,
  'reboot-safe': buildManagedRebootSafeSkill(at).manifest,
  messaging: buildManagedMessagingSkill(at).manifest,
  claims: buildManagedClaimsSkill(at).manifest,
  coco: managedCocoManifest(),
  ...Object.fromEntries(buildManagedWorkflowSkills(at).map((skill) => [skill.slug, skill.manifest])),
};

const enginesOf = (rule: GuidanceRule): readonly Engine[] => rule.engines ?? GUIDANCE_ENGINES;

describe('guidance rule registry', () => {
  it('names each rule once, with what it is and why it is there', () => {
    const ids = GUIDANCE_RULES.map((rule) => rule.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const rule of GUIDANCE_RULES) {
      expect(rule.what.trim(), rule.id).not.toBe('');
      expect(rule.evidence.trim(), rule.id).not.toBe('');
      expect(rule.text.trim(), rule.id).not.toBe('');
    }
  });

  it('forward: delivers every rule on each engine it names', () => {
    const missing: string[] = [];
    for (const rule of GUIDANCE_RULES) {
      if (rule.place === 'repo') {
        if (!repoAgents.includes(rule.text)) missing.push(`${rule.id}: not in AGENTS.md`);
        continue;
      }
      if (rule.place?.startsWith('source:')) continue; // checked by the M4 test below
      for (const engine of enginesOf(rule)) {
        if (!norm(current.get(engine)!).includes(norm(rule.text))) missing.push(`${rule.id}/${engine}: ${rule.text}`);
      }
      if (rule.place?.startsWith('skill:')) {
        const slug = rule.place.slice('skill:'.length);
        const manifest = SKILLS[slug];
        if (manifest === undefined) missing.push(`${rule.id}: no manifest for Skill ${slug}`);
        else if (!manifest.includes(rule.skillText ?? '\u0000')) missing.push(`${rule.id}: Skill ${slug} lacks ${rule.skillText}`);
      }
    }
    expect(missing).toEqual([]);
  });

  // Proposal §9 M4: the core dropped these sentences because a tool description or the wrapper's
  // prompt states them at the moment of use. If that source loses the statement, the rule is gone
  // from both places; this test fails instead.
  it('trimmed: every rule the core left to a tool description or wrapper prompt still stands there', () => {
    const trimmed = GUIDANCE_RULES.filter((rule) => rule.place?.startsWith('source:'));
    expect(trimmed.map((rule) => rule.id).sort()).toEqual([
      'ADV-CLOSE', 'ADV-CONTEXT', 'ADV-FIELDS', 'ADV-FOLLOWUP', 'ADV-MODELS', 'ADV-QUESTION', 'ADV-WAIT',
      'AM-COORD', 'AM-DEAD', 'AM-HELDWORK', 'AM-IMMEDIATE', 'AM-INFORMATIONAL', 'AM-INFORMATIONAL-MCP', 'AM-LISTEN',
      'AM-LISTEN-AUTO', 'AM-NOACK', 'AM-NOREPLY-NOTICE', 'AM-NOREPLY-PUB', 'AM-PORTAL', 'AM-PORTAL-KIMI', 'AM-PROGRESS',
      'AM-REPLYONLY', 'AM-RESULTLESS', 'FB-FIELDS', 'FB-FIX', 'FB-UNTRUSTED', 'GD-ADVANCED', 'GD-AMBIGUOUS',
      'GD-KEEPALIVE', 'GD-MERGE', 'GD-VERIFY', 'K-GATE', 'PL-COORDINATE', 'PL-DATA', 'PL-REVIEW', 'PL-WRITES',
      'PRJ-SLOP-FIX', 'PRJ-SLOP-FLOW', 'SEC-HANDLING', 'SEC-PASSVALUE',
    ]);
    for (const rule of trimmed) {
      const source = readFileSync(new URL(`../../../../${rule.place!.slice('source:'.length)}`, import.meta.url), 'utf8');
      expect(norm(source).includes(norm(rule.text)), `${rule.id}: ${rule.place} lacks ${rule.text}`).toBe(true);
      for (const engine of GUIDANCE_ENGINES) {
        if (rule.released !== undefined) expect(norm(current.get(engine)!).includes(norm(rule.released)), `${rule.id}/${engine} still in the core`).toBe(false);
      }
    }
  });

  // A Skill can carry a rule only where Skills are served. The renderer keeps such a sentence inline
  // everywhere else, so a host without Skills loses none of them (guidance M3, feedback b7c4c3fb).
  it.each(GUIDANCE_ENGINES)('inline: without served Skills the %s document itself carries what the Skills would', (engine) => {
    const allOn = guidanceProfile('all-on');
    const body = norm(renderGuidanceProfile(engine, { ...allOn, switches: { ...allOn.switches, skills: false } }));
    const moved = GUIDANCE_RULES.filter((rule) => ['skill:messaging', 'skill:claims', 'skill:workflows'].includes(rule.place ?? ''));
    expect(moved.length).toBeGreaterThan(40);
    const lost = moved.filter((rule) => ![rule.skillText, rule.released].some((text) => text !== undefined && body.includes(norm(text))));
    expect(lost.map((rule) => rule.id)).toEqual([]);
    expect(body).not.toContain('`#messaging`');
    expect(body).not.toContain('`#claims`');
  });

  it('forward: every scenario names known rules only', () => {
    const known = new Set(GUIDANCE_RULES.map((rule) => rule.id));
    for (const scenario of GUIDANCE_SCENARIOS) {
      for (const id of scenario.rules) expect(known.has(id), `scenario ${scenario.n}: ${id}`).toBe(true);
    }
  });

  it.each(GUIDANCE_ENGINES)(`inverse: every sentence of the released document is kept or owned on %s`, (engine) => {
    // The released copy is `test/fixtures/guidance/released/`; refreeze it per release with
    // `npm run guidance:size -- --freeze-released <checkout of the release>`.
    const now = norm(current.get(engine)!);
    const unowned = sentences(released.get(engine)!).filter((sentence) => {
      if (now.includes(sentence)) return false;
      const owners = GUIDANCE_RULES.filter((rule) => rule.released !== undefined && norm(rule.released).includes(sentence));
      return owners.length === 0;
    });
    expect(unowned, `sentences of ${releaseName} that vanished without a rule naming their new home`).toEqual([]);
  });

  it.each(GUIDANCE_ENGINES)('ownership: every sentence new since the release is quoted by a rule on %s', (engine) => {
    const before = norm(released.get(engine)!);
    const unowned = sentences(current.get(engine)!).filter((sentence) => {
      if (before.includes(sentence)) return false;
      return !GUIDANCE_RULES.some((rule) => enginesOf(rule).includes(engine) && norm(rule.text).includes(sentence));
    });
    expect(unowned, `sentences new since ${releaseName} need a rule in services/guidance/rules.ts`).toEqual([]);
  });

  it.each(GUIDANCE_ENGINES)('reachability: every cxx-agent tool is named, named as its family or recorded as unnamed on %s', (engine) => {
    const body = current.get(engine)!;
    const families = [...body.matchAll(/`([a-z_]+_)\*`/g)].map((match) => match[1]!);
    const unreachable = AGENT_MESSAGING_TOOLS.filter((tool) =>
      !new RegExp(`\\b${tool}\\b`).test(body) && !families.some((family) => tool.startsWith(family)) && !(tool in MANAGED_BLOCK_UNNAMED_TOOLS));
    expect(unreachable).toEqual([]);
  });
});
