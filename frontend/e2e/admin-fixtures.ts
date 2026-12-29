import { workflowFixture } from "./workflow-fixtures";
import { manualManifest } from "./manual-manifest";
import { readFileSync } from "node:fs";
import type { Page } from "@playwright/test";
import { CAPABILITIES } from "../src/lib/auth/capabilities";
import { boardFixture } from "./board-fixture";
import { chatFixture } from "./chat-fixtures";
import { planFixture } from "./plan-fixtures";

export const user = {
  id: 1,
  username: "operator",
  name: "Console Operator",
  access_level: "owner",
  roles: ["owner"],
};

export const RENDERED_AGENTS_CONTENT =
  "# Fleet policy\n\nRendered for `console.example.test`.\n\n- Preserve unrelated changes.\n" +
  "- Keep every rendered rule readable.\n".repeat(32);

export const BUILDER_STATE = {
  schema_version: 1,
  template_id: "fleet-standard",
  template_version: 1,
  enabled_modules: ["operating_contract", "security", "midnight_rule"],
  custom_instructions: "",
};

export const SECURITY_LEVELS_STANDARD = {
  autonomy: 3,
  git_history: 1,
  remote_hosts: 1,
  deploy_release: 1,
  destructive_data: 1,
  secrets_exposure: 1,
  security_controls: 1,
  dependencies: 1,
  verification_waiver: 0,
};

export const SECURITY_CATALOG = {
  axes: [
    {
      id: "autonomy",
      label: "Working without asking",
      description: "How much the agent proceeds on its own.",
      enforcement: "mechanical",
      bands: ["Confirm every step", "Ask whenever unsure", "Ask only at a Hard Stop", "State the assumption and proceed", "No check-ins"],
    },
    {
      id: "verification_waiver",
      label: "Skipping verification",
      description: "How much verification may be skipped.",
      enforcement: "prose_only",
      bands: ["Never skip", "Skip only unrelated checks", "Skip when told", "Skip by default", "Skip freely"],
    },
  ],
  presets: [
    { id: "contained", label: "Contained", description: "Refuses every privileged action.", levels: { ...SECURITY_LEVELS_STANDARD, autonomy: 0 } },
    { id: "standard", label: "Standard", description: "Today's fleet policy.", levels: SECURITY_LEVELS_STANDARD },
  ],
  bands: ["Refuse", "Ask", "On request", "Announce", "Proceed"],
  default_levels: SECURITY_LEVELS_STANDARD,
};

/**
 * A rendered document with real `##` sections, for the provenance tests. The
 * default render fixture deliberately keeps its heading-free content, because
 * the copy-exactness test compares the clipboard against it byte for byte.
 */
export const PROVENANCE_DOC = [
  "# Fleet Agent Policy",
  "",
  "## Hard Stop Lines",
  "",
  "Stop and ask only when at least one applies.",
  "",
  "## Operating Contract (FAST)",
  "",
  "Execute and verify.",
  "",
  "## Security and Trust Boundaries",
  "",
  "Never commit secrets.",
  "",
].join("\n");

export const PROVENANCE_ENTRIES = [
  { key: "policy:hard_stops", label: "Hard Stop Lines", group: "policy", headings: ["Hard Stop Lines"] },
  {
    key: "module:operating_contract",
    label: "Operating Contract",
    group: "module",
    headings: ["Operating Contract (FAST)"],
  },
  {
    key: "module:security",
    label: "Security and trust boundaries",
    group: "module",
    headings: ["Security and Trust Boundaries"],
  },
];

export const BUILDER_CATALOG = {
  template_id: "fleet-standard",
  template_version: 1,
  required: [
    { id: "fleet_identity", label: "Fleet identity", description: "Managed by Iris.", required: true, default_enabled: true },
    { id: "safety_floor", label: "Precedence and safety floor", description: "Non-overridable boundaries.", required: true, default_enabled: true },
    { id: "hard_stops", label: "Hard Stop Lines", description: "Explicit stop conditions.", required: true, default_enabled: true },
  ],
  modules: [
    { id: "operating_contract", label: "Operating Contract", description: "Execute and verify.", required: false, default_enabled: true },
    { id: "security", label: "Security and trust boundaries", description: "Protect secrets and checks.", required: false, default_enabled: true },
    { id: "midnight_rule", label: "Midnight Rule", description: "Keep late-night scope small.", required: false, default_enabled: true },
  ],
};

/**
 * Every direct destination from the shared route registry. Keep this explicit
 * rather than importing the registry into Playwright: a stale test should
 * fail when a route is renamed without its browser contract being reviewed.
 */
/** The browser answers, one agent works in it, one task waits, one is over. */
export const BROWSER_STATE = { enabled: true, source: "local", remote_url: null, remote_token_set: false, remote_ca_set: false, reachable: true, reason: null, running: 1 };
export const BROWSER_TASKS = {
  tasks: [
    { id: "b0000000-0000-4000-8000-000000000001", name: "Download the December invoice", host_id: 1, host: "atlas.example.org", agent: "Annika", status: "open", running: true, run_count: 7, last_run_status: "ok", created_at: "2026-12-20T12:00:00.000Z", updated_at: "2026-12-20T12:20:00.000Z", closed_at: null, tabs: [{ tab_id: 11, title: "Invoices", url: "https://billing.example.com/invoices" }] },
    { id: "b0000000-0000-4000-8000-000000000002", name: "Order status", host_id: 2, host: "lab.example.org", agent: "Kai", status: "open", running: false, run_count: 2, last_run_status: "unknown", created_at: "2026-12-20T11:00:00.000Z", updated_at: "2026-12-20T11:20:00.000Z", closed_at: null, tabs: [{ tab_id: 12, title: "Orders", url: "https://shop.example.com/orders" }] },
    { id: "b0000000-0000-4000-8000-000000000003", name: "Opening hours", host_id: 2, host: "lab.example.org", agent: null, status: "closed", running: false, run_count: 1, last_run_status: "ok", created_at: "2026-12-19T11:00:00.000Z", updated_at: "2026-12-19T11:20:00.000Z", closed_at: "2026-12-19T11:20:00.000Z", tabs: [] },
  ],
  other_tabs: [],
};

