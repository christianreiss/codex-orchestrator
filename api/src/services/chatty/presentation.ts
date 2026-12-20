/**
 * Human presentation of Chatty steps and changes (Chatty overhaul phase A).
 *
 * Everything an operator reads about a run is built here from the tool
 * registry, the parsed arguments, the target snapshot and the tool result —
 * never from model prose and never as a raw tool name or JSON dump. The wire
 * types mirror `frontend/src/lib/api/chatty.ts`; change both together.
 *
 * Every function in this file is pure, so the table-driven unit test can run
 * every write tool without a database.
 */
import { ENGINE_LABELS, type Engine } from '../../util/engine.js';
import { modelSafe } from './contracts.js';

export type ChattyActivityKind = 'discover' | 'docs' | 'read' | 'check' | 'error';
export interface ChattyTarget {
  kind: string;
  id: string | number;
  name: string;
}
/** One step of a run, templated per tool from its human title and the resolved entity. */
export interface ChattyActivity {
  kind: ChattyActivityKind;
  label: string;
  target?: ChattyTarget;
}
export type ChattyRisk = 'confirm' | 'danger';
export interface ChattyChange {
  field: string;
  label: string;
  before: string;
  after: string;
}
/** Human preview of one mutation, built from the tool's arguments and the target snapshot. */
export interface ChattyPreview {
  title: string;
  target: (ChattyTarget & { label: string; href?: string }) | null;
  changes: ChattyChange[];
  consequences: string[];
  risk: ChattyRisk;
  confirm_label: string;
  /** Exact text the operator types for a danger change (server-enforced), otherwise null. */
  confirm_text: string | null;
}
export type ChattyPhase = 'queued' | 'thinking' | 'tool' | 'waiting_input' | 'waiting_confirmation';

/** The registry fields presentation needs; `ChattyTool` satisfies it. */
export interface PresentableTool {
  name: string;
  title?: string;
  description: string;
}

/** Everything `prepare` seals and emits for one mutation. */
export interface Presentation {
  preview: ChattyPreview;
  /** Changed fields of the target snapshot only, for the event (the full snapshot stays sealed). */
  before: Record<string, unknown>;
  /** Receipt lines once the change is applied. */
  done: string[];
}

const MAX_VALUE = 120;
const MAX_ROWS = 12;
const VERBS: Record<string, string> = {
  read: 'Read',
  list: 'List',
  search: 'Search',
  check: 'Check',
  set: 'Set',
  update: 'Update',
  store: 'Save',
  save: 'Save',
  delete: 'Delete',
  remove: 'Remove',
  create: 'Create',
  archive: 'Archive',
  restore: 'Restore',
  revert: 'Revert',
  revise: 'Revise',
  publish: 'Publish',
  withdraw: 'Withdraw',
  discard: 'Discard',
  decide: 'Decide',
  move: 'Move',
  pause: 'Pause',
  disable: 'Disable',
  run: 'Run',
  preview: 'Preview',
};
const PAST: Record<string, string> = {
  Read: 'Read',
  List: 'Listed',
  Search: 'Searched',
  Find: 'Found',
  Check: 'Checked',
  Open: 'Opened',
  Preview: 'Previewed',
  Look: 'Looked',
};
const WORDS: Record<string, string> = {
  ui: 'UI',
  mcp: 'MCP',
  vip: 'VIP',
  api: 'API',
  ip: 'IP',
  id: 'ID',
  browseros: 'BrowserOS',
  claude: 'Claude',
  codex: 'Codex',
  grok: 'Grok',
  kimi: 'Kimi Code',
};

/** Titles for tools whose name does not end in a verb. */
const TOOL_TITLES: Record<string, string> = {
  host_engines: 'Set host engines',
  host_vip: 'Set host VIP',
  host_roaming: 'Set host roaming',
  host_secure: 'Set secure host',
  host_curl_insecure: 'Set host TLS verification',
  host_browseros_mcp: 'Set host BrowserOS MCP',
  engines_read: 'Read engine switches',
  engine_set: 'Set an engine switch',
  models_read: 'Read models',
  config_read: 'Read engine configuration',
  config_store: 'Save engine configuration',
  agents_read: 'Read fleet instructions',
  agents_store: 'Save fleet instructions',
  project_about: 'Update project details',
  project_roster: 'Update project roster',
  project_notes: 'Read project notes',
  project_files: 'List project files',
  project_feedback: 'Read project feedback',
  project_note_store: 'Save project note',
  shared_memory_store: 'Save shared memory',
  workflow_state_read: 'Read workflow availability',
  workflow_state_set: 'Set workflow availability',
  workflow_versions: 'Read workflow versions',
  workflow_run_events: 'Read workflow run events',
  workflow_run_report: 'Read workflow run report',
  watchdogs_list: 'List watchdogs',
  supervisor_state_set: 'Set fleet supervision',
  supervisor_pause: 'Pause task supervision',
  supervisor_read: 'Read fleet supervision',
  server_retention_read: 'Read retention',
  server_retention_policy_set: 'Set retention policy',
  server_retention_preview: 'Preview retention',
  server_retention_run: 'Request a retention cleanup',
  server_retention_run_read: 'Read retention run',
  gateway_key_active: 'Set gateway key state',
  secrets_search: 'Search secret metadata',
  git_director_read: 'Read Git Director',
  interactive_handoff: 'Open the right page',
  ui_links_check: 'Check answer links',
  ui_actions_check: 'Check suggested actions',
  quota_mode_read: 'Read quota enforcement',
  quota_mode_update: 'Change quota enforcement',
  settings_read: 'Read fleet limits',
};

