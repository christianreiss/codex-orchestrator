/**
 * Writes `docs/reports/guidance-size.md`: bytes of the served fleet guidance per profile,
 * engine and section (proposal §9, M0).
 *
 *   npm run guidance:size                          regenerate the report
 *   npm run guidance:size -- --freeze-released DIR write the released copy per engine
 *
 * `--freeze-released` renders profile `all-on` with the renderer of the checkout DIR (the
 * tagged release) into `api/test/fixtures/guidance/released/<engine>.md`, which the inverse
 * guard in `test/unit/services/guidance-rules.test.ts` reads. Run it once per release, with
 * DIR a checkout of that release; without DIR it freezes this tree.
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { renderGuidanceSizeReport } from '../src/services/guidance/size-report.js';
import { CURRENT_RENDERER, GUIDANCE_ENGINES, guidanceProfile, renderGuidanceProfile, type GuidanceRenderer } from '../src/services/guidance/profiles.js';

const API = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const ROOT = resolve(API, '..');

async function rendererAt(checkout: string): Promise<GuidanceRenderer> {
  const services = join(resolve(checkout), 'api/src/services');
  const features = await import(join(services, 'managed-agents-features.ts'));
  const composer = await import(join(services, 'agent-policy-composer.ts'));
  const levels = await import(join(services, 'agent-security-levels.ts'));
  return {
    renderManagedAgentFeatures: features.renderManagedAgentFeatures,
    renderAgentPolicyBase: composer.renderAgentPolicyBase,
    defaultAgentPolicyComposition: composer.defaultAgentPolicyComposition,
    AGENT_POLICY_MODULE_IDS: composer.AGENT_POLICY_MODULE_IDS,
    SECURITY_PRESETS: levels.SECURITY_PRESETS,
  };
}

const args = process.argv.slice(2);
const freeze = args.indexOf('--freeze-released');
if (freeze >= 0) {
  const from = args[freeze + 1];
  const renderer = from ? await rendererAt(from) : CURRENT_RENDERER;
  const dir = join(API, 'test/fixtures/guidance/released');
  mkdirSync(dir, { recursive: true });
  for (const engine of GUIDANCE_ENGINES) {
    const body = renderGuidanceProfile(engine, guidanceProfile('all-on'), { renderer });
    writeFileSync(join(dir, `${engine}.md`), body);
    console.log(`${engine}: ${Buffer.byteLength(body, 'utf8')} B`);
  }
  // Which release the copy is, for the reader of a failing inverse guard.
  const release = execFileSync('git', ['-C', from ?? ROOT, 'describe', '--tags', '--always'], { encoding: 'utf8' }).trim();
  writeFileSync(join(dir, 'RELEASE'), `${release}\n`);
  console.log(`release: ${release}`);
} else {
  const file = join(ROOT, 'docs/reports/guidance-size.md');
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, renderGuidanceSizeReport());
  console.log(`wrote ${file}`);
}