const ADVISOR_CALLER = { address_id: "4f1c2d3e-0000-4000-8000-00000000c0de", name: "Marianne", engine: "claude", host: "biest.example" };
export const ADVISOR_HEALTH = {
  host: { id: 264, fqdn: "advisor.internal", engines: "codex,claude" },
  daemon: { enabled: true, connected: true, version: "1.1.9", engines: ["codex", "claude"], effort_version: 1, connected_at: "2026-12-20T09:00:00.000Z", error: null, max_parallel: 8, idle_minutes: 60, busy: 1, open: 2 },
  availability: { enabled: true, reason: "ok", default: { engine: "codex", model: "gpt-5.6-terra" }, models: [{ engine: "codex", model: "gpt-5.6-terra", tier: 4 }, { engine: "claude", model: "claude-opus-5-5", tier: 4 }] },
  guidance: { enabled: true, reason: "ok" },
  last_24h: { opened: 3, failed: 1, turns: 4 },
};
export const ADVISOR_SESSIONS = [
  { advisor_session_id: "a0000000-0000-4000-8000-000000000001", caller: ADVISOR_CALLER, kind: "verify", status: "open", busy: true, engine: "codex", model: "gpt-5.6-terra", effort: "max", turns: 1, verdict: "disagree", close_reason: null, created_at: "2026-12-20T12:10:00.000Z", closed_at: null, duration_seconds: 1260 },
  { advisor_session_id: "a0000000-0000-4000-8000-000000000002", caller: { ...ADVISOR_CALLER, name: "Annika", engine: "codex", host: "docker01.example" }, kind: "tier_check", status: "closed", busy: false, engine: "claude", model: "claude-opus-5-5", effort: "xhigh", turns: 2, verdict: "agree", close_reason: "done", created_at: "2026-12-20T10:00:00.000Z", closed_at: "2026-12-20T10:14:00.000Z", duration_seconds: 840 },
  { advisor_session_id: "a0000000-0000-4000-8000-000000000003", caller: { ...ADVISOR_CALLER, name: "Kai", engine: "kimi", host: "lab.example" }, kind: "general", status: "failed", busy: false, engine: "codex", model: "gpt-5.6-terra", effort: null, turns: 1, verdict: null, close_reason: "offer_expired", created_at: "2026-12-20T08:00:00.000Z", closed_at: "2026-12-20T08:10:00.000Z", duration_seconds: 600 },
];
export const ADVISOR_SESSION_DETAIL = {
  ...ADVISOR_SESSIONS[0],
  verdict: { verdict: "disagree", summary: "The retry loop has no upper bound." },
  diagnostic: null,
  advisor_address: "agent:5e000000-0000-4000-8000-000000000005",
  conversation_id: null,
  last_turn: null,
  turn_log: [
    { turn: 1, kind: "verify", model: "gpt-5.6-terra", effort: "max", status: "completed", verdict: "disagree", diagnostic: null, question: "Is the retry loop in sync.ts bounded?", reply: "No. `retry()` loops until success.\n\n```json\n{\"verdict\":\"disagree\",\"summary\":\"Unbounded retry.\"}\n```", started_at: "2026-12-20T12:10:00.000Z", finished_at: "2026-12-20T12:12:30.000Z", duration_seconds: 150 },
    { turn: 2, kind: "verify", model: "gpt-5.6-terra", effort: "max", status: "pending", verdict: null, diagnostic: null, question: "Bounded at 3 attempts with backoff now?", reply: null, started_at: "2026-12-20T12:30:00.000Z", finished_at: null, duration_seconds: null },
  ],
};

/** Asked when a page is left that holds unsaved work (`DraftGuard`). */
export const LEAVE = "Leave without saving your changes?";
/** Answers the console's own question before unsaved work goes; `title` is that question. */
export async function answerDraft(page: Page, title: string, answer: "Keep editing" | "Discard"): Promise<void> {
  const question = page.getByRole("dialog", { name: title, exact: true });
  await question.getByRole("button", { name: answer, exact: true }).click();
  await question.waitFor({ state: "hidden" });
}

export const CANONICAL_DESTINATIONS = [
  { path: "/dashboard", heading: "Overview", title: "Overview" },
  { path: "/accounts", heading: "Accounts", title: "Accounts" },
  { path: "/agents", heading: "Agents", title: "Agents" },
  { path: "/activity", heading: "Activity", title: "Activity" },
  { path: "/reports", heading: "Feedback", title: "Feedback" },
  { path: "/hosts", heading: "Hosts", title: "Hosts" },
  { path: "/engines", heading: "Engines", title: "Engines" },
  { path: "/limits", heading: "Usage limits", title: "Usage limits" },
  { path: "/settings", heading: "Settings", title: "Settings" },
  { path: "/projects", heading: "Projects", title: "Projects" },
  { path: "/agent-messaging", heading: "Messaging", title: "Messaging" },
  { path: "/schedules", heading: "Wake-ups", title: "Wake-ups" },
  { path: "/git-director", heading: "Git merges", title: "Git merges" },
  { path: "/transfers", heading: "Shared files", title: "Shared files" },
  { path: "/advisor", heading: "Advisor", title: "Advisor" },
  { path: "/browser", heading: "Browser", title: "Browser" },
  { path: "/library", heading: "Library", title: "Library" },
  { path: "/library?type=memories", heading: "Library", title: "Library" },
  { path: "/library?type=subagents", heading: "Library", title: "Library" },
  { path: "/library/agent-rules", heading: "Library", title: "Library" },
  { path: "/people", heading: "People", title: "People" },
  { path: "/api-keys", heading: "API keys", title: "API keys" },
  { path: "/secrets", heading: "Secrets", title: "Secrets" },
  { path: "/manual", heading: "Manual", title: "Manual" },
  { path: "/account", heading: "My account", title: "My account" },
] as const;

/**
 * A Chatty conversation whose latest answer carries server-resolved rich elements
 * for the fixture host (`/admin/hosts/1/detail`). The earlier answer's suggestion
 * and the tampered entries must never render.
 */
export const CHATTY_RICH_EVENTS = [
  { id: 1, kind: "user", runId: "run-old", createdAt: "2026-10-28T08:00:00Z", body: { text: "Hallo" } },
  { id: 2, kind: "answer", runId: "run-old", createdAt: "2026-10-28T08:00:01Z", body: { text: "Hallo! Wie kann ich helfen?", engine: "codex", model: "test", elements: [{ type: "suggestion", text: "Alte Rückfrage" }] } },
  { id: 3, kind: "user", runId: "run", createdAt: "2026-10-28T08:01:00Z", body: { text: "Habe ich einen Host console.example.test?" } },
  {
    id: 4,
    kind: "answer",
    runId: "run",
    createdAt: "2026-10-28T08:01:05Z",
    body: {
      text: "Ja, **console.example.test** ist registriert und online.",
      engine: "codex",
      model: "test",
      sources: [],
      elements: [
        { type: "link", kind: "host", label: "Open host console.example.test", path: "/hosts/1" },
        { type: "link", kind: "manual", label: "Help: Hosts", path: "/manual/hosts" },
        { type: "link", kind: "host", label: "Externer Link", path: "https://evil.example/" },
        { type: "link", kind: "host", label: "Doppelte Basis", path: "/admin/hosts/1" },
        { type: "link", kind: "page", label: "Skript", path: "javascript:alert(1)" },
        { type: "suggestion", text: "Ist console.example.test aktuell?" },
      ],
      elements_omitted: 1,
    },
  },
];

