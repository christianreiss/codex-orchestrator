import { describe, it, expect } from 'vitest';
import { McpToolsRegistry, type ToolDeps } from '../../../src/services/mcp-tools.js';
import {
  managedCocoManifest,
  managedCocoBootstrapGuidance,
} from '../../../src/services/managed-coco-skill.js';
import { renderManagedAgentFeatures } from '../../../src/services/managed-agents-features.js';
import { buildManagedWatchdogSkill } from '../../../src/services/managed-watchdog-skill.js';
import { buildManagedWakeCronSkill } from '../../../src/services/managed-wake-cron-skill.js';
import { managedSkillManagerManifest } from '../../../src/services/managed-skill-manager.js';
import { AGENT_MESSAGING_TOOLS } from '../../../src/services/agent-messaging-tool-names.js';
import { MANAGED_BLOCK_UNNAMED_TOOLS } from '../../helpers/unnamed-tools.js';
import { CURATION_TOOLS } from '../../../src/services/client-config.js';
import { ENGINE_CLAUDE, ENGINE_CODEX } from '../../../src/util/engine.js';

/**
 * `docs/MCP.md` and the manual article are pinned against the registry, but the
 * text agents actually act on is not those: it is the CoCo skill manifest, the
 * CoCo bootstrap guidance and the managed AGENTS/CLAUDE memory block, all of
 * which name tools as free prose and all of which
 * ship to every host. A rename in `api/src/services/mcp-tools.ts` leaves the
 * fleet instructed to call tools that no longer exist, and nothing fails —
 * agents just quietly stop using the store.
 *
 * This scan pulls every snake_case identifier out of that shipped content and
 * requires each one to be a tool the registry registers, `foo_*` family
 * spellings included.
 */

/**
 * The registry only has to be built to be listed, so empty stubs are enough to
 * switch on every optional group. Same shape as `manual-mcp-tool-catalogue.test.ts`.
 */
const ALL_DEPS = {
  feedback: {},
  memories: {},
  sharedMemories: {},
  projects: {},
  skills: {},
  resources: {},
  fs: {},
  secrets: {},
  gitDirector: {},
  transfers: {},
  slopJobs: {},
  changelog: {},
  board: {},
  schedules: {},
  taskMessaging: {},
  workflows: {},
  plans: {},
  apiKeyRequests: {},
  browser: {},
  calls: {},
} as unknown as ToolDeps;

// 'operator' sees the host tools too, so this is the whole registry.
const registered = new McpToolsRegistry(ALL_DEPS).list('operator').map((tool) => tool.name);

/**
 * Snake_case identifiers, which is how these documents spell tool names —
 * mostly unbackticked, so the whole text is scanned rather than code spans.
 * At least one underscore is required, which is what keeps `memory://`,
 * `context/` and the `~/.claude/.../memory/` paths out of the results, and a
 * trailing `_*` is kept so family spellings can be checked as families.
 */
const IDENTIFIER = /[a-z][a-z0-9]*(?:_(?:[a-z0-9]+|\*))+/g;

/**
 * Identifiers in this content that are deliberately not tool names, with the
 * reason each one is there. Anything not listed here has to be a live tool.
 */
