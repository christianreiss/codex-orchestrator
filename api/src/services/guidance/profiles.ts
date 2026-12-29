/**
 * Host profiles for measuring the served fleet guidance (proposal §3.2 and §9, M0).
 *
 * The size budget, the size report (`scripts/guidance-size.ts`) and the rule guards render
 * the document through these profiles, so that a test measures what production serves
 * rather than a fixture that drifted from it. The production profiles follow the fleet as
 * recorded on 2026-12-15: every stored switch on, the unrestricted posture, all ten composer
 * modules, the long commit style with AI attribution, and a Codex + Claude tier table.
 * Plans and the project board are off by default (`plans_enabled`, `project_board_enabled`),
 * so only `all-on` turns them on.
 *
 * Nothing here is read at runtime by the server.
 */
import { renderManagedAgentFeatures, type ManagedAgentFeatureContext, type ManagedFeatureState } from '../managed-agents-features.js';
import { AGENT_POLICY_MODULE_IDS, defaultAgentPolicyComposition, renderAgentPolicyBase } from '../agent-policy-composer.js';
import { SECURITY_PRESETS } from '../agent-security-levels.js';
import { ENGINE_CLAUDE, ENGINE_CODEX, ENGINE_GROK, ENGINE_KIMI, ENGINES, type Engine } from '../../util/engine.js';
import type { ModelTierRow } from '../model-tiers.js';

/** The renderer entry points a profile needs. Injectable so the released copy can be rendered by an older checkout. */
export interface GuidanceRenderer {
  renderManagedAgentFeatures: (...args: Parameters<typeof renderManagedAgentFeatures>) => { body: string };
  renderAgentPolicyBase: (input: unknown) => { content: string; provenance: unknown[] };
  defaultAgentPolicyComposition: () => object;
  AGENT_POLICY_MODULE_IDS: readonly string[];
  SECURITY_PRESETS: ReadonlyArray<{ id: string; levels: object }>;
}

export const CURRENT_RENDERER: GuidanceRenderer = {
  renderManagedAgentFeatures,
  renderAgentPolicyBase,
  defaultAgentPolicyComposition,
  AGENT_POLICY_MODULE_IDS,
  SECURITY_PRESETS,
};

export interface GuidanceSwitches {
  /** Fleet MCP reachable: memory, projects, secrets, Director, transfers, feedback, workflows, plans. */
  mcp: boolean;
  skills: boolean;
  messaging: boolean;
  projects: boolean;
  workflows: boolean;
  plans: boolean;
  board: boolean;
  director: boolean;
  transfers: boolean;
  secrets: boolean;
  feedback: boolean;
  advisor: boolean;
  /** System Spawn: a VIP host with the fleet switch on. */
  vip: boolean;
  /** The built-in browser: fleet switch and host switch both on. */
  browser: boolean;
  /** Calls to the operator's phone: the switches are on and a phone can be called. */
  calls: boolean;
  tiers: boolean;
  subagent: boolean;
  apiKeys: boolean;
}

export interface GuidanceProfile {
  id: string;
  label: string;
  /** A profile some production host is served today. */
  production: boolean;
  /** Carries a byte ceiling in `budget.ts`: the production profiles and the upper bounds. */
  budget: boolean;
  switches: GuidanceSwitches;
  /** Posture preset; production runs `unrestricted`, a fresh install `standard`. */
  preset?: string;
}

const PRODUCTION: GuidanceSwitches = {
  mcp: true, skills: true, messaging: true, projects: true, workflows: true, plans: false, board: false,
  director: true, transfers: true, secrets: true, feedback: true, advisor: true, vip: false, browser: false, calls: true,
  tiers: true, subagent: true, apiKeys: true,
};
const off = (o: Partial<GuidanceSwitches>): GuidanceSwitches => ({ ...PRODUCTION, ...o });