/** `GET /admin/provider-keys`: one verified OpenAI key, every other provider empty. */
export const PROVIDER_KEYS_FIXTURE = {
  providers: [
    { provider: "openai", label: "OpenAI", engine: "codex", engine_enabled: true, default_base_url: "https://api.openai.com/v1", surface: "openai", base_path: "/v1", source: "emulated", fallback: null, counts: { total: 1, active: 1, usable: 1 }, credit_supported: true, key_order: [1], current_key_id: 1 },
    { provider: "anthropic", label: "Anthropic", engine: "claude", engine_enabled: true, default_base_url: "https://api.anthropic.com/v1", surface: "anthropic", base_path: "/anthropic/v1", source: "emulated", fallback: null, counts: { total: 0, active: 0, usable: 0 }, credit_supported: true, key_order: [], current_key_id: null },
    { provider: "xai", label: "xAI", engine: "grok", engine_enabled: true, default_base_url: "https://api.x.ai/v1", surface: "grok", base_path: "/grok/v1", source: "emulated", fallback: null, counts: { total: 0, active: 0, usable: 0 }, credit_supported: false, key_order: [], current_key_id: null },
    { provider: "moonshot", label: "Moonshot AI", engine: "kimi", engine_enabled: true, default_base_url: "https://api.moonshot.ai/v1", surface: "kimi", base_path: "/kimi/v1", source: "emulated", fallback: null, counts: { total: 0, active: 0, usable: 0 }, credit_supported: false, key_order: [], current_key_id: null },
  ],
  keys: [
    {
      id: 1, provider: "openai", label: "Production OpenAI account with a deliberately long readable name", key_hint: "sk-proj-…a1b2", base_url: null,
      effective_base_url: "https://api.openai.com/v1", sort_order: 0, state: "active", verification_state: "valid", verification_reason: null,
      verification_checked_at: "2026-11-26T08:00:00Z", last_used_at: "2026-11-26T09:00:00Z", last_error_at: null, last_error_status: null,
      last_error_reason: null, credit_supported: true, credit: null, created_by_admin_user_id: 1, created_at: "2026-11-25T08:00:00Z", updated_at: "2026-11-26T08:00:00Z",
    },
  ],
};

/** S6 delivery of an operator message the agent has read and is working on (the active turn). */
function workingDelivery() {
  const accepted = new Date(Date.now() - 60_000).toISOString();
  return {
    state: "working",
    reason: null,
    attempts: 1,
    max_attempts: 12,
    retry_at: null,
    waiting_for_receiver: false,
    accepted_at: accepted,
    read_at: new Date(Date.now() - 59_000).toISOString(),
    processing_at: new Date(Date.now() - 58_000).toISOString(),
    replied_at: null,
    updated_at: new Date(Date.now() - 58_000).toISOString(),
  };
}