const NON_TOOL_TOKENS: Record<string, string> = {
  claim_connection_required: 'Native ownership denial error code described in recovery guidance, not a callable tool.',
  reply_to: 'Shared room message field identifying the parent event UUID, not a tool.',
  room_id: 'Shared room and attachment context field, not a tool.',
  client_request_id: 'stable retry UUID argument of resource_claim_acquire and other writes, not a tool.',
  author_role: 'agent_chat_read event field the server stamps "owner" for the fleet owner, not a tool.',
  delivery_class: 'Explicit queue routing argument.',
  task_result: 'Explicit outcome argument on agent_reply for accepted work.',
  allow_implicit_invocation: 'skill_list listing field gating implicit Skill use, not a tool.',
  coalesce_key: 'Explicit pending event stream key.',
  answer_mode: 'Operator question answer mode argument, not a tool.',
  notice_id: 'Stable classified attention identifier, not a tool.',
  request_id: 'Stable argument for planned reboot idempotency, not a tool name.',
  effective_scope: 'agent_list response field describing discovery fallback scope, not a tool',
  checkout_root: 'agent_list response field identifying the checkout used for occupancy discovery, not a tool',
  presence_notice: 'informational session-bound bus message kind, not a tool',
 task_key: 'stable watchdog task identity',
 duration_seconds: 'bounded watchdog lifetime',
  git_director_worktree_ambiguous: "error code requiring explicit registration to repair duplicate clone mappings, not a tool",
 max_recovery_attempts: 'optional recovery budget argument',
 task_result_status: 'domain outcome metadata field',
 adapter_upgrade_required: 'queued delivery reason when its adapter lacks contract v2',

  next_cursor: 'schedule_list pagination response field, not a tool',
  wait_seconds: 'advisor_status argument that waits for the answer, not a tool',
  // The board write contract #coco teaches (card #3): arguments, answer fields and error codes.
  cursor_expired: 'board_changes_since error code that asks for a fresh sync, not a tool',
  lease_id: 'the lease proof field board_claim_acquire returns, not a tool',
  expected_revision: 'the optimistic-concurrency argument of every board card change and of the per-object plan_* writes, not a tool',
  version_conflict: 'board error code for a card changed since it was read, not a tool',
  'claim_*': 'the board lease error codes (claim_required, claim_busy, claim_expired, claim_invalid), not tools',
  dry_run: 'the check-only argument of every board write, not a tool',
  field_errors: 'the per-field part of a structured board error, not a tool',
  next_step: 'the instruction a structured board error carries per field, not a tool',
  allowed_actions: 'a board_cards_get include and card field, not a tool',
  production_confirmed: 'a board_card_transition parameter of the release rule, not a tool',
  release_version: 'a board_card_transition parameter of the release rule, not a tool',
  interval_minutes: 'schedule timing argument, not a tool',
  progress_timeout_seconds: 'explicit recovery timeout argument, not a tool',
  stored_name: 'the file key in project:// resource URIs and the project_file_* argument, not a tool',
  next_offset: 'a shared_memory_read response field #coco tells agents to follow',
  latest_seq: 'a project_bootstrap/project_changes response field, not a tool',
  expected_sha256: 'the optimistic-concurrency argument of shared_memory_write, not a tool',
  display_name: 'optional skill_store display metadata, not a tool',
  message_id: 'the inbound delivery id agent_reply answers and agent_message_get reads, not a tool',
  client_message_id: 'the stable publication retry identity, not a tool',
  changed_paths:
    'the git_merge_request argument carrying `git diff --name-only base...head`, not a tool',
  worktree_path:
    'the caller-identity argument shared by git_register and project_card_claim, not a tool',
  ttl_seconds: 'the required expiry argument of transfer_put, not a tool',
  expires_at: 'the deadline a transfer_put reply carries back, not a tool',
  content_sha256: 'the checksum on a transfer_get reply that lets a peer verify the bytes, not a tool',
  due_at: 'the card scheduling argument of project_card_create/_update, not a tool',
  depends_on: 'the card ordering argument of project_card_create/_update, not a tool',
  card_id: 'the card argument of the project_changelog_* tools, not a tool',
  board_template: 'the lane set project_create provisions the board with, not a tool',
  receiver_unavailable:
    'the status agent_listen returns when the native receiver is down, so a model does not yield on a dead line, not a tool',
  schedule_host_not_persistent:
    'the refusal code for a persistent schedule on a non-persistent host, not a tool',
  report_url: 'the workflow run report link the Workflows section tells agents to return, not a tool',
};