export const GUIDANCE_PROFILES: readonly GuidanceProfile[] = [
  { id: 'fleet', label: 'Production host: every stored switch on, not VIP', production: true, budget: true, switches: PRODUCTION },
  { id: 'fleet-vip', label: 'Production VIP host: adds System Spawn', production: true, budget: true, switches: off({ vip: true }) },
  { id: 'all-on', label: 'Every switch on, Plans, the project board and the browser included', production: false, budget: true, switches: off({ vip: true, browser: true, plans: true, board: true }) },
  { id: 'all-on-standard', label: 'As `all-on`, at the Standard posture a fresh install starts with', production: false, budget: true, preset: 'standard', switches: off({ vip: true, browser: true, plans: true, board: true }) },
  { id: 'messaging-off', label: 'Synthetic: Agent Messaging off (takes Advisor, Workflows and Plans with it)', production: false, budget: false, switches: off({ messaging: false }) },
  { id: 'plain', label: 'Synthetic: no Projects, Workflows, Advisor or Feedback', production: false, budget: false, switches: off({ projects: false, workflows: false, advisor: false, feedback: false }) },
  { id: 'solo', label: 'Synthetic: also no messaging, Director or transfers', production: false, budget: false, switches: off({ messaging: false, director: false, transfers: false, projects: false, workflows: false, advisor: false, feedback: false }) },
  { id: 'floor', label: 'Synthetic: no fleet MCP, no messaging, no Skills', production: false, budget: false, switches: off({ mcp: false, messaging: false, skills: false, apiKeys: false, subagent: false }) },
  { id: 'no-skills', label: 'Synthetic: every stored switch on, no Skills served', production: false, budget: false, switches: off({ skills: false }) },
];

export function guidanceProfile(id: string): GuidanceProfile {
  const profile = GUIDANCE_PROFILES.find((each) => each.id === id);
  if (!profile) throw new Error(`unknown guidance profile: ${id}`);
  return profile;
}

/** The tier table production serves a Codex + Claude host (2026-12-15). */
export const PRODUCTION_TIER_TABLE: ModelTierRow[] = [
  { tier: 1, models: [{ engine: ENGINE_CODEX, model: 'gpt-6-luna' }, { engine: ENGINE_CLAUDE, model: 'claude-haiku-5-5' }] },
  { tier: 2, models: [{ engine: ENGINE_CODEX, model: 'gpt-6.1-terra' }] },
  { tier: 3, models: [{ engine: ENGINE_CODEX, model: 'gpt-6.2-sol' }, { engine: ENGINE_CLAUDE, model: 'claude-sonnet-5-5' }] },
  { tier: 4, models: [{ engine: ENGINE_CODEX, model: 'gpt-6.3-astra' }, { engine: ENGINE_CLAUDE, model: 'claude-opus-5-5' }] },
  { tier: 5, models: [{ engine: ENGINE_CLAUDE, model: 'claude-fable-5-2' }] },
] as ModelTierRow[];

const CONFIGURED: Record<Engine, { engine: Engine; model: string; tier: number }> = {
  [ENGINE_CODEX]: { engine: ENGINE_CODEX, model: 'gpt-6.3-astra', tier: 4 },
  [ENGINE_CLAUDE]: { engine: ENGINE_CLAUDE, model: 'claude-opus-5-5', tier: 4 },
  [ENGINE_GROK]: { engine: ENGINE_GROK, model: 'grok-4.7', tier: 3 },
  [ENGINE_KIMI]: { engine: ENGINE_KIMI, model: 'kimi-k3', tier: 3 },
};

const on = (count?: number): ManagedFeatureState => ({ enabled: true, reason: 'ok', ...(count === undefined ? {} : { count }) });
const no = (reason: string): ManagedFeatureState => ({ enabled: false, reason });