export function fixture(pathname: string): Record<string, unknown> {
  const workflow = workflowFixture(pathname);
  if (workflow) return workflow;
  const plans = planFixture(pathname);
  if (plans) return plans;
  if (pathname === "/admin/manual/manifest") return manualManifest() as unknown as Record<string, unknown>;
  if (pathname.startsWith("/admin/advisor/sessions/")) return ADVISOR_SESSION_DETAIL;
  if (pathname.startsWith("/admin/manual/article/")) {
    const slug = pathname.split("/").at(-1)!;
    if (!/^[a-z0-9-]+$/.test(slug)) throw new Error("Invalid manual fixture slug");
    const source = readFileSync(`../public/admin/manual/articles/${slug}.md`, "utf8");
    return { slug, meta: {}, body: source.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, "") };
  }
  switch (pathname) {
    case "/admin/connectors/config": return {
      policy: {
        enabled: false,
        providers: { chatgpt: false, claude: false, grok: false, kimi: false },
        ceiling: { categories: {}, tools: [], hosts: [], projects: [], global: false, sensitive: [] },
      },
      can_manage: true,
      issuer: "https://fleet.example",
      mcp_url: "https://fleet.example/connectors/mcp",
      ready: true,
      hosts: [{ id: 1, name: "host01.example" }],
      projects: ["alpha"],
      catalog: [],
    };
    case "/admin/connectors/connections": return { connections: [] };
    case "/admin/model-tiers": return { levels: [], models: [], updated_at: null };
    case "/admin/speech-input": return {
      engines: Object.fromEntries(["codex", "claude", "grok", "kimi"].map((engine) => [engine, { enabled: true, global: true, override: null, supported: engine !== "kimi" }])),
    };
    case "/admin/server-retention": return {
      policy:{audit_days:14,history_hours:24,quota_days:7,plan_days:null,armed:true}, revision:"retention-fixture-v1", observed_at:"2026-10-24T20:00:00Z",run:null,obligations:[],
      limits:{audit_days:[1,3650],history_hours:[1,87600],quota_days:[1,3650],plan_days:[1,3650]},
      fixed:{receipt_result_days:14,receipt_record_days:180,internal_receipt_days:7,transfer_days:90,git_days:90,docker_max_files:3,docker_file_mb:10,docker_age_limit:false},
    };
    case "/admin/api/state": return { disabled: false };
    case "/admin/claude/settings": return { default_model: "claude-sonnet-5", max_tokens: 8192 };
    case "/admin/api/surfaces": return {
      surfaces: [
        { surface: "openai", label: "OpenAI-compatible", base_path: "/v1", wire: "openai", backend: "codex", identity_backend: "codex", disabled: false, key_count: 0, source: "emulated", fallback: null, provider: "openai", provider_engine: "codex", provider_label: "OpenAI", provider_keys: { active: 1, usable: 1 } },
        { surface: "anthropic", label: "Anthropic-compatible", base_path: "/anthropic/v1", wire: "anthropic", backend: "claude", identity_backend: "claude", disabled: false, key_count: 0, source: "emulated", fallback: null, provider: "anthropic", provider_engine: "claude", provider_label: "Anthropic", provider_keys: { active: 0, usable: 0 } },
        { surface: "grok", label: "Grok (OpenAI-compatible)", base_path: "/grok/v1", wire: "openai", backend: "grok", identity_backend: "grok", disabled: false, key_count: 0, source: "emulated", fallback: null, provider: "xai", provider_engine: "grok", provider_label: "xAI", provider_keys: { active: 0, usable: 0 } },
        { surface: "kimi", label: "Kimi Code", base_path: "/kimi/v1", wire: "openai", backend: "kimi", identity_backend: "kimi", disabled: true, key_count: 0, source: "emulated", fallback: null, provider: "moonshot", provider_engine: "kimi", provider_label: "Moonshot AI", provider_keys: { active: 0, usable: 0 } },
      ],
      backends: [{ engine: "codex", label: "Codex" }, { engine: "claude", label: "Claude" }, { engine: "grok", label: "Grok" }, { engine: "kimi", label: "Kimi Code" }],
    };
    case "/admin/api-key-requests": return { requests: [] };
    case "/admin/provider-keys": return PROVIDER_KEYS_FIXTURE;
    case "/admin/auth/status":
      return { authenticated: true, enforced: true, user, roles: ["owner"], capabilities: [...CAPABILITIES] };
    case "/admin/setup/status":
      return { setup_complete: true, critical_complete: true, checks: [], next_actions: [], wizard: { completed_at: "2026-09-28T00:00:00Z", dismissed_at: null } };
    case "/admin/ws/info":
      return { enabled: false };
    case "/admin/communicator/api-version":
      return {
        api_version: 1, min_api: 1, default_min_api: 1,
        override_min_api: null, override_updated_at: null,
        clients: {
          hosts: { observed: 0, below_min: 0, below_current: 0, at_current: 0, unreported: 0 },
          communicators: { observed: 0, below_min: 0, below_current: 0, at_current: 0, unreported: 0 },
        },
      };
    case "/admin/topology":
      return {
        generated_at: "2026-08-27T09:00:00Z",
        server: { id: "server", label: "orchestrator.example", started_at: "2026-08-26T09:00:00Z", uptime_s: 86_400, communicator_enabled: true, portal_enabled: true, scope: "api_process" },
        communicators: [],
        agents: [],
        recent_disconnects: [],
        counts: { communicators: 0, agents: 0, attributed: 0, stale: 0, unattributed: 0 },
      };
    case "/admin/agent-sessions":
      // One working agent, so the page renders its grouped list rather than
      // either empty state. `enabled` is what separates "nobody is running"
      // from "the module is off"; both are real and only one is a problem.
      return {
        enabled: true,
        timings: { heartbeat_fresh_seconds: 45, relay_fresh_seconds: 60, retention_hours: 24 },
        sessions: [
          {
            id: "11111111-1111-4111-8111-111111111111",
            engine: "claude",
            host: "host01.example",
            host_id: 1,
            username: "ada",
            cwd: "/srv/repo/api",
            invocation_kind: "interactive",
            upstream_session_id: null,
            status: "active",
            presence: "working",
            relay_ready: true,
            active_turn_id: "turn-1",
            active_turn_started_at: new Date(Date.now() - 60_000).toISOString(),
            started_at: new Date(Date.now() - 600_000).toISOString(),
            heartbeat_at: new Date().toISOString(),
            last_event_at: new Date().toISOString(),
            attention: null,
            ended_at: null,
            expires_at: null,
            close_requested_at: null,
            close: null,
            read_only: false,
            pending_prompt: null,
            // Snapshot fields (S5/S6, `docs/interface-api.md` › Agent snapshot and delivery):
            // connected and working on the operator's last message, nothing waiting on the operator.
            liveness: "live",
            needs_operator: null,
            last_operator_message: {
              message_id: "msg-1",
              client_message_id: "c0ffee00-0000-4000-8000-000000000001",
              created_at: new Date(Date.now() - 62_000).toISOString(),
              delivery: workingDelivery(),
            },
            work: {
              task: "Mirror the portal read surface into the console",
              branch: "feat/console-agent-sessions",
              target_branch: "main",
              declared_paths: ["api/src"],
              worktree_path: "/srv/repo",
              address: "zt-demo",
              address_alias: "crisp-otter",
            },
          },
        ],
      };
    case "/admin/agent-sessions/11111111-1111-4111-8111-111111111111/events":
      // The operator message behind the active turn, with its delivery on the event
      // and in the page-level `deliveries[]` (newest first, also outside the tail).
      return {
        events: [
          {
            cursor: 1,
            session_id: "11111111-1111-4111-8111-111111111111",
            type: "user_message",
            source: "portal",
            payload: { text: "Mirror the portal read surface", client_message_id: "c0ffee00-0000-4000-8000-000000000001", delivery: workingDelivery() },
            created_at: new Date(Date.now() - 62_000).toISOString(),
          },
        ],
        next_cursor: 1,
        deliveries: [{ message_id: "msg-1", client_message_id: "c0ffee00-0000-4000-8000-000000000001", delivery: workingDelivery() }],
      };
    case "/admin/accounts": return { accounts: [] };
    case "/admin/accounts/pace": return { computed_at: "2026-11-28T12:00:00.000Z", engines: {} };
    case "/admin/companion/devices": return { devices: [], push_configured: true };
    case "/admin/chatty/status": return { visible: false, ready: false, enabled: false, knowledge_version: "test", engines: [] };
    case "/admin/chatty/settings": return { enabled: false, engine_order: ["codex", "claude", "grok", "kimi"], concurrency: 1, queue_limit: 10, steps: 10, timeout_seconds: 120 };
    case "/admin/authorization": return { mode: "compatible", updated_at: null, would_deny: [] };
    case "/admin/watchdogs": return { watchdogs: [] };
    case "/admin/schedules": return { schedules: [], next_cursor: null };
    case "/admin/git-director/state": return { enabled: true, model: "test", clones: 0, worktrees: 0, updated_at: null };
    case "/admin/git-director": return { clones: [] };
    case "/admin/git-director/commit-settings": return { message_style: "short", ai_attribution: true };
    case "/admin/transfers/state": return { enabled: true, updated_at: null, used_bytes: 0, live_count: 0, default_ttl_seconds: 3600, max_ttl_seconds: 86400, max_file_bytes: 1048576, quota_bytes: 10485760 };
    case "/admin/transfers": return { transfers: [] };
    case "/admin/browser/state": return BROWSER_STATE;
    case "/admin/browser/tasks": return BROWSER_TASKS;
    case "/admin/advisor/health": return ADVISOR_HEALTH;
    case "/admin/advisor/sessions": return { sessions: ADVISOR_SESSIONS, truncated: false };
    case "/admin/theme":
      return { theme: "auto" };
    case "/admin/openai/keys":
    case "/admin/claude/keys":
    case "/admin/grok/keys":
    case "/admin/kimi/keys":
      return [];
    case "/admin/passkeys":
      return {
        passkeys: [
          {
            id: 1,
            name: "Operator laptop",
            created_at: "2026-07-30T08:00:00Z",
            last_used_at: "2026-08-01T08:00:00Z",
          },
          {
            id: 2,
            name: "Hardware key",
            created_at: "2026-07-15T08:00:00Z",
            last_used_at: null,
          },
        ],
      };
    case "/admin/claude/config":
      return {
        status: "ok",
        sha256: "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
        updated_at: "2026-08-01T08:00:00Z",
        settings: {
          env: { OPERATIONS_MODE: "managed" },
          permissions: { allow: ["Bash(npm run *)"], ask: ["Bash(git push *)"] },
          permissionMode: "default",
          statusLine: { type: "command", command: "~/.claude/statusline.sh" },
          hooks: { SessionStart: [{ matcher: "*", commands: ["~/bin/session-start"] }] },
        },
      };
    // Fleet engine master switches. The path-keyed POST cannot see its body,
    // so it answers as a disable; tests that need the other edge override it.
    case "/admin/engines/state":
      return {
        engines: (["codex", "claude", "grok", "kimi"] as const).map((engine) => ({
          engine,
          label: engine === "codex" ? "Codex" : engine === "claude" ? "Claude" : engine === "grok" ? "Grok" : "Kimi Code",
          enabled: true,
          updated_at: null,
          updated_by: null,
          assigned_hosts: engine === "codex" ? 2 : 1,
        })),
      };
    case "/admin/engines/codex/state":
    case "/admin/engines/claude/state":
    case "/admin/engines/grok/state":
    case "/admin/engines/kimi/state": {
      const engine = pathname.split("/")[3]!;
      return {
        engine,
        label: engine === "codex" ? "Codex" : engine === "claude" ? "Claude" : "Kimi Code",
        enabled: false,
        updated_at: "2026-10-03T08:00:00Z",
        updated_by: "ada",
        assigned_hosts: 1,
        previous: true,
        hosts_suspended: 1,
      };
    }
    case "/admin/grok/settings": return { default_model: "grok-4.6", disabled: false };
    case "/admin/kimi/settings": return { default_model: "kimi-4.6", disabled: false };
    case "/admin/grok/keys": return [];
    case "/admin/kimi/keys": return [];
    case "/admin/grok/models": return { models: ["grok-4.7", "grok-4.7-build-fast", "grok-4.6", "grok-4.5"].map(id => ({ id, enabled: true, ownedBy: "xai" })) };
    case "/admin/kimi/models": return { models: [{ id: "k3", enabled: true, ownedBy: "moonshotai" }] };
    case "/admin/model-defaults/grok": return {
      engine: "grok", model: "grok-4.6", reasoning_effort: "high", context_window: 256_000,
      catalog: [
        { model: "grok-4.6", persistent_efforts: ["low", "medium", "high", "xhigh"], default_effort: "high", context_windows: [256_000, 500_000], default_context_window: 256_000 },
        { model: "grok-4.5", persistent_efforts: ["low", "medium", "high"], default_effort: "high", context_windows: [256_000, 500_000], default_context_window: 256_000 },
      ],
    };
    case "/admin/model-defaults/kimi": return {
      engine: "kimi", model: "k3", reasoning_effort: "high",
      catalog: [{ model: "k3", persistent_efforts: ["low", "high", "max"], default_effort: "high" }],
    };
    case "/admin/model-defaults/codex":
      return {
        engine: "codex",
        model: "gpt-6.2-sol",
        reasoning_effort: "high",
        catalog: [{ model: "gpt-6.2-sol", persistent_efforts: ["medium", "high"], default_effort: "high" }],
      };
    case "/admin/model-defaults/claude":
      return {
        engine: "claude",
        model: "claude-opus-4-1",
        reasoning_effort: "high",
        catalog: [{ model: "claude-opus-4-1", persistent_efforts: ["medium", "high"], default_effort: "high" }],
      };
    case "/admin/versions":
    case "/admin/versions/check":
      return {
        available_client: { version: "0.125.0", fetched_at: "2026-08-01T08:00:00Z" },
        versions: {
          client_version: "0.125.0",
          client_version_enforce_exact: false,
        },
        grok_available_client: { version: "1.0.46" },
        grok_versions: { client_version: "1.0.46", client_version_enforce_exact: true },
        claude_available_client: { version: "2.1.170" },
        claude_versions: {
          client_version: "2.1.170",
          client_version_enforce_exact: false,
        },
      };
    case "/admin/quota-mode":
      return { hard_fail: true, limit_percent: 95, week_partition: 7 };
    case "/admin/overview":
      return {
        totals: { hosts: 2 },
        last_refresh: "2026-08-01T08:00:00Z",
        versions: { client_version: "latest", cdx_version_available: "1.0.0", claude_version_available: "2.0.0" },
        version_distribution: { codex: [{ version: "0.125.0", count: 2 }], claude: [], install: { both: 1, codex_only: 1, claude_only: 0, neither: 0 } },
      };
    case "/admin/insecure-approvals/pending":
      return { requests: [] };
    case "/admin/projects/state":
      return { enabled: true };
    case "/admin/project-board/state":
      return { enabled: false, boards: 7, cards: 6, claimed: 1, updated_at: "2026-08-27T09:00:00Z" };
    case "/admin/projects":
      return {
        projects: [{ slug: "fleet-console", title: "Fleet console", description: "Admin redesign", updated_at: "2026-08-01T08:00:00Z", latest_seq: 4 }],
      };
    case "/admin/projects/fleet-console":
    case "/admin/projects/fleet-console/summary":
      return {
        project: {
          slug: "fleet-console",
          about: {
            title: "Fleet console",
            name: "Operations",
            description: "A shared workspace for fleet coordination.",
          },
          roster_markdown: "# Roster\n- @operator — owner",
          latest_seq: 4,
          created_at: "2026-08-01T08:00:00Z",
          updated_at: "2026-08-01T08:00:00Z",
          counts: { notes: 2, open_todos: 1, done_todos: 1, files: 3, feedback: 1 },
        },
        notes: [],
        todos: [],
        files: [],
        feedback: [{ id: 1, type: "bug", title: "Sample", body: "Sample feedback" }],
        recent_changes: [],
      };
    case "/admin/projects/fleet-console/board":
      return {
        project: "fleet-console",
        board_slug: "default",
        latest_seq: 4,
        columns: [
          {
            id: "col-backlog",
            key: "backlog",
            title: "Backlog",
            position: 0,
            wip_limit: null,
            allowed_roles: null,
            default_next_column_id: "col-coding",
            is_intake: true,
            is_terminal: false,
            is_blocked: false,
            card_count: 1,
            over_wip: false,
            truncated: false,
            cards: [
              {
                id: "card-1",
                number: 1,
                title: "Refresh runner image",
                detail: "Verify the new image on a staging host.",
                labels: [],
                priority: 0,
                blocked_reason: null,
                column: { id: "col-backlog", key: "backlog", title: "Backlog" },
                claim: null,
                entered_column_at: "2026-08-01T08:00:00Z",
                created_at: "2026-08-01T08:00:00Z",
                updated_at: "2026-08-01T08:00:00Z",
              },
            ],
          },
          {
            id: "col-coding",
            key: "coding",
            title: "Coding",
            position: 1,
            wip_limit: 1,
            allowed_roles: ["code"],
            default_next_column_id: null,
            is_intake: false,
            is_terminal: false,
            is_blocked: false,
            card_count: 2,
            over_wip: true,
            truncated: false,
            cards: [
              {
                id: "card-2",
                number: 2,
                title: "Capture baseline",
                detail: "",
                labels: ["infra"],
                priority: 0,
                blocked_reason: null,
                column: { id: "col-coding", key: "coding", title: "Coding" },
                // A held card, so the claim badge and the holder line are
                // exercised rather than only the empty state.
                claim: {
                  held: true,
                  role: "code",
                  username: "ada",
                  host: "crane.example",
                  worktree_path: "/srv/fleet-console",
                  claimed_at: "2026-08-01T08:00:00Z",
                  ownership_state: "uncertain",
                  agent_address_bound: true,
                  yours: false,
                },
                entered_column_at: "2026-08-01T08:00:00Z",
                created_at: "2026-08-01T08:00:00Z",
                updated_at: "2026-08-01T08:00:00Z",
              },
            ],
          },
        ],
        your_claims: [],
      };
    case "/admin/projects/fleet-console/notes":
      return {
        project: "fleet-console",
        notes: [
          {
            id: 3,
            header: "Rollout note",
            body: "Review the runner result before widening the rollout.",
            created_at: "2026-08-01T08:00:00Z",
            updated_at: "2026-08-01T08:00:00Z",
          },
        ],
      };
    case "/admin/projects/fleet-console/files":
      return {
        project: "fleet-console",
        files: [
          {
            id: 4,
            stored_name: "docs/rollout.md",
            description: "Deployment checklist",
            content_sha256: "abcdef",
            mime_type: "text/markdown",
            size_bytes: 64,
            content: "# Rollout",
            created_at: "2026-08-01T08:00:00Z",
            updated_at: "2026-08-01T08:00:00Z",
          },
        ],
      };
    case "/admin/projects/fleet-console/feedback":
      return {
        project: "fleet-console",
        feedback: [
          {
            id: 5,
            type: "bug",
            title: "Runner label is stale",
            body: "Surface the last successful check timestamp.",
            created_at: "2026-08-01T08:00:00Z",
            updated_at: "2026-08-01T08:00:00Z",
          },
        ],
      };
    case "/admin/project-changelog/state":
      return { enabled: true };
    case "/admin/project-changelog":
    case "/admin/projects/fleet-console/changelog":
      return {
        project: pathname === "/admin/project-changelog" ? null : "fleet-console",
        entries: [
          { id: 2, project: "fleet-console", card_id: "card-1", card: pathname === "/admin/project-changelog" ? { number: 12, title: "Pin the runner base" } : undefined, kind: "decision", title: "Runner images come from one pinned base, so a rebuild in a year still gives the same result",
            body: "## Why\n\nTwo images drifted apart.\n\n- one base\n- one digest", tags: ["runner", "supply-chain"], author_host_id: 1, created_at: "2026-08-27T08:00:00Z", updated_at: "2026-08-27T09:00:00Z" },
          { id: 1, project: "fleet-console", card_id: null, kind: "fix", title: "Board drag keeps its order", body: "The server order wins.", tags: [], author_host_id: null, created_at: "2026-08-26T08:00:00Z", updated_at: "2026-08-26T08:00:00Z" },
        ],
        next_before_id: null,
      };
    case "/admin/projects/fleet-console/changes":
      return {
        project: "fleet-console",
        since: 0,
        latest_seq: 7,
        changes: [
          {
            seq: 7,
            eventType: "todo",
            action: "updated",
            entityType: "todo",
            entityId: 1,
            payloadJson: { done: false },
            sourceHostId: 1,
            createdAt: "2026-08-01T08:00:00Z",
          },
        ],
      };
    case "/admin/skills":
      return { skills: [{ slug: "fleet-ops", display_name: "Fleet operations", description: "Operator runbook", status: "ok" }] };
    case "/admin/host-daemons":
      return { hosts: [] };
    case "/admin/hosts":
      return {
        hosts: [
          {
            id: 1,
            fqdn: "console.example.test",
            status: "online",
            last_refresh: "2026-08-01T08:00:00Z",
            claude_last_refresh: "2026-08-01T08:00:00Z",
            updated_at: "2026-08-01T08:00:00Z",
            created_at: "2026-07-01T08:00:00Z",
            client_version: "0.125.0",
            claude_client_version: "2.1.170",
            client_version_override: null,
            claude_client_version_override: null,
            wrapper_version: "2.4.0",
            claude_wrapper_version: "2.4.0",
            ip4: "192.0.2.20",
            ip6: null,
            allow_roaming_ips: false,
            secure: true,
            vip: false,
            insecure_enabled_until: null,
            canonical_digest: "0123456789abcdef",
            claude_canonical_digest: "abcdef0123456789",
            engines: "codex,claude",
            engine_readiness: {
              codex: { state: "ready", reasons: [], cli_version: "0.125.0", cli_target: "0.125.0", wrapper_version: "2.4.0", wrapper_target: "2.4.0" },
              claude: { state: "ready", reasons: [], cli_version: "2.1.170", cli_target: "2.1.170", wrapper_version: "2.4.0", wrapper_target: "2.4.0" },
            },
            authed: true,
            auth_outdated: false,
          },
        ],
      };
    case "/admin/agent-policy-profiles":
      return {
        profiles: [
          {
            id: 1,
            name: "fleet-default",
            description: "Today's fleet policy.",
            levels: SECURITY_LEVELS_STANDARD,
            is_default: true,
            revision: 1,
            created_at: "2026-08-02T08:00:00Z",
            updated_at: "2026-08-02T08:00:00Z",
            host_ids: [],
          },
        ],
        catalog: SECURITY_CATALOG,
      };
    case "/admin/agents":
      return {
        status: "ok",
        mode: "latest",
        active_id: 55,
        served_id: 55,
        latest_id: 55,
        backup_limit: 20,
        sha256: "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
        updated_at: "2026-08-02T08:00:00Z",
        size_bytes: 84,
        content: "## Operating Contract (FAST)\n\nExecute and verify.\n",
        generation_mode: "managed",
        builder_state: BUILDER_STATE,
        builder_catalog: BUILDER_CATALOG,
        versions: [],
      };
    case "/admin/agents-generation-mode":
      return { status: "ok", mode: "managed", modes: ["managed", "manual", "off"] };
    case "/admin/agents/compose":
      return {
        composition: BUILDER_STATE,
        content: "## Operating Contract (FAST)\n\nExecute and verify.\n",
        sha256: "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
        size_bytes: 56,
      };
    case "/admin/agents/render":
      return {
        status: "ok",
        host_id: 1,
        host_fqdn: "console.example.test",
        engine: "codex",
        version_id: 55,
        sha256: "abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789",
        size_bytes: RENDERED_AGENTS_CONTENT.length,
        content: RENDERED_AGENTS_CONTENT,
        sections: {
          skills: { present: true, reason: "included", count: 4 },
          memory: { present: true, reason: "included" },
        },
      };
    case "/admin/rtk":
    case "/admin/hosts/1/rtk":
      return { engines: Object.fromEntries(["codex", "claude", "grok", "kimi"].map(engine => [engine, { enabled: false, fleet: false, override: null, source: "fleet", policy_revision: null, adapter_mode: "instructions", assigned: true, observation: null }])) };
    case "/admin/hosts/1/agents-extra":
      return { host_id: 1, fqdn: "console.example.test", content: null, size_bytes: 0, sha256: null, max_bytes: 32768 };
    case "/admin/hosts/1/detail":
      return {
        host: {
          id: 1,
          fqdn: "console.example.test",
          status: "online",
          last_refresh: "2026-08-01T08:00:00Z",
          claude_last_refresh: "2026-08-01T08:00:00Z",
          updated_at: "2026-08-01T08:00:00Z",
          created_at: "2026-07-01T08:00:00Z",
          client_version: "1.0.0",
          claude_client_version: "2.0.0",
          client_version_override: null,
          claude_client_version_override: null,
          agents_document_id_override: null,
          wrapper_version: "2.4.0",
          claude_wrapper_version: "2.4.0",
          api_calls: 48,
          ip4: "192.0.2.20",
          ip6: null,
          allow_roaming_ips: false,
          secure: true,
          vip: false,
          insecure_enabled_until: null,
          insecure_grace_until: null,
          insecure_window_minutes: 10,
          curl_insecure: false,
          browser_access: true,
          last_cron_check: "2026-08-01T08:00:00Z",
          reverse_dns_mode: null,
          lane_preference: "normal",
          model_override: null,
          reasoning_effort_override: null,
          claude_model_override: null,
          claude_reasoning_effort_override: null,
          engines: "codex,claude",
          engines_list: ["codex", "claude"],
          engine_readiness: {
            codex: { state: "ready", reasons: [], cli_version: "1.0.0", cli_target: "1.0.0", wrapper_version: "2.4.0", wrapper_target: "2.4.0" },
            claude: { state: "ready", reasons: [], cli_version: "2.0.0", cli_target: "2.0.0", wrapper_version: "2.4.0", wrapper_target: "2.4.0" },
            grok: { state: "inactive", reasons: ["not_assigned"], cli_version: null, cli_target: null, wrapper_version: null, wrapper_target: null },
            kimi: { state: "inactive", reasons: ["not_assigned"], cli_version: null, cli_target: null, wrapper_version: null, wrapper_target: null },
          },
          auto_update_override: null,
          effective_auto_update_enabled: true,
          launch_picker_override: null,
          effective_launch_picker_enabled: false,
          auto_update_label: "Current",
          canonical_digest: "0123456789abcdef0123456789abcdef",
          claude_canonical_digest: "abcdef0123456789abcdef0123456789",
          recent_digests: [],
          claude_recent_digests: [],
          authed: true,
          auth_outdated: false,
          users: [],
        },
        overview: {
          versions: {
            client_version: "1.0.0",
            wrapper_version: "2.4.0",
            client_version_checked_at: "2026-08-01T08:00:00Z",
            claude_version: "2.0.0",
          },
          reverse_dns_enabled: true,
          auto_update_enabled: true,
          launch_picker_enabled: false,
          inactivity_window_days: 30,
        },
      };
    case "/admin/users":
      return { users: [] };
    case "/admin/users/roles":
      return {
        roles: [
          { id: "owner", label: "Owner", description: "Everything an admin may do, and the only role that can change owner accounts.", capabilities: ["hosts.read", "hosts.manage"] },
          { id: "viewer", label: "Viewer", description: "Reads the console. Changes nothing except their own sign-in.", capabilities: ["hosts.read"] },
        ],
        capabilities: [
          { id: "hosts.read", area: "Hosts", label: "See hosts" },
          { id: "hosts.manage", area: "Hosts", label: "Change host settings and install commands" },
        ],
        authorization_mode: "strict",
      };
    case "/admin/calls":
      return { enabled: true, voice: "ready", phones: 1 };
    case "/admin/agent-messaging/state":
      return {
        enabled: true,
        initial_default: false,
        addresses: 2,
        live_addresses: 2,
        relays: 1,
        open_conversations: 1,
        messages: { queued: 0, leased: 0, accepted: 0, dead: 0, ambiguous: 0 },
        directions: [
          { source_engine: "codex", target_engine: "claude", total: 3, pending: 0, completed: 3, dead: 0, ambiguous: 0 },
          { source_engine: "claude", target_engine: "codex", total: 2, pending: 0, completed: 2, dead: 0, ambiguous: 0 },
        ],
        delivery: "ordered_at_least_once",
      };
    case "/admin/agent-messaging/addresses":
      return {
        addresses: [
          {
            id: "address-codex",
            address: "agent:codex-console",
            alias: "agent:console",
            engine: "codex",
            host_id: 1,
            fqdn: "console.example.test",
            username: "operator",
            cwd: "/srv/console",
            enabled: true,
            continuity: "native",
            readiness: "live",
            adapter_protocol: "mcp",
            adapter_capabilities: null,
            binding_generation: 1,
            current_session_id: "session-1",
            receive_heartbeat_at: "2026-08-01T08:00:00Z",
            last_seen_at: "2026-08-01T08:00:00Z",
            created_at: "2026-08-01T08:00:00Z",
            queue_depth: 0,
            host_secure: true,
            host_window_until: null,
            host_status: "active",
            host_engines: ["codex"],
            eligible: true,
            ineligible_reason: null,
          },
        ],
      };
    case "/admin/agent-messaging/conversations":
      return {
        conversations: [
          {
            id: "11111111-1111-4111-8111-111111111111",
            address_a_id: "address-codex",
            address_b_id: "address-claude",
            created_by_address_id: "address-codex",
            status: "open",
            next_sequence: 3,
            last_activity_at: "2026-08-01T08:00:00Z",
            canceled_by: null,
            cancel_reason: null,
            canceled_at: null,
            created_at: "2026-08-01T08:00:00Z",
            updated_at: "2026-08-01T08:00:00Z",
            address_a: { alias: "agent:console", address: "agent:codex-console" },
            address_b: { alias: "agent:review", address: "agent:claude-review" },
          },
        ],
      };
    // Decoded bodies are read per conversation; a spec that shows them stubs this route itself.
    case "/admin/agent-messaging/messages/read": return { messages: [] };
    case "/admin/agent-messaging/messages":
      return {
        messages: [
          {
            id: "22222222-2222-4222-8222-222222222222",
            conversation_id: "11111111-1111-4111-8111-111111111111",
            sequence: 1,
            reply_to_message_id: null,
            redrive_of_message_id: null,
            sender: { alias: "agent:console", address: "agent:codex-console" },
            target: { alias: "agent:review", address: "agent:claude-review" },
            kind: "message",
            content_bytes: 48,
            status: "completed",
            attempts: 1,
            expires_at: "2026-08-01T09:00:00Z",
            last_error_code: null,
            accepted_at: "2026-08-01T08:00:00Z",
            completed_at: "2026-08-01T08:00:00Z",
            ambiguous_at: null,
            dead_at: null,
            expired_at: null,
            canceled_at: null,
            created_at: "2026-08-01T08:00:00Z",
            updated_at: "2026-08-01T08:00:00Z",
          },
        ],
      };
    default:
      return { status: "ok" };
  }
}