interface Mention {
  /** File plus the function that produced the text, so a failure names the source. */
  source: string;
  name: string;
}

const guidance = managedCocoBootstrapGuidance();
const enabled = { enabled: true, reason: 'ok' };

const CONTENT: Array<{ source: string; text: string }> = [
 { source: 'managed-watchdog-skill.ts', text: buildManagedWatchdogSkill('2026-10-08T00:00:00Z').manifest },
  { source: 'managed-wake-cron-skill.ts', text: buildManagedWakeCronSkill('2026-10-08T00:00:00Z').manifest },
  { source: 'api/src/services/managed-coco-skill.ts managedCocoManifest()', text: managedCocoManifest() },
  {
    source: 'api/src/services/managed-coco-skill.ts managedCocoBootstrapGuidance().instructions',
    text: guidance.instructions,
  },
  ...guidance.quickstart.map((line, i) => ({
    source: `api/src/services/managed-coco-skill.ts managedCocoBootstrapGuidance().quickstart[${i}]`,
    text: line,
  })),
  ...[ENGINE_CODEX, ENGINE_CLAUDE].map((engine) => ({
    source: `api/src/services/managed-agents-features.ts renderManagedAgentFeatures('${engine}')`,
    text: renderManagedAgentFeatures('', {
      engine,
      skills: { ...enabled, count: 1 },
      memory: enabled,
      projects: enabled,
      browser: enabled,
      secrets: { ...enabled, count: 1 },
      apiKeysInChat: enabled,
      agentMessaging: enabled,
      gitDirector: { ...enabled, count: 1 },
      fileTransfer: { ...enabled, count: 1 },
      feedback: enabled,
      advisor: enabled,
      // The Workflows section names `workflow_*` (clx) and `agent_workflow_*`
      // (cxx-agent); rendered off, none of those names would be checked.
      workflows: enabled,
      // The Plans section (card #2) names `plan_*` (clx) and `agent_self` (cxx-agent).
      plans: enabled,
    }).body,
  })),
  {
    source: 'api/src/services/managed-skill-manager.ts managedSkillManagerManifest()',
    text: managedSkillManagerManifest(),
  },
];

const mentions: Mention[] = CONTENT.flatMap(({ source, text }) =>
  [...new Set([...text.matchAll(IDENTIFIER)].map((match) => match[0]))].map((name) => ({ source, name })),
);

/**
 * Two servers publish tools to agents, and the managed documents name both.
 * `registered` is the orchestrator's own `clx` server; `AGENT_MESSAGING_TOOLS`
 * is the `cxx-agent` stdio server the wrapper starts itself. A name from either
 * is live; a name from neither is a document telling the fleet to call
 * something that does not exist.
 */
const live = [...registered, ...AGENT_MESSAGING_TOOLS];

/** A `foo_*` family is live when some server has at least one tool with that prefix. */
function isLive(name: string): boolean {
  if (name.endsWith('_*')) {
    const prefix = name.slice(0, -1);
    return live.some((tool) => tool.startsWith(prefix));
  }
  return live.includes(name);
}

const named = (mention: Mention): string => `${mention.source}: ${mention.name}`;