/**
 * "host_read" → "Read host", "hosts_search" → "Search hosts",
 * "workflow_run_events" → "Workflow run events". A trailing verb moves to the
 * front so a fallback title still reads as an action.
 */
export function humanizeToolName(name: string): string {
  if (TOOL_TITLES[name]) return TOOL_TITLES[name];
  const words = name.split('_').filter(Boolean);
  const last = words.at(-1);
  if (last && VERBS[last] && words.length > 1) {
    const rest = words.slice(0, -1).map((w) => WORDS[w] ?? w);
    return `${VERBS[last]} ${rest.join(' ')}`;
  }
  const out = words.map((w) => WORDS[w] ?? w).join(' ');
  return out.charAt(0).toUpperCase() + out.slice(1);
}

export function toolTitle(tool: PresentableTool): string {
  return tool.title ?? humanizeToolName(tool.name);
}

/** "Search hosts" → "Searched hosts"; titles not starting with a known verb stay unchanged. */
export function pastTense(title: string): string {
  const [first, ...rest] = title.split(' ');
  const past = first ? PAST[first] : undefined;
  return past ? [past, ...rest].join(' ') : title;
}

function lowerFirst(text: string) {
  return /^[A-Z][a-z]/.test(text) ? text.charAt(0).toLowerCase() + text.slice(1) : text;
}

const isRecord = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const camel = (key: string) => key.replace(/_([a-z])/g, (_, c: string) => c.toUpperCase());

export function engineName(engine: unknown): string {
  return typeof engine === 'string' && engine in ENGINE_LABELS ? ENGINE_LABELS[engine as Engine] : String(engine);
}
function engineList(value: unknown): string[] {
  const raw = Array.isArray(value) ? value : typeof value === 'string' ? value.split(',') : [];
  const set = raw.filter((v): v is string => typeof v === 'string' && v.trim() !== '').map((v) => v.trim());
  return (Object.keys(ENGINE_LABELS) as Engine[]).filter((e) => set.includes(e));
}
const joinEngines = (engines: string[]) => (engines.length ? engines.map(engineName).join(', ') : 'None');
function andList(items: string[]) {
  return items.length <= 1 ? (items[0] ?? '') : `${items.slice(0, -1).join(', ')} and ${items.at(-1)}`;
}

/** A bounded, credential-free display string. Never JSON for prose fields. */
export function display(value: unknown): string {
  const safe = modelSafe(value);
  if (safe === null || safe === undefined || safe === '') return 'None';
  if (typeof safe === 'boolean') return safe ? 'On' : 'Off';
  if (typeof safe === 'number') return String(safe);
  if (typeof safe === 'string') {
    const text = safe.replace(/\s+/g, ' ').trim();
    if (safe.length > MAX_VALUE || /\n/.test(safe)) return `Text, ${safe.length.toLocaleString('en-US')} characters`;
    return text;
  }
  if (Array.isArray(safe)) {
    if (!safe.length) return 'None';
    if (safe.every((v) => ['string', 'number'].includes(typeof v))) {
      const text = safe.join(', ');
      return text.length > MAX_VALUE ? `${safe.length} items` : text;
    }
    return `${safe.length} ${safe.length === 1 ? 'item' : 'items'}`;
  }
  if (isRecord(safe)) {
    const keys = Object.keys(safe);
    return keys.length ? `${keys.length} ${keys.length === 1 ? 'setting' : 'settings'}` : 'None';
  }
  return String(safe).slice(0, MAX_VALUE);
}

const flag = (value: unknown) => value === true || value === 1 || value === '1';

/** Common display name of an entity row or result. */
export function entityName(value: unknown): string | undefined {
  if (!isRecord(value)) return undefined;
  const nested = isRecord(value.schedule) ? value.schedule : isRecord(value.memory) ? value.memory : value;
  for (const key of ['fqdn', 'label', 'display_name', 'name', 'title', 'username', 'slug'])
    if (typeof nested[key] === 'string' && (nested[key] as string).trim())
      return (nested[key] as string).trim().slice(0, MAX_VALUE);
  return undefined;
}