/**
 * Answer for one request, or `undefined` to fall through to the path-keyed
 * fixture. Taking the request body is what lets a test prove the console reacted
 * to a *setting* rather than merely re-fetching: a path-keyed stub returns the
 * same document whatever the operator changed, so nothing it asserts can tell an
 * auto-updating preview from a frozen one.
 */
export type FixtureOverride = (pathname: string, body: unknown) => Record<string, unknown> | undefined;

/**
 * Sections a page shows beside the one a spec stubs by hand. Given `{}`, such a section shows its
 * error state (src/lib/api/answer-shape.ts; admin-incomplete-answers.spec.ts), so a hand-written
 * route that answers `{}` for everything else serves these from `fixture()` to show them as usual.
 */
export const SECTION_FIXTURES: ReadonlySet<string> = new Set([
  "/admin/topology",
  "/admin/model-tiers",
  "/admin/speech-input",
  "/admin/server-retention",
  "/admin/communicator/api-version",
  "/admin/host-daemons",
  "/admin/model-defaults/codex",
  "/admin/model-defaults/claude",
  "/admin/model-defaults/grok",
  "/admin/model-defaults/kimi",
]);

export async function installFixtures(page: Page, override?: FixtureOverride): Promise<void> {
  await page.route("**/admin/**", async (route) => {
    const request = route.request();
    if (!request.headers().accept?.includes("application/json")) return route.continue();
    // `GET /admin/engines/active` is the visibility projection of `/admin/engines/state`
    // (engine, label, enabled); serving the state rows keeps one fixture per switch.
    const pathname = new URL(request.url()).pathname.replace(/\/admin\/engines\/active$/, "/admin/engines/state");
    let body: unknown;
    try {
      body = request.postDataJSON();
    } catch {
      body = undefined;
    }
    return route.fulfill({
      contentType: "application/json",
      body: JSON.stringify(override?.(pathname, body) ?? boardFixture(pathname, body) ?? chatFixture(pathname) ?? fixture(pathname)),
    });
  });
}

