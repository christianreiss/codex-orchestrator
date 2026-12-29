import { describe, expect, it } from 'vitest';
import { SECURITY_PRESETS, type SecurityLevels } from '../../../src/services/agent-security-levels.js';
import { CHILD_DOCUMENT_HEADING, CHILD_DOCUMENT_INTRO, renderChildGuidance } from '../../../src/services/guidance/child.js';
import { GUIDANCE_ENGINES, guidanceProfile, profileContext, renderGuidanceProfile } from '../../../src/services/guidance/profiles.js';

/** Measured 2026-12-16 at 3,386 B on every engine (production: unrestricted posture, main document 33,019 B). */
const CHILD_CEILING_BYTES = 3_600;

const levels = (preset: string): SecurityLevels => ({ ...SECURITY_PRESETS.find((each) => each.id === preset)!.levels } as SecurityLevels);
const fleet = guidanceProfile('fleet');

function child(engine: (typeof GUIDANCE_ENGINES)[number], preset = 'unrestricted'): string {
  const text = renderChildGuidance(profileContext(engine, fleet.switches), levels(preset));
  if (text === null) throw new Error('child document not rendered');
  return text;
}

describe('native-child guidance document (card #8)', () => {
  it.each(GUIDANCE_ENGINES)('%s keeps the sentences a child needs', (engine) => {
    const text = child(engine);
    expect(text).toContain('> **Scope:** This policy applies only when this session is fleet-managed');
    expect(text).toContain('## Instruction Precedence and Safety Floor');
    expect(text).toContain('## Hard Stop Lines');
    expect(text).toContain(CHILD_DOCUMENT_HEADING);
    expect(text).toContain('It reads `agent_self` and follows its brief.');
    expect(text).toContain('children use task-specific claims');
    expect(text).toContain('report what they created and any fleet problem they met; the parent removes it');
    expect(text).toContain('never run a closing cleanup');
    expect(text).toContain('No lane lowers a duty a grant carries');
    expect(text).toContain('## Standing Authorizations');
  });

  it.each(GUIDANCE_ENGINES)('%s leaves every other rule family out', (engine) => {
    const text = child(engine);
    for (const heading of ['## Git Director', '## Agent Messaging', '## Secrets', '## Memory', '## Skills', '## Work lanes', '## Fleet Management', '## Quotas']) {
      expect(text).not.toContain(heading);
    }
    expect(text).not.toContain('**Read-only:**');
    expect(text).not.toContain('agent_session_name');
  });

  it.each(['unrestricted', 'standard'])('every sentence occurs in the main document for the same posture (%s)', (preset) => {
    for (const engine of GUIDANCE_ENGINES) {
      const main = renderGuidanceProfile(engine, fleet, { preset });
      for (const paragraph of child(engine, preset).split('\n\n')) {
        const trimmed = paragraph.trim();
        if (trimmed === '' || trimmed === CHILD_DOCUMENT_HEADING || trimmed === CHILD_DOCUMENT_INTRO) continue;
        // The Child lane is a list item in the main document; here it opens with a capital.
        const needle = trimmed.startsWith('A native subagent') ? `a${trimmed.slice(1)}` : trimmed;
        expect(main, `${engine}: ${needle.slice(0, 80)}`).toContain(needle);
      }
    }
  });

  it('is the same text on all four engines and stays under its ceiling', () => {
    const texts = GUIDANCE_ENGINES.map((engine) => child(engine));
    expect(new Set(texts).size).toBe(1);
    const bytes = Buffer.byteLength(texts[0]!, 'utf8');
    expect(bytes).toBeLessThanOrEqual(CHILD_CEILING_BYTES);
    expect(bytes).toBeGreaterThan(CHILD_CEILING_BYTES - 300 - 1);
    const main = Buffer.byteLength(renderGuidanceProfile(GUIDANCE_ENGINES[0]!, fleet), 'utf8');
    // Under 15 % of the main document. It was 11 % until feedback b7c4c3fb (2026-12-29) took 4.5 KB out of
    // the main one; the child text did not change, and its own ceiling above holds it.
    expect(bytes * 7).toBeLessThan(main);
  });

  it('is not rendered where the main document has no work lanes', () => {
    const switches = { ...fleet.switches, messaging: false, director: false };
    expect(renderChildGuidance(profileContext(GUIDANCE_ENGINES[0]!, switches), levels('unrestricted'))).toBeNull();
  });
});