const KIND_BY_PREFIX: Array<[RegExp, string, string]> = [
  [/^hosts?_/, 'host', 'Host'],
  [/^accounts?_|^account_quota/, 'account', 'Account'],
  [/^skills?_/, 'skill', 'Skill'],
  [/^projects?_/, 'project', 'Project'],
  [/^users?_/, 'user', 'User'],
  [/^schedules?_/, 'schedule', 'Schedule'],
  [/^workflows?_/, 'workflow', 'Workflow'],
  [/^shared_memory_/, 'memory', 'Memory'],
  [/^claude_artifacts?_/, 'artifact', 'Claude artifact'],
  [/^gateway_keys?_/, 'gateway_key', 'Gateway key'],
  [/^watchdogs?_/, 'watchdog', 'Watchdog'],
  [/^engines?_/, 'engine', 'Engine'],
  [/^agent_sessions?_/, 'agent_session', 'Agent session'],
];
function kindOf(name: string): { kind: string; label: string } | undefined {
  const match = KIND_BY_PREFIX.find(([pattern]) => pattern.test(name));
  return match ? { kind: match[1], label: match[2] } : undefined;
}

function targetOf(
  tool: PresentableTool,
  args: Record<string, unknown>,
  before: unknown,
  result?: unknown,
): ChattyPreview['target'] {
  const kind = kindOf(tool.name);
  const id =
    typeof args.id === 'number' || typeof args.id === 'string'
      ? args.id
      : typeof args.slug === 'string'
        ? args.slug
        : typeof args.workflow_id === 'string'
          ? args.workflow_id
          : typeof args.engine === 'string'
            ? args.engine
            : undefined;
  if (!kind || id === undefined) return null;
  const name =
    kind.kind === 'engine' ? engineName(args.engine) : (entityName(before) ?? entityName(result) ?? String(id));
  const href =
    kind.kind === 'host' && typeof args.id === 'number'
      ? `/hosts/${args.id}`
      : kind.kind === 'account'
        ? '/accounts'
        : kind.kind === 'project' && typeof args.slug === 'string'
          ? `/projects/${encodeURIComponent(args.slug)}`
          : kind.kind === 'skill' && typeof args.slug === 'string'
            ? `/library/skills/${encodeURIComponent(args.slug)}`
            : kind.kind === 'user'
              ? '/people'
              : kind.kind === 'schedule'
                ? '/schedules'
                : kind.kind === 'workflow'
                  ? '/workflows'
                  : kind.kind === 'engine'
                    ? '/engines'
                    : kind.kind === 'agent_session'
                      ? '/agents'
                      : undefined;
  return { kind: kind.kind, id, name, label: kind.label, ...(href ? { href } : {}) };
}

// ---------------------------------------------------------------- activity

const QUERY_KEYS = ['query', 'search'];
/** Label for a completed read/check tool. */
export function readActivity(
  tool: PresentableTool,
  args: Record<string, unknown>,
  result: unknown,
): ChattyActivity {
  if (tool.name === 'ui_links_check') return { kind: 'check', label: 'Checked the links for the answer' };
  if (tool.name === 'ui_actions_check') return { kind: 'check', label: 'Checked the suggested actions' };
  if (tool.name === 'interactive_handoff') return { kind: 'check', label: 'Prepared a link to the right page' };
  const title = toolTitle(tool);
  // hosts_search's engine argument is a filter, not the thing that was read.
  const target = tool.name === 'hosts_search' ? null : targetOf(tool, args, undefined, result);
  const query = QUERY_KEYS.map((k) => args[k]).find((v): v is string => typeof v === 'string' && v.trim() !== '');
  let label = pastTense(title);
  if (target && target.kind !== 'engine') label += ` ${target.name}`;
  else if (typeof args.engine === 'string' && !/engine/i.test(title)) label += ` for ${engineName(args.engine)}`;
  if (query) label += ` for “${query.slice(0, 60)}”`;
  return { kind: 'read', label, ...(target ? { target: { kind: target.kind, id: target.id, name: target.name } } : {}) };
}

/** Label for a discovery step (tool registry, docs, conversation history). */
export function discoveryActivity(
  name: string,
  args: Record<string, unknown>,
  context: { toolTitle?: string; sources?: Array<{ title: string; heading?: string }> } = {},
): ChattyActivity {
  const titles = [...new Set((context.sources ?? []).map((s) => s.title).filter(Boolean))].slice(0, 3);
  switch (name) {
    case 'tool_search':
      return { kind: 'discover', label: 'Worked out how to do it' };
    case 'tool_describe':
      // Phrased by subject, not as tool selection ("Checked how to set host engines").
      return { kind: 'discover', label: context.toolTitle ? `Checked how to ${context.toolTitle.charAt(0).toLowerCase()}${context.toolTitle.slice(1)}` : 'Worked out how to do it' };
    case 'knowledge_search':
      return { kind: 'docs', label: titles.length ? `Searched the docs: ${titles.join(' · ')}` : 'Searched the docs' };
    case 'knowledge_read':
      return { kind: 'docs', label: titles.length ? `Read the docs: ${titles[0]}` : 'Read the docs' };
    default:
      void args;
      return { kind: 'discover', label: 'Searched this conversation' };
  }
}