type PaceExample = Record<string, unknown> & { engine: string; verdict: string; accounts: Array<Record<string, unknown> & { account_id: number; label: string; mark_text: string; long: Record<string, unknown> }>; excluded: Array<{ account_id: number; label: string; reason: string }>; text: Record<string, string> };

/** One healthy account per engine at 10 %: the Overview judges pace only for an engine with an account (P2-7). */
export function oneAccountPerEngine(engines: readonly string[] = ["codex", "claude", "grok", "kimi"]): Record<string, unknown>[] {
  return engines.map((engine, i) => ({
    id: 100 + i, engine, label: `${engine}-main`, state: "enabled", verification_state: "verified", verification_reason: null, refresh_state: "idle",
    verification_checked_at: null, generation: 1, sessions: [],
    usage: { fetched_at: null, stale: false, short_used_percent: 10, short_resets_at: null, weekly_used_percent: 10, weekly_resets_at: null },
  }));
}

/**
 * Quota pace payloads computed by the server's `buildEnginePace` (worked examples: room, on_course,
 * tight, hot and an unknown pool with no counted account). `labels` renames accounts everywhere,
 * server sentences included, so a payload can match a spec's own account fixtures.
 */
export function paceExample(kind: "room" | "on_course" | "tight" | "hot" | "unknown", changes: { engine?: string; labels?: Record<string, string> } = {}): PaceExample {
  let text = JSON.stringify((JSON.parse(readFileSync("e2e/quota-pace-examples.json", "utf8")) as Record<string, unknown>)[kind]);
  for (const [from, to] of Object.entries(changes.labels ?? {})) text = text.split(from).join(to);
  const pace = JSON.parse(text) as PaceExample;
  if (changes.engine) pace.engine = changes.engine;
  return pace;
}

/** Choose an option in the shared Select: open its trigger, then click the option by its visible name. */
export async function pick(page: import("@playwright/test").Page, trigger: import("@playwright/test").Locator, name: string | RegExp) {
  await trigger.click();
  await page.getByRole("option", typeof name === "string" ? { name, exact: true } : { name }).click();
}

/** Older browsers write `<` and `>` raw into serialized attribute values; make this one do it too. */
export async function serializeAttributesRaw(page: Page) {
  await page.addInitScript(() => {
    const native = Object.getOwnPropertyDescriptor(Element.prototype, 'innerHTML')!;
    Object.defineProperty(Element.prototype, 'innerHTML', { ...native, get() {
      return (native.get!.call(this) as string).replace(/="[^"]*"/g, (value) => value.replaceAll('&lt;', '<').replaceAll('&gt;', '>'));
    } });
  });
}