/** The feature context `host-agents.ts` would build for a host with these switches. */
export function profileContext(engine: Engine, s: GuidanceSwitches, table: ModelTierRow[] = PRODUCTION_TIER_TABLE): ManagedAgentFeatureContext {
  const mcp = s.mcp;
  return {
    engine,
    skills: s.skills && (engine !== ENGINE_CODEX || mcp) ? on(70) : no('no_skills'),
    skillsTransport: engine === ENGINE_CODEX || (engine === ENGINE_CLAUDE && mcp) ? 'mcp' : 'native',
    memory: mcp ? on() : no('mcp_disabled'),
    projects: mcp && s.projects ? on() : no('projects_disabled'),
    slopJobs: on(),
    projectChangelog: on(),
    projectBoard: s.board ? on() : no('project_board_disabled'),
    browser: mcp && s.browser ? on() : no('browser_disabled'),
    calls: mcp && s.calls ? on() : no('no_phone'),
    secrets: mcp && s.secrets ? on(177) : no('secrets_disabled'),
    apiKeysInChat: s.apiKeys ? on() : no('disabled'),
    agentMessaging: s.messaging ? on() : no('master_disabled'),
    messagingSkill: s.skills && (engine !== ENGINE_CODEX || mcp) ? on() : no('no_skills'),
    claimsSkill: s.skills && (engine !== ENGINE_CODEX || mcp) ? on() : no('no_skills'),
    hostSpawn: mcp && s.vip ? on() : no('vip_and_fleet_switch'),
    gitDirector: mcp && s.director ? on(1) : no('git_director_disabled'),
    fileTransfer: mcp && s.transfers ? on() : no('transfers_disabled'),
    advisor: s.messaging && s.advisor ? on() : no('advisor_disabled'),
    workflows: s.messaging && mcp && s.workflows ? on() : no('workflows_disabled'),
    plans: s.messaging && mcp && s.plans ? on() : no('plans_disabled'),
    feedback: mcp && s.feedback ? on() : no('feedback_disabled'),
    feedbackMode: 'source_developer',
    gitCommitSettings: { message_style: 'long', ai_attribution: true },
    modelTiers: { ...(s.tiers ? on(8) : no('disabled')), table, configured: CONFIGURED[engine] },
    subagentModelSelection: { ...(s.subagent ? on() : no('disabled')), table },
  } as ManagedAgentFeatureContext;
}

export interface RenderProfileOptions {
  /** Posture preset id; overrides the profile's. */
  preset?: string;
  /** `all`: the ten modules production enables; `default`: a fresh install's set. */
  modules?: 'all' | 'default';
  table?: ModelTierRow[];
  renderer?: GuidanceRenderer;
}

/** The fleet part of the document a host with this profile is served (no host-specific text). */
export function renderGuidanceProfile(engine: Engine, profile: GuidanceProfile, options: RenderProfileOptions = {}): string {
  const r = options.renderer ?? CURRENT_RENDERER;
  const composition = options.modules === 'default'
    ? r.defaultAgentPolicyComposition()
    : { ...r.defaultAgentPolicyComposition(), enabled_modules: [...r.AGENT_POLICY_MODULE_IDS] };
  const base = r.renderAgentPolicyBase(composition);
  const preset = r.SECURITY_PRESETS.find((each) => each.id === (options.preset ?? profile.preset ?? 'unrestricted'));
  if (!preset) throw new Error(`unknown security preset: ${options.preset}`);
  const context = profileContext(engine, profile.switches, options.table);
  return r.renderManagedAgentFeatures(
    base.content,
    context,
    { ...preset.levels } as Parameters<typeof renderManagedAgentFeatures>[2],
    base.provenance as Parameters<typeof renderManagedAgentFeatures>[3],
    0,
    'informal',
  ).body;
}

/** `## ` sections of a rendered document; the text before the first heading is `(preamble)`. */
export function guidanceSections(body: string): Array<{ heading: string; text: string }> {
  const out: Array<{ heading: string; text: string }> = [];
  let heading = '(preamble)';
  let buf: string[] = [];
  for (const line of body.split('\n')) {
    if (line.startsWith('## ')) {
      out.push({ heading, text: `${buf.join('\n')}\n` });
      heading = line.slice(3).trim();
      buf = [line];
    } else buf.push(line);
  }
  out.push({ heading, text: buf.join('\n') });
  return out.filter((section) => section.text.trim() !== '');
}

export const GUIDANCE_ENGINES: readonly Engine[] = ENGINES;