/** Mentions that could not be read (no read permission, or nothing by that name) are left out and said so. */
export function mentionActivity(read: number, dropped: number): ChattyActivity {
  const left = dropped === 1 ? '1 mention' : `${dropped} mentions`;
  const kept = read ? ` Read ${read === 1 ? 'the other one' : `the other ${read}`}.` : '';
  return { kind: 'check', label: `Left out ${left}: not found, or not readable with your permissions.${kept}` };
}

/** Label for a step that failed. `subject` is the tool when it resolved. */
export function errorActivity(subject: PresentableTool | undefined, args: Record<string, unknown>, message: string): ChattyActivity {
  const reason = message.replace(/\s+/g, ' ').trim().slice(0, 200) || 'it failed';
  if (!subject) return { kind: 'error', label: `Couldn't run that step: ${reason}` };
  const target = targetOf(subject, args, undefined);
  const title = toolTitle(subject);
  const phrase = target && target.kind !== 'engine' ? `${lowerFirst(title)} ${target.name}` : lowerFirst(title);
  return {
    kind: 'error',
    label: `Couldn't ${phrase}: ${reason}`,
    ...(target ? { target: { kind: target.kind, id: target.id, name: target.name } } : {}),
  };
}

/** A human error line; Zod's JSON message never reaches the conversation. */
export function humanError(error: unknown): string {
  if (error && typeof error === 'object' && (error as { name?: string }).name === 'ZodError') {
    const issue = (error as { issues?: Array<{ path?: unknown[]; message?: string }> }).issues?.[0];
    const path = issue?.path?.length ? `${issue.path.join('.')}: ` : '';
    return `The request had invalid arguments (${path}${issue?.message ?? 'invalid value'})`;
  }
  return error instanceof Error ? error.message : String(error);
}

// ---------------------------------------------------------------- previews

const SKIP_ARGS = new Set([
  'id',
  'slug',
  'expected_sha256',
  'expected_revision',
  'version',
  'client_request_id',
  'surface',
  'workflow_id',
  'kind',
  'card',
  'target',
]);
const LABELS: Record<string, string> = {
  access_level: 'Role',
  active: 'Active',
  enabled: 'Enabled',
  state: 'State',
  label: 'Name',
  name: 'Name',
  manifest: 'Content',
  body: 'Content',
  content: 'Content',
  settings: 'Settings',
  policy: 'Policy',
  about: 'About',
  roster_markdown: 'Roster',
  archived: 'Archived',
  hard_fail: 'Hard limit',
  limit_percent: 'Admission limit',
  week_partition: 'Weekly partition',
  advice: 'Advice',
};
export function fieldLabel(key: string): string {
  if (LABELS[key]) return LABELS[key];
  const text = key
    .replace(/([a-z])([A-Z])/g, '$1 $2')
    .split(/[_\s]+/)
    .filter(Boolean)
    .map((w) => WORDS[w.toLowerCase()] ?? w.toLowerCase())
    .join(' ');
  return text.charAt(0).toUpperCase() + text.slice(1);
}

function lookup(before: unknown, key: string): { found: boolean; value: unknown } {
  if (!isRecord(before)) return { found: false, value: undefined };
  for (const k of [key, camel(key)]) if (k in before) return { found: true, value: before[k] };
  return { found: false, value: undefined };
}

