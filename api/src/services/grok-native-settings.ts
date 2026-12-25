import { ValidationError } from '../http/errors.js';
import { GROK_NATIVE_FIELDS } from './grok-native-fields.js';
import { validateGrokNativeStructures } from './grok-native-structures.js';

type RecordValue = Record<string, unknown>;
const unsafeKeys = new Set(['__proto__', 'prototype', 'constructor']);
const deprecated: Record<string, string> = {
  'model.*.reasoning_effort': 'reasoning_efforts',
  'model.*.supports_reasoning_effort': 'reasoning_efforts',
  'ui.approval_mode': 'ui.permission_mode',
  'ui.ui_theme': 'ui.theme',
  'ui.show_timestamps': 'ui.timestamps',
  'ui.vim_mode': 'keys.vim',
  'ui.collapsed_edit_blocks': 'ui.tool_call_density',
  'ui.group_tool_verbs': 'ui.tool_call_density',
};

export function grokRecord(value: unknown): RecordValue {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as RecordValue : {};
}

function fail(path: string[], reason: string): never {
  const name = `native_settings${path.length ? '.' + path.join('.') : ''}`;
  throw new ValidationError(`${name}: ${reason}`, { param: `settings.${name}` });
}

function isRecord(value: unknown): value is RecordValue {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    && (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);
}

function isControl(character: string): boolean {
  const code = character.charCodeAt(0);
  return code < 32 || code === 127;
}

function clone(value: unknown, path: string[], depth = 0): unknown {
  if (depth > 32) fail(path, 'configuration is nested too deeply');
  if (typeof value === 'string' || typeof value === 'boolean') return value;
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (Array.isArray(value)) return value.map((item, i) => clone(item, [...path, String(i)], depth + 1));
  if (!isRecord(value)) fail(path, 'expected a TOML-compatible value (null is not supported)');
  const result: RecordValue = {};
  for (const [key, item] of Object.entries(value)) {
    if (!key || unsafeKeys.has(key) || [...key].some(isControl)) fail([...path, key], 'invalid key');
    result[key] = clone(item, [...path, key], depth + 1);
  }
  return result;
}

function matches(value: unknown, type: string): boolean {
  if (type.startsWith('=')) return value === type.slice(1);
  if (type === 'table') return isRecord(value);
  if (type === 'array') return Array.isArray(value);
  if (type === 'integer') return typeof value === 'number' && Number.isSafeInteger(value);
  if (type === 'number') return typeof value === 'number' && Number.isFinite(value);
  if (type.endsWith('[]')) return Array.isArray(value) && value.every(item => matches(item, type.slice(0, -2)));
  if (type === 'map<string,string>') return isRecord(value) && Object.values(value).every(item => typeof item === 'string');
  if (type === 'map<string,string[]>') return isRecord(value) && Object.values(value).every(item => matches(item, 'string[]'));
  return typeof value === type;
}

const fields = Object.entries(GROK_NATIVE_FIELDS).map(([key, types]) => ({
  key,
  parts: key.replaceAll('[]', '.[]').split('.'),
  types,
}));
function patternMatches(pattern: string[], path: string[]): boolean {
  return path.every((part, i) => pattern[i] === '*' || pattern[i] === part);
}

// Removed in Grok 1.0.51; other memory_v2 tuning fields still have native consumers.
const removedMemory = new Set(['embedding', 'initial_injection', 'search', 'session', 'watcher']);
// Native `cli` updater policy; fleet version selection owns it (migration 0115 removes stored values).
// `channels` (1.0.71 custom update channels) was never storable: it was an unknown key before.
const updatePolicyKeys = ['channel', 'channels', 'minimum_version', 'maximum_version', 'required_minimum_version', 'required_maximum_version', 'npm_registry', 'installer'];
const removedMemoryV2 = new Set(['automatic_dream_enabled', 'capture_enabled', 'capture_status_enabled', 'file_writes_enabled', 'manual_dream_enabled', 'rollout']);