describe('mcp tool names in managed agent-facing content', () => {
  it('extracts the identifiers it is meant to check', () => {
    // A scan that silently matched nothing would pass the assertion below.
    expect(registered.length).toBeGreaterThan(40);
    expect(mentions.length).toBeGreaterThan(40);
    for (const { source } of CONTENT) {
      expect(mentions.filter((mention) => mention.source === source).length).toBeGreaterThan(0);
    }
    const found = new Set(mentions.map((mention) => mention.name));
    expect(found).toContain('project_bootstrap');
    expect(found).toContain('project_memory_upsert');
    expect(found).toContain('shared_memory_append');
    expect(found).toContain('shared_memory_*');
    expect(found).toContain('memory_*');
    // The Agent Messaging block is the only source of cxx-agent tool names, so
    // this pins that the scan still reaches it.
    expect(found).toContain('agent_send');
  });

  it('names only tools the registry registers', () => {
    const dead = mentions.filter(
      (mention) => !(mention.name in NON_TOOL_TOKENS) && !isLive(mention.name),
    );
    expect(
      dead.map(named),
      'this shipped content tells every host to call these, but no tool in ' +
        'api/src/services/mcp-tools.ts (clx) or api/src/services/agent-messaging-tool-names.ts ' +
        '(cxx-agent) registers them — rename the content with the tool, or ' +
        'record the identifier in NON_TOOL_TOKENS here with a reason',
    ).toEqual([]);
  });

  it('keeps every CURATION_TOOLS entry pointing at a registered tool', () => {
    // The Claude permission allowlist: a renamed tool would silently bring
    // back the permission prompt the entry exists to suppress.
    const dead = CURATION_TOOLS.filter((name) => !registered.includes(name));
    expect(
      dead,
      'api/src/services/client-config.ts CURATION_TOOLS names tools the registry does not register',
    ).toEqual([]);
  });

  it('keeps the two tool registries disjoint', () => {
    // This is what makes the union above necessary rather than redundant. If the
    // peer-messaging tools ever move onto the clx server, the union silently
    // stops carrying its weight and this fails instead.
    const overlap = AGENT_MESSAGING_TOOLS.filter((name) => registered.includes(name));
    expect(
      overlap,
      'cxx-agent tools now appear in the clx registry — drop the union in isLive()',
    ).toEqual([]);
  });

  it('keeps every AGENT_MESSAGING_TOOLS entry mentioned by the managed block', () => {
    const found = new Set(mentions.map((mention) => mention.name));
    // A family spelling covers its members, but only a specific one: `agent_*`
    // ("beside `agent_*`") would otherwise count every tool as named.
    const families = (name: string): string[] => {
      const parts = name.split('_');
      return parts.slice(2).map((_, i) => `${parts.slice(0, i + 2).join('_')}_*`);
    };
    const unmentioned = AGENT_MESSAGING_TOOLS.filter(
      (name) =>
        !(name in MANAGED_BLOCK_UNNAMED_TOOLS) && !found.has(name) && !families(name).some((family) => found.has(family)),
    );
    expect(
      unmentioned,
      'the managed Agent Messaging block no longer names these tools — an agent is ' +
        'holding a tool nothing tells it about',
    ).toEqual([]);
  });

  it('keeps the unnamed-tool exemptions honest', () => {
    const found = new Set(mentions.map((mention) => mention.name));
    for (const [tool, reason] of Object.entries(MANAGED_BLOCK_UNNAMED_TOOLS)) {
      expect(AGENT_MESSAGING_TOOLS as readonly string[], `${tool} is not served`).toContain(tool);
      expect(found.has(tool), `${tool} is named by the managed block now — drop the exemption`).toBe(false);
      expect(String(reason).trim()).not.toBe('');
    }
  });

  // The Claude allowlist approves these clx write tools by name. A rename in
  // mcp-tools.ts that misses client-config.ts silently brings back a prompt
  // on every call of the renamed tool.
  it('keeps every CURATION_TOOLS entry pointing at a registered tool', () => {
    const dead = CURATION_TOOLS.filter((name) => !registered.includes(name));
    expect(dead, 'client-config.ts CURATION_TOOLS approves tools the registry does not register').toEqual([]);
  });

  it('keeps the non-tool allowlist honest', () => {
    for (const [token, reason] of Object.entries(NON_TOOL_TOKENS)) {
      expect(mentions.some((mention) => mention.name === token), `${token} is no longer mentioned — drop it`).toBe(true);
      expect(isLive(token), `${token} is a registered tool now — drop it`).toBe(false);
      expect(reason.trim()).not.toBe('');
      expect(reason).not.toContain('\n');
    }
  });
});