/** Rows for every changed argument that the snapshot can be compared with; objects flatten one level. */
function genericRows(args: Record<string, unknown>, before: unknown): { rows: ChattyChange[]; trimmed: Record<string, unknown> } {
  const rows: ChattyChange[] = [];
  const trimmed: Record<string, unknown> = {};
  for (const [key, after] of Object.entries(args)) {
    if (SKIP_ARGS.has(key) || key.startsWith('expected_') || after === undefined) continue;
    const prior = lookup(before, key);
    let previous = typeof after === 'boolean' ? normalize(prior.value) : prior.value;
    if (typeof previous === 'string' && isRecord(after) && /^[{[]/.test(previous.trim())) {
      try {
        previous = JSON.parse(previous);
      } catch {
        /* keep the raw string */
      }
    }
    if (isRecord(after) && isRecord(previous)) {
      for (const [sub, value] of Object.entries(after)) {
        if (display(previous[sub]) === display(value) && JSON.stringify(previous[sub]) === JSON.stringify(value)) continue;
        rows.push({ field: `${key}.${sub}`, label: `${fieldLabel(key)} › ${fieldLabel(sub)}`, before: display(previous[sub]), after: display(value) });
      }
      trimmed[key] = previous;
      continue;
    }
    const same = prior.found && JSON.stringify(modelSafe(normalize(previous))) === JSON.stringify(modelSafe(normalize(after)));
    if (same) continue;
    rows.push({ field: key, label: fieldLabel(key), before: prior.found || before === null ? display(previous) : 'Not shown', after: display(after) });
    if (prior.found) trimmed[key] = previous;
  }
  return { rows: rows.slice(0, MAX_ROWS), trimmed };
}
const normalize = (v: unknown) => (v === 1 ? true : v === 0 ? false : v);

function boundedBefore(value: Record<string, unknown>): Record<string, unknown> {
  const safe = modelSafe(value) as Record<string, unknown>;
  const text = JSON.stringify(safe);
  return text.length <= 4000 ? safe : { truncated: true, fields: Object.keys(safe) };
}

interface Draft {
  title: string;
  changes: ChattyChange[];
  consequences: string[];
  risk: ChattyRisk;
  confirm_label?: string;
  done: string[];
  before: Record<string, unknown>;
}
type Presenter = (args: Record<string, unknown>, before: unknown, target: NonNullable<ChattyPreview['target']> | null) => Draft;

const HOST_TOGGLES: Record<string, { column: string; label: string; on: string; off: string }> = {
  host_vip: { column: 'vip', label: 'VIP', on: 'quota limits only warn for this host, and while System Spawn is on its agents may register new hosts', off: 'ordinary quota enforcement applies again' },
  host_roaming: { column: 'allowRoamingIps', label: 'Roaming IPs', on: 'the host may authenticate from changing IP addresses', off: 'the host is bound to its registered IP address again' },
  host_secure: { column: 'secure', label: 'Secure host', on: 'the host may keep credentials on disk between runs', off: 'the host purges local credentials after each run' },
  host_curl_insecure: { column: 'curlInsecure', label: 'Skip TLS verification', on: 'the host stops verifying the server’s TLS certificate', off: 'the host verifies the server’s TLS certificate again' },
  host_browseros_mcp: { column: 'browserosMcpEnabled', label: 'BrowserOS MCP', on: 'agents on the host get the BrowserOS MCP server', off: 'agents on the host lose the BrowserOS MCP server' },
};

const SYNC = 'Hosts pick this up at their next synchronization; Chatty does not push it.';

const PRESENTERS: Record<string, Presenter> = {
  agent_session_stop(args, before, target) {
    const name = target?.name ?? `session ${String(args.id).slice(0, 8)}`;
    const host = isRecord(before) && typeof before.host === 'string' ? before.host : null;
    const where = host ? `${name} on ${host}` : name;
    return {
      title: `Stop agent session ${where}`,
      confirm_label: `Stop ${name}`,
      changes: [{ field: 'session', label: 'Session', before: 'Running', after: 'Stop requested' }],
      consequences: [
        `${where} is asked to stop; the session closes once it confirms.`,
        'Work in the current turn can be lost. Live watchdogs and the scheduled recovery of this run are cancelled.',
      ],
      risk: 'danger',
      done: [`Stop requested for ${where}; it closes once it confirms`],
      before: { session: name },
    };
  },
  host_engines(args, before, target) {
    const name = target?.name ?? `host ${String(args.id)}`;
    const prior = engineList(lookup(before, 'engines').value ?? 'codex');
    const next = engineList(args.engines);
    const removed = prior.filter((e) => !next.includes(e)).map(engineName);
    const added = next.filter((e) => !prior.includes(e)).map(engineName);
    const title = removed.length && !added.length
      ? `Remove ${andList(removed)} from ${name}`
      : added.length && !removed.length
        ? `Add ${andList(added)} to ${name}`
        : removed.length
          ? `Change engines on ${name}`
          : `Keep the engines on ${name}`;
    const changes = removed.length || added.length ? [{ field: 'engines', label: 'Engines', before: joinEngines(prior), after: joinEngines(next) }] : [];
    const consequences = [
      ...(removed.length ? [`${name} stops offering ${andList(removed)} at its next synchronization.`] : []),
      ...(added.length ? [`${name} can use ${andList(added)} after its next synchronization.`] : []),
      ...(!changes.length ? [`No field changes; ${name} already uses ${joinEngines(next)}.`] : []),
    ];
    const done = [
      ...(removed.length ? [`${andList(removed)} removed from ${name}`] : []),
      ...(added.length ? [`${andList(added)} added to ${name}`] : []),
      ...(!changes.length ? [`${name} unchanged`] : []),
    ];
    return { title, changes, consequences, risk: removed.length ? 'danger' : 'confirm', done, before: changes.length ? { engines: lookup(before, 'engines').value ?? null } : {} };
  },
  host_delete(args, _before, target) {
    const name = target?.name ?? `host ${String(args.id)}`;
    return {
      title: `Delete host ${name}`,
      confirm_label: `Delete ${name}`,
      changes: [{ field: 'host', label: 'Host', before: name, after: 'Deleted' }],
      consequences: [`${name} loses its managed access and its host key is revoked.`, 'This cannot be undone; the host needs a new installation to return.'],
      risk: 'danger',
      done: [`Host ${name} deleted`],
      before: { fqdn: name },
    };
  },
  account_update(args, before, target) {
    const name = target?.name ?? `account ${String(args.id)}`;
    const { rows, trimmed } = genericRows({ label: args.label, state: args.state, reserve_percent: args.reserve_percent }, before);
    const percent = (v: string) => (/^\d+$/.test(v) ? `${v} %` : v);
    const changes = rows.map((r) =>
      r.field === 'state' ? { ...r, before: stateLabel(r.before), after: stateLabel(r.after) } : r.field === 'reserve_percent' ? { ...r, label: 'Quota reserve', before: percent(r.before), after: percent(r.after) } : r,
    );
    const paused = args.state === 'paused' && lookup(before, 'state').value !== 'paused';
    const enabled = args.state === 'enabled' && lookup(before, 'state').value !== 'enabled';
    const renamed = changes.some((c) => c.field === 'label');
    const reserved = changes.some((c) => c.field === 'reserve_percent');
    const title = paused ? `Pause account ${name}` : enabled ? `Enable account ${name}` : renamed ? `Rename account ${name}` : reserved ? `Set the quota reserve of account ${name}` : `Update account ${name}`;
    return {
      title,
      changes,
      consequences: [
        ...(paused ? ['New sessions stop using this account; running sessions keep their lease.'] : []),
        ...(enabled ? ['New sessions may use this account again.'] : []),
        ...(reserved
          ? [`Sessions hand over and new ones start elsewhere ${String(args.reserve_percent)} points before this account's limit; that share stays for your own use, such as the provider's web chat. Before the weekly reset the engine policy releases it step by step (reserve_release_hours), down to a floor that stays (reserve_floor_percent), so most of it does not expire unused.`]
          : []),
        ...(!changes.length ? [`No field changes; account ${name} already matches.`] : []),
      ],
      risk: 'confirm',
      done: [paused ? `Account ${name} paused` : enabled ? `Account ${name} enabled` : `Account ${name} updated`],
      before: trimmed,
    };
  },
  account_remove(args, before, target) {
    const name = target?.name ?? `account ${String(args.id)}`;
    return {
      title: `Retire account ${name}`,
      changes: [{ field: 'state', label: 'State', before: stateLabel(display(lookup(before, 'state').value)), after: 'Removing' }],
      consequences: ['The account takes no new sessions and is removed once its active leases drain.', 'Signing it in again later needs a fresh sign-in.'],
      risk: 'danger',
      done: [`Account ${name} is being retired`],
      before: { state: lookup(before, 'state').value ?? null },
    };
  },
  engine_set(args, before) {
    const engine = engineName(args.engine);
    const wasEnabled = !(isRecord(before) && before.version === '1');
    const enable = args.enabled === true;
    const changed = wasEnabled !== enable;
    return {
      title: enable ? `Resume ${engine} fleet-wide` : `Suspend ${engine} fleet-wide`,
      changes: changed ? [{ field: 'enabled', label: `${engine} engine`, before: wasEnabled ? 'On' : 'Suspended', after: enable ? 'On' : 'Suspended' }] : [],
      consequences: changed
        ? enable
          ? [`Hosts assigned to ${engine} may use it again after their next synchronization.`]
          : [`No host starts new ${engine} work; assignments, accounts and keys are kept.`, SYNC]
        : [`No field changes; ${engine} is already ${enable ? 'on' : 'suspended'}.`],
      risk: changed && !enable ? 'danger' : 'confirm',
      done: [changed ? `${engine} ${enable ? 'resumed' : 'suspended'} fleet-wide` : `${engine} unchanged`],
      before: changed ? { enabled: wasEnabled } : {},
    };
  },
  user_update(args, before, target) {
    const name = entityName(before) ?? target?.name ?? `user ${String(args.id)}`;
    const { rows, trimmed } = genericRows({ name: args.name, access_level: args.access_level, active: args.active }, before);
    const disable = args.active === false && flag(lookup(before, 'active').value);
    const changes = rows.map((r) => (r.field === 'access_level' ? { ...r, before: roleLabel(r.before), after: roleLabel(r.after) } : r.field === 'active' ? { ...r, before: r.before === 'On' ? 'Active' : 'Disabled', after: r.after === 'On' ? 'Active' : 'Disabled' } : r));
    return {
      title: disable ? `Disable user ${name}` : changes.some((c) => c.field === 'access_level') ? `Change the role of ${name}` : `Update user ${name}`,
      changes,
      consequences: [
        ...(disable ? [`${name} is signed out and can no longer sign in.`] : []),
        'The last-owner protection still applies.',
        ...(!changes.length ? [`No field changes; ${name} already matches.`] : []),
      ],
      risk: disable ? 'danger' : 'confirm',
      done: [disable ? `User ${name} disabled` : `User ${name} updated`],
      before: trimmed,
    };
  },
  user_delete(args, before, target) {
    const name = entityName(before) ?? target?.name ?? `user ${String(args.id)}`;
    return {
      title: `Delete user ${name}`,
      changes: [{ field: 'user', label: 'User', before: name, after: 'Deleted' }],
      consequences: [`${name} loses console access permanently.`, 'The last-owner protection still applies.'],
      risk: 'danger',
      done: [`User ${name} deleted`],
      before: { username: name },
    };
  },
  schedule_pause(args, before, target) {
    const name = target?.name ?? 'the schedule';
    const enabled = isRecord(before) && isRecord(before.schedule) ? before.schedule.enabled : undefined;
    return {
      title: `Pause schedule ${name}`,
      changes: [{ field: 'enabled', label: 'Schedule', before: enabled === false ? 'Paused' : 'Active', after: 'Paused' }],
      consequences: ['No new runs are started for this schedule; runs already delivered continue.'],
      risk: 'confirm',
      done: [`Schedule ${name} paused`],
      before: { enabled: enabled ?? null },
    };
  },
  schedule_delete(_args, _before, target) {
    const name = target?.name ?? 'the schedule';
    return {
      title: `Delete schedule ${name}`,
      changes: [{ field: 'schedule', label: 'Schedule', before: name, after: 'Deleted' }],
      consequences: ['The schedule stops and its definition is removed; earlier run receipts stay in history.'],
      risk: 'danger',
      done: [`Schedule ${name} deleted`],
      before: { name },
    };
  },
  quota_policy_update(args, before) {
    const engine = engineName(args.engine);
    const key = isRecord(before) ? Object.keys(before)[0] : undefined;
    return policyDraft(`Change the ${engine} quota policy`, `${engine} quota policy`, key && isRecord(before) ? before[key] : null, args.policy, 'built-in defaults');
  },
  account_quota_policy_update(args, before, target) {
    const name = target?.name ?? `account ${String(args.id)}`;
    const settings = isRecord(before) && isRecord(before.settings) ? before.settings : {};
    const key = Object.keys(settings).find((k) => /_\d+$/.test(k)) ?? Object.keys(settings).at(-1);
    return policyDraft(`Change the quota policy of account ${name}`, `Quota policy of ${name}`, key ? settings[key] : null, args.policy, 'the engine policy');
  },
  quota_mode_update(args, before) {
    const b = isRecord(before) ? before : {};
    const rows: ChattyChange[] = [];
    const add = (field: string, label: string, prior: string, next: string) => { if (prior !== next) rows.push({ field, label, before: prior, after: next }); };
    add('hard_fail', 'Hard limit', b.quota_hard_fail == null ? 'On' : flag(b.quota_hard_fail) ? 'On' : 'Off', args.hard_fail ? 'On' : 'Off');
    add('limit_percent', 'Admission limit', b.quota_limit_percent == null ? '95 %' : `${String(b.quota_limit_percent)} %`, `${String(args.limit_percent)} %`);
    add('week_partition', 'Weekly partition', partitionLabel(b.quota_week_partition ?? 'off'), partitionLabel(args.week_partition));
    if (args.advice !== undefined) rows.push({ field: 'advice', label: 'Advice', before: 'Current advice', after: display(args.advice) });
    return {
      title: 'Change quota enforcement',
      changes: rows,
      consequences: rows.length ? ['New sessions are admitted under the new limits; running sessions are not stopped.'] : ['No field changes; quota enforcement already matches.'],
      risk: 'confirm',
      done: ['Quota enforcement updated'],
      before: Object.fromEntries(rows.map((r) => [r.field, b[`quota_${r.field}`] ?? null])),
    };
  },
  gateway_key_active(args, before, target) {
    const name = target?.name ?? `key ${String(args.id)}`;
    const prior = flag(lookup(before, 'active').value);
    const next = args.active === true;
    return {
      title: `${next ? 'Enable' : 'Suspend'} gateway key ${name}`,
      changes: prior !== next ? [{ field: 'active', label: 'Gateway key', before: prior ? 'Active' : 'Suspended', after: next ? 'Active' : 'Suspended' }] : [],
      consequences: prior !== next
        ? [next ? 'Clients using this key are accepted again.' : 'Requests with this key are refused until it is enabled again.']
        : [`No field changes; the key is already ${next ? 'active' : 'suspended'}.`],
      risk: 'confirm',
      done: [`Gateway key ${name} ${next ? 'enabled' : 'suspended'}`],
      before: prior !== next ? { active: lookup(before, 'active').value ?? null } : {},
    };
  },
  quota_advice_update(args, before) {
    const b = isRecord(before) ? before : {};
    return policyDraft('Change quota advice', 'Quota advice', b.quota_advice ?? null, args.advice, 'the default advice');
  },
};
for (const [name, toggle] of Object.entries(HOST_TOGGLES))
  PRESENTERS[name] = (args, before, target) => {
    const host = target?.name ?? `host ${String(args.id)}`;
    const prior = flag(lookup(before, toggle.column).value);
    const next = args.enabled === true;
    const changed = prior !== next;
    const weakens = (name === 'host_secure' && changed) || (name === 'host_curl_insecure' && next && changed);
    return {
      title: `${next ? 'Turn on' : 'Turn off'} ${toggle.label} for ${host}`,
      changes: changed ? [{ field: toggle.column, label: toggle.label, before: prior ? 'On' : 'Off', after: next ? 'On' : 'Off' }] : [],
      consequences: changed ? [`After the change ${next ? toggle.on : toggle.off}.`, SYNC] : [`No field changes; ${toggle.label} is already ${next ? 'on' : 'off'} for ${host}.`],
      risk: weakens ? 'danger' : 'confirm',
      done: [changed ? `${toggle.label} ${next ? 'on' : 'off'} for ${host}` : `${host} unchanged`],
      before: changed ? { [toggle.column]: lookup(before, toggle.column).value ?? null } : {},
    };
  };

function stateLabel(value: string) {
  return value === 'None' ? value : value.charAt(0).toUpperCase() + value.slice(1);
}
function roleLabel(value: string) {
  return value.split('_').map((w, i) => (i === 0 ? w.charAt(0).toUpperCase() + w.slice(1) : w)).join(' ');
}
function partitionLabel(value: unknown) {
  return value === '5' ? '5 working days' : value === '7' ? '7 days' : 'Off';
}
function policyDraft(title: string, label: string, priorRaw: unknown, next: unknown, fallback: string): Draft {
  let prior: unknown = priorRaw;
  if (typeof prior === 'string') {
    try {
      prior = JSON.parse(prior);
    } catch {
      /* raw */
    }
  }
  const rows: ChattyChange[] = [];
  if (next === null) {
    if (prior !== null && prior !== undefined) rows.push({ field: 'policy', label, before: 'Custom', after: `Reset to ${fallback}` });
  } else if (isRecord(next)) {
    const flatten = (value: unknown, prefix = ''): Record<string, unknown> =>
      isRecord(value)
        ? Object.fromEntries(
            Object.entries(value).flatMap(([k, v]) =>
              isRecord(v) && Object.keys(v).length ? Object.entries(flatten(v, `${prefix}${k}.`)) : [[`${prefix}${k}`, v]],
            ),
          )
        : {};
    const before = flatten(prior), after = flatten(next);
    for (const [key, value] of Object.entries(after)) {
      if (JSON.stringify(before[key]) === JSON.stringify(value)) continue;
      rows.push({ field: key, label: key.split('.').map(fieldLabel).join(' › '), before: key in before ? display(before[key]) : fallback === 'built-in defaults' ? 'Default' : 'Inherited', after: display(value) });
    }
  }
  return {
    title,
    changes: rows.slice(0, MAX_ROWS),
    consequences: rows.length ? ['New sessions are admitted under the new policy; running sessions are not stopped.'] : [`No field changes; the ${label.toLowerCase()} already matches.`],
    risk: 'confirm',
    done: [`${label} updated`],
    before: rows.length ? { policy: prior ?? null } : {},
  };
}

/** Name rules shared by every tool, including test and fallback ones. */
function nameRisk(name: string): ChattyRisk {
  return /(_delete|_remove)$/.test(name) ? 'danger' : 'confirm';
}

/**
 * The preview of one mutation. Pure over (tool, args, before): hand-written for
 * the tools operators use most, a generic diff of the changed fields otherwise.
 * Risk is derived from the change and is enforced by the server on approval.
 */
export function present(tool: PresentableTool, args: Record<string, unknown>, before: unknown): Presentation {
  const target = targetOf(tool, args, before);
  const presenter = PRESENTERS[tool.name];
  let draft: Draft;
  if (presenter) draft = presenter(args, before, target);
  else {
    const title = toolTitle(tool);
    const deleting = /(_delete|_remove)$/.test(tool.name);
    const { rows, trimmed } = deleting ? { rows: [], trimmed: {} } : genericRows(args, before);
    const heading = target && !title.toLowerCase().includes(target.name.toLowerCase()) ? `${title}: ${target.name}` : title;
    const changes = deleting && target
      ? [{ field: target.kind, label: target.label, before: target.name, after: 'Deleted' }]
      : rows;
    draft = {
      title: heading,
      changes,
      consequences: [
        ...(deleting ? ['This cannot be undone from Chatty.'] : []),
        ...(changes.length ? [] : [`No field changes shown; ${tool.description.replace(/\.$/, '')}.`]),
      ],
      risk: nameRisk(tool.name),
      done: [`Done: ${heading}`],
      before: trimmed,
    };
  }
  if (nameRisk(tool.name) === 'danger') draft.risk = 'danger';
  const confirmText = draft.risk === 'danger' ? (target?.name ?? (typeof args.engine === 'string' ? engineName(args.engine) : toolTitle(tool))) : null;
  return {
    preview: {
      title: draft.title,
      target,
      changes: draft.changes.slice(0, MAX_ROWS),
      consequences: draft.consequences,
      risk: draft.risk,
      confirm_label: draft.confirm_label ?? draft.title,
      confirm_text: confirmText,
    },
    before: boundedBefore(draft.before),
    done: draft.done,
  };
}

/** Receipt lines for a refused or uncertain change. */
export function refusedSummary(preview: ChattyPreview | undefined, reason: string): string[] {
  return [`Not carried out${preview ? `: ${preview.title}` : ''}`, reason];
}
export function unknownSummary(preview: ChattyPreview | undefined): string[] {
  const name = preview?.target?.name;
  return [`Outcome unknown${name ? ` — check ${name} before retrying` : ' — check the target before retrying'}`];
}