function validate(value: unknown, path: string[], candidates = fields): void {
  if (path.length === 2 && ((path[0] === 'memory' && removedMemory.has(path[1]!))
    || (path[0] === 'memory_v2' && removedMemoryV2.has(path[1]!)))) {
    fail(path, 'removed in Grok Build 1.0.51; use memory.enabled to turn memory on or off');
  }
  if (path.length === 2 && ((path[0] === 'ui' && path[1] === 'simple_mode')
    || (path[0] === 'memory_v2' && path[1] === 'compact_index_enabled'))) {
    fail(path, 'retired and has no effect; omit this setting');
  }
  // The bundled compat guide documents session import as staged: no scanner consumes it.
  if (path.length === 3 && path[0] === 'compat' && path[2] === 'sessions') {
    fail(path, 'staged in Grok Build without a consumer; it has no effect, omit this setting');
  }
  // .mcp.json accepts camelCase; our authored surface is canonical config.toml.
  if (path.length === 3 && path[0] === 'mcp_servers' && path[2] === 'headersHelper') {
    fail(path, 'use headers_helper, the config.toml spelling; headersHelper belongs to .mcp.json');
  }
  // Native hooks also read `fail_closed` and Claude's `onFailure`; render one canonical TOML spelling.
  if (path.length === 6 && path[0] === 'hooks' && path[3] === 'hooks' && (path[5] === 'fail_closed' || path[5] === 'onFailure')) {
    fail(path, 'use failClosed, the canonical config.toml hook handler field');
  }
  const matching = candidates.filter(field => field.parts.length >= path.length && patternMatches(field.parts, path));
  const exact = matching.find(field => field.parts.length === path.length);
  if (!matching.length) fail(path, 'unknown Grok setting');
  if (exact && deprecated[exact.key]) fail(path, `deprecated; use ${deprecated[exact.key]}`);
  // Grok 1.0.94 accepts Claude's spelling as an alias; older hosts refuse it,
  // and the fleet renders exactly one native spelling.
  if (exact?.key === 'ui.permission_mode' && value === 'bypassPermissions') {
    fail(path, 'bypassPermissions is the Grok 1.0.94+ alias of always-approve; use always-approve');
  }
  if (exact && !exact.types.some(type => matches(value, type))) fail(path, `expected ${exact.types.join(' or ')}`);
  const children = matching.filter(field => field.parts.length > path.length);
  if (children.length && !(exact && !isRecord(value) && !Array.isArray(value))) {
    if (Array.isArray(value)) {
      if (!children.some(field => field.parts[path.length] === '[]')) fail(path, 'expected a table');
      for (const item of value) validate(item, [...path, '[]'], children);
    } else {
      if (!isRecord(value)) fail(path, 'expected a table');
      for (const [key, item] of Object.entries(value)) validate(item, [...path, key], children);
    }
  }
}

// Grok otherwise skips malformed rules while still exiting successfully. Keep
// its optional fields absent and validate the consumer's exact wire enums.
function validatePermissionRules(value: RecordValue, prefix: string[] = []): void {
  const rules = grokRecord(value.permission).rules;
  if (rules !== undefined) {
    const path = [...prefix, 'permission', 'rules'];
    if (!Array.isArray(rules)) fail(path, 'expected table[]');
    for (const [index, rule] of rules.entries()) {
      const at = [...path, String(index)];
      if (!isRecord(rule)) fail(at, 'expected a table');
      for (const name of Object.keys(rule)) {
        if (!['action', 'tool', 'pattern', 'pattern_mode'].includes(name)) fail([...at, name], 'unknown Grok permission rule field');
      }
      if (typeof rule.action !== 'string' || !['allow', 'deny', 'ask'].includes(rule.action)) fail([...at, 'action'], 'required; expected allow, deny or ask');
      const tools = ['any', 'bash', 'edit', 'read', 'grep', 'mcp', 'webfetch', 'websearch', 'agent_message', 'agentmessage'];
      if (rule.tool !== undefined && (typeof rule.tool !== 'string' || !tools.includes(rule.tool))) fail([...at, 'tool'], `expected ${tools.join(', ')}`);
      if (rule.pattern !== undefined && typeof rule.pattern !== 'string') fail([...at, 'pattern'], 'expected a string');
      if (rule.pattern_mode !== undefined && (typeof rule.pattern_mode !== 'string' || !['glob', 'domain'].includes(rule.pattern_mode))) fail([...at, 'pattern_mode'], 'expected glob or domain');
    }
  }
  if (Array.isArray(value.version_overrides)) {
    for (const [index, layer] of value.version_overrides.entries()) {
      if (isRecord(layer)) validatePermissionRules(layer, [...prefix, 'version_overrides', String(index)]);
    }
  }
}

/** Validate before storage; never silently discard unknown or deprecated native fields. */
export function normalizeGrokNativeSettings(raw: unknown, nestedOverride = false): RecordValue | undefined {
  if (raw === undefined) return undefined;
  if (!isRecord(raw)) fail([], 'expected an object');
  const value = clone(raw, []) as RecordValue;
  if ('experiments' in value) fail(['experiments'], 'native per-machine rollout patches and assignment state are outside fleet user defaults; use unconditional settings or supported version_overrides');
  for (const root of ['worker', 'cursor_worker']) {
    if (root in value) fail([root], 'independent Cursor worker services are not integrated with managed auth, session and receiver ownership');
  }
  // Before field validation, so keys absent from the registry (cli.channels.<name>)
  // still receive the update-policy reason instead of "unknown Grok setting".
  const cli = grokRecord(value.cli);
  if (cli.auto_update === true) fail(['cli', 'auto_update'], 'updates are owned by the fleet version policy');
  // Managed processes never run the native updater, so these only steer an
  // updater that is off; the required_* bounds additionally refuse to start.
  for (const key of updatePolicyKeys) {
    if (key in cli) {
      fail(['cli', key], key.startsWith('required_')
        ? 'updates are owned by the fleet version policy; a required version outside the fleet target makes every managed launch refuse to start'
        : 'updates are owned by the fleet version policy; managed launches never run the native updater');
    }
  }
  if ('artifact_base' in cli) fail(['cli', 'artifact_base'], 'native managed_config.toml/requirements.toml only; fleet installation and updates own artifact selection');
  const policyOnly = 'set by the team administrator in requirements.toml only; managed hosts never author it';
  const isolatedFeatures: Record<string, string> = {
    shared_daemon_keep_alive: 'native daemon persistence is outside the managed private leader and receiver lifecycle',
    shared_daemon: 'sharing daemons and storage across windows is outside the managed private leader and receiver lifecycle',
    cloud_agents: 'cloud agents and workspaces are outside managed auth, session and receiver ownership',
    cursor_relay_login: 'Cursor relay login is outside the server-owned Grok subscription identity',
    sign_in_chooser: 'native sign-in selection is owned by the managed subscription runtime',
    unified_session_import: 'import creates a different native session identity; managed transcript and receiver continuation is not integrated',
    unify_ask: 'native account-unification prompts are outside the managed subscription runtime',
    // 1.0.97: team account-unification messaging, same class as unify_ask.
    unify_team_ask: 'native team account-unification prompts are outside the managed subscription runtime',
    // 1.0.94 key-bound (DPoP) sign-in: the proof key would stay in the host's
    // login file, which the central refresher and access-only projections never have.
    login_dpop: 'key-bound (DPoP) sign-in cannot be renewed by the central subscription refresher; managed logins pin it off',
    // 1.0.106 "Use your SuperGrok": a token from a linked Cursor account or an xAI
    // browser sign-in kept in ~/.grok/auth-xai-subscription-token.json beside the account's own.
    xai_subscription_route: 'a second subscription sign-in route is outside the server-owned Grok identity',
    // 1.0.108+: team policy pins read from requirements.toml, never user-authored.
    headless_team_check: policyOnly,
    first_party_plugin_list_check: policyOnly,
    third_party_plugin_import_check: policyOnly,
    required_team_plugins: policyOnly,
    idle_root_unload: 'background root unloading is not integrated with the lifetime of the managed native receiver',
    proc_protection: 'same-user /proc isolation has not been verified with managed process identity and shutdown checks',
  };
  for (const [name, reason] of Object.entries(isolatedFeatures)) {
    if (Object.hasOwn(grokRecord(value.features), name)) fail(['features', name], reason);
  }
  // Not registry fields, so they must be named before field validation or they read as "unknown Grok setting".
  if ('backend_url' in grokRecord(value.endpoints)) fail(['endpoints', 'backend_url'], 'set by the team administrator in requirements.toml only; managed hosts never author it');
  if ('profiles' in grokRecord(value.sandbox)) fail(['sandbox', 'profiles'], 'custom sandbox profile definitions stay host-local (see NATIVE_CONFIG_SCOPES.md); select a built-in profile with sandbox.profile');
  if (Object.hasOwn(grokRecord(value.hints), 'api_key_models_note_seen')) fail(['hints', 'api_key_models_note_seen'], 'native per-machine model-picker state is outside fleet user defaults');
  if (cli.use_leader === false) fail(['cli', 'use_leader'], 'the managed receiver requires its private leader');
  for (const [key, item] of Object.entries(value)) validate(item, [key]);
  for (const [section, key] of [['models', 'headless_retry_deadline_secs'], ['auto_mode', 'classify_timeout_ms']] as const) {
    const timer = grokRecord(value[section])[key];
    if (typeof timer === 'number' && timer < 0) fail([section, key], 'expected a nonnegative integer');
  }
  validatePermissionRules(value);
  validateGrokNativeStructures(value, fail);
  for (const [key, control] of [['default', 'model'], ['default_reasoning_effort', 'reasoning_effort']]) {
    if (key! in grokRecord(value.models)) fail(['models', key!], `use settings.${control}; the fleet model controls own this setting`);
  }
  if (value.version_overrides !== undefined) {
    if (nestedOverride) fail(['version_overrides'], 'nested version overrides are not supported');
    for (const [index, entry] of (value.version_overrides as RecordValue[]).entries()) {
      const { minimum_version, maximum_version, ...patch } = entry;
      for (const [key, version] of Object.entries({ minimum_version, maximum_version })) {
        if (version !== undefined && (typeof version !== 'string' || !/^\d+\.\d+\.\d+(?:-[\w.-]+)?(?:\+[\w.-]+)?$/.test(version))) {
          fail(['version_overrides', String(index), key], 'expected a semantic version');
        }
      }
      normalizeGrokNativeSettings(patch, true);
      // Conditional native layers run after the plain config and must not
      // bypass the structured controls, posture or managed MCP injection.
      for (const [root, key] of [['models', 'default'], ['models', 'default_reasoning_effort'], ['ui', 'permission_mode']]) {
        if (key! in grokRecord(patch[root!])) fail(['version_overrides', String(index), root!, key!], 'use the fleet model and posture controls');
      }
      if ('mcp_servers' in patch || 'model' in patch) fail(['version_overrides', String(index)], 'model and MCP overrides belong in the unconditional native settings');
    }
  }
  for (const root of ['auth', 'grok_com_config', 'announcements', 'campaigns']) {
    if (root in value) fail([root], 'owned by the managed subscription runtime');
  }
  const endpoints = grokRecord(value.endpoints);
  for (const key of ['models_base_url', 'models_list_url', 'cli_chat_proxy_base_url']) {
    if (key in endpoints) fail(['endpoints', key], 'owned by the managed subscription runtime');
  }
  const compat = grokRecord(value.compat);
  for (const vendor of ['claude', 'cursor']) {
    if (grokRecord(compat[vendor]).mcps === true) fail(['compat', vendor, 'mcps'], 'managed sessions disable implicit cross-engine MCP imports');
  }
  const statusLine = grokRecord(grokRecord(value.ui).status_line);
  if ('status_line' in grokRecord(value.ui)) {
    if (!['builtin', 'command', 'disabled', 'off', 'none', 'hidden'].includes(String(statusLine.type))) fail(['ui', 'status_line', 'type'], 'required; expected builtin, command or disabled');
    if (statusLine.type === 'builtin') {
      const segments = ['cwd', 'model', 'context', 'cost', 'turn-timer', 'session-name'];
      if (Array.isArray(statusLine.items) && statusLine.items.length === 0) fail(['ui', 'status_line', 'items'], 'builtin status lines require at least one item; omit items to use native defaults');
      for (const [index, item] of ((statusLine.items ?? []) as string[]).entries()) {
        if (!segments.includes(item)) fail(['ui', 'status_line', 'items', String(index)], `expected ${segments.join(', ')}`);
      }
      if (statusLine.refresh_interval !== undefined) fail(['ui', 'status_line', 'refresh_interval'], 'only command status lines schedule refreshes');
    }
    if (statusLine.type === 'command' && (typeof statusLine.command !== 'string' || !statusLine.command.trim())) fail(['ui', 'status_line', 'command'], 'command status lines require a nonempty command');
  }
  for (const [name, model] of Object.entries(grokRecord(value.model))) {
    const context = grokRecord(model).context_window;
    if (context !== undefined && (!Number.isSafeInteger(context) || (context as number) <= 0)) {
      fail(['model', name, 'context_window'], 'expected a positive safe integer token count');
    }
    for (const key of ['compactions_remaining', 'send_compactions_remaining']) {
      const remaining = grokRecord(model)[key];
      if (typeof remaining === 'number' && (remaining < 0 || remaining > 255)) fail(['model', name, key], 'expected 0–255 or boolean');
    }
    const at = grokRecord(model).compaction_at_tokens;
    if (typeof at === 'number' && at < 0) fail(['model', name, 'compaction_at_tokens'], 'expected nonnegative token count or boolean');
    if ('notice' in grokRecord(model) && typeof grokRecord(grokRecord(model).notice).text !== 'string') fail(['model', name, 'notice', 'text'], 'notice requires text (use an empty string to clear it)');
  }
  const panels = grokRecord(value.ui).debug_panels;
  if (Array.isArray(panels)) for (const [index, panel] of panels.entries()) {
    if (!['tps', 'fps', 'scroll'].includes(String(panel))) fail(['ui', 'debug_panels', String(index)], 'expected tps, fps or scroll');
  }
  // Native range/type constraints that otherwise silently clamp or drop input.
  const ranges: Array<[string[], number, number]> = [
    [['session', 'auto_compact_threshold_percent'], 0, 100],
    [['telemetry', 'otel_shutdown_timeout'], 0, Number.MAX_SAFE_INTEGER],
    [['ui', 'scroll_speed'], 1, 100], [['ui', 'scroll_lines'], 1, 10],
    [['ui', 'max_thoughts_width'], 40, 500],
    [['subagents', 'max_concurrent'], 1, Number.MAX_SAFE_INTEGER],
    [['subagents', 'max_depth'], 1, Number.MAX_SAFE_INTEGER],
    [['ui', 'status_line', 'padding'], 0, 16],
    [['ui', 'status_line', 'refresh_interval'], 1, 86400],
    [['memory_v2', 'daily_token_cap'], 1000000, Number.MAX_SAFE_INTEGER],
    // Stable 1.0.70's bundled reference explicitly documents these clamps.
    // Reject the authored value instead of promising a preview the CLI changes.
    [['memory_v2', 'batch_dream_max_run_secs'], 60, 3600],
    [['memory_v2', 'batch_dream_max_calls_per_batch'], 2, 16],
    [['memory_v2', 'batch_dream_max_batch_note_bytes'], 16384, 262144],
    [['prompt_suggestions', 'max_output_tokens'], 16, 256],
    [['long_reasoning_reminder', 'tokens'], 100, 200000],
    [['long_reasoning_reminder', 'delay'], 0, 10],
    // 0–32 before 1.0.113; grokNativeMinimum gates values above 32.
    [['models', 'subagent_rate_limit_max_attempts'], 0, 64],
  ];
  for (const name of Object.keys(grokRecord(value.model))) {
    ranges.push(
      [['model', name, 'auto_compact_threshold_percent'], 0, 100],
      [['model', name, 'subagent_rate_limit_max_attempts'], 0, 64],
    );
  }
  for (const [path, min, max] of ranges) {
    const item = path.reduce<unknown>((v, key) => grokRecord(v)[key], value);
    if (item !== undefined && (typeof item !== 'number' || item < min || item > max)) fail(path, `expected ${min}–${max}`);
  }
  for (const [name, rawServer] of Object.entries(grokRecord(value.mcp_servers))) {
    const server = grokRecord(rawServer);
    if (server.headers_helper !== undefined && typeof server.url !== 'string') {
      fail(['mcp_servers', name, 'headers_helper'], 'HTTP or SSE MCP servers require url; stdio does not consume headers_helper');
    }
    if ((typeof server.command === 'string') === (typeof server.url === 'string')) fail(['mcp_servers', name], 'set exactly one of command or url');
    for (const field of ['env', 'headers']) {
      if (server[field] !== undefined && !matches(server[field], 'map<string,string>')) fail(['mcp_servers', name, field], 'expected a string map');
    }
    const timeouts = grokRecord(server.tool_timeouts);
    for (const field of ['startup_timeout_sec', 'tool_timeout_sec']) {
      if (server[field] !== undefined && (!Number.isSafeInteger(server[field]) || (server[field] as number) < 0)) fail(['mcp_servers', name, field], 'expected nonnegative integer seconds');
    }
    for (const [tool, timeout] of Object.entries(timeouts)) {
      if (!Number.isSafeInteger(timeout) || (timeout as number) < 0) fail(['mcp_servers', name, 'tool_timeouts', tool], 'expected nonnegative integer seconds');
    }
  }
  for (const [event, groups] of Object.entries(grokRecord(value.hooks))) {
    for (const [index, group] of (groups as RecordValue[]).entries()) {
      if (!Array.isArray(group.hooks)) fail(['hooks', event, String(index)], 'hooks array is required');
      for (const handler of group.hooks as RecordValue[]) {
        if (handler.type === 'command' && typeof handler.command !== 'string') fail(['hooks', event], 'command hooks require command');
        if (handler.type === 'http' && typeof handler.url !== 'string') fail(['hooks', event], 'HTTP hooks require url');
        if (!['command', 'http'].includes(String(handler.type))) fail(['hooks', event], 'hook type is required');
      }
    }
  }
  return value;
}

function key(value: string): string {
  return /^[A-Za-z0-9_-]+$/.test(value) ? value : quoted(value);
}
function quoted(value: string): string {
  return '"' + Array.from(value, character => {
    if (character === '"' || character === '\\') return '\\' + character;
    return isControl(character) ? '\\u' + character.charCodeAt(0).toString(16).padStart(4, '0') : character;
  }).join('') + '"';
}
function literal(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(literal).join(', ')}]`;
  if (isRecord(value)) return `{ ${Object.entries(value).map(([name, item]) => `${key(name)} = ${literal(item)}`).join(', ')} }`;
  return typeof value === 'string' ? quoted(value) : String(value);
}

/** Stable native TOML, including arrays of tables represented as inline-table arrays. */
export function renderGrokNativeToml(value: RecordValue): string {
  const lines: string[] = [];
  function table(body: RecordValue, path: string[]): void {
    if (path.length) lines.push('', `[${path.map(key).join('.')}]`);
    for (const [name, item] of Object.entries(body)) if (!isRecord(item)) lines.push(`${key(name)} = ${literal(item)}`);
    for (const [name, item] of Object.entries(body)) if (isRecord(item)) table(item, [...path, name]);
  }
  table(value, []);
  return lines.join('\n').trimStart() + '\n';
}

/** A path is encoded only when the old dotted representation would be ambiguous. */
function ownedPath(path: string[]): string {
  if (path[0] === 'mcp_servers' && path.length === 2) return path.join('.');
  if (path[0] === 'model' && path.length === 3 && !path[2]!.includes('.')) return path.join('.');
  return path[0] === 'model' || path.some(part => part.includes('.')) ? `json:${JSON.stringify(path)}` : path.join('.');
}

export function grokNativeOwnedPaths(value: RecordValue): string[] {
  const paths: string[] = [];
  function walk(item: unknown, path: string[]): void {
    if (isRecord(item) && !(path[0] === 'mcp_servers' && path.length === 2)) {
      for (const [name, child] of Object.entries(item)) walk(child, [...path, name]);
    } else if (path.length) paths.push(ownedPath(path));
  }
  walk(value, []);
  return paths;
}
