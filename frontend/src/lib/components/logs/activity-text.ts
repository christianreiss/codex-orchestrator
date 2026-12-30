/**
 * One entry of the change history in words: a sentence with its object as a link, who did it (only when
 * the log recorded it), the values before and after, and whatever else was recorded. An action without
 * words of its own still reads as "Something updated"; the opened entry always shows the recorded code.
 */
import type { AdminAuditLogRow } from "#lib/api/types.ts";
import { engineLabel, isEngine } from "#lib/constants/engines.ts";
import { parseMaybe } from "./event-model.ts";

export type Part = string | { text: string; href?: string; mono?: boolean; /** Its logo stands before the name. */ engine?: string };
export interface Change { label: string; before: string; after: string }
export interface Fact { label: string; value: string; mono?: boolean }
export interface Entry { parts: Part[]; actor: string | null; changes: Change[]; facts: Fact[] }
/** Names of things that still exist; undefined for one that is gone, which then gets no link. */
export interface Names { host: (id: string) => string | undefined; account: (id: string) => string | undefined }

type Details = Record<string, unknown>;
interface Context { d: Details; host: Part; engine: Part; account: (key?: string) => Part }
type Say = (c: Context) => Part[];

const say = (words: TemplateStringsArray, ...parts: Part[]): Part[] =>
  words.flatMap((word, i): Part[] => [word, parts[i] ?? ""]).filter((part) => part !== "");
export const plain = (parts: Part[]): string => parts.map((part) => (typeof part === "string" ? part : part.engine ? `${engineLabel(part.engine)} ${part.text}` : part.text)).join("");
const capital = (text: string): string => text.charAt(0).toUpperCase() + text.slice(1);
const spaced = (text: string): string => text.replace(/[._]+/g, " ").trim();
const text = (value: unknown): string => (typeof value === "string" || typeof value === "number" ? String(value) : "");
const link = (label: string, href: string): Part => ({ text: label, href });
const code = (value: unknown, href?: string): Part => ({ text: text(value) || "?", mono: true, ...(href ? { href } : {}) });

/** Fleet switches: their name in a sentence, where they are set, and the recorded field (a leading `!`: true means off). */
const SWITCHES: Record<string, readonly [name: string, href: string, field: string]> = {
  "admin.api.state": ["All APIs", "/settings#api-state", "!disabled"],
  "admin.openai_api.state": ["OpenAI API", "/api-keys", "!disabled"],
  "admin.claude_api.state": ["Anthropic API", "/api-keys", "!disabled"],
  "admin.grok_api.state": ["Grok API", "/api-keys", "!disabled"],
  "admin.kimi_api.state": ["Kimi API", "/api-keys", "!disabled"],
  "admin.cdx_silent": ["Codex silent start", "/engines#cdx-silent", "silent"],
  "admin.auto_update": ["Automatic updates", "/settings#auto-update", "enabled"],
  "admin.launch_picker": ["Model picker at the start", "/settings#launch-picker", "enabled"],
  "admin.reverse_dns": ["DNS name check", "/settings#reverse-dns", "enabled"],
  "admin.insecure_approval": ["Access requests", "/settings#insecure-approval", "enabled"],
  "admin.api_keys_in_chat": ["Guidance on keys pasted in chat", "/settings#api-keys-in-chat", "enabled"],
  "admin.model_tier_check": ["Model check against the task", "/settings#model-tier-check", "enabled"],
  "admin.subagent_model_selection": ["Model choice for delegated work", "/settings#subagent-model-selection", "enabled"],
  "admin.claude_account_dialog": ["Claude account moves without asking", "/engines#claude-account-dialog", "enabled"],
  "admin.claude_own_memory": ["Claude's own memory", "/engines#claude-own-memory", "enabled"],
  "admin.claude_feedback_survey": ["Feedback questions from Claude", "/engines#claude-feedback-survey", "enabled"],
  "admin.wrapper_rollout_enabled": ["Staged releases", "/settings#wrapper-rollout", "enabled"],
  "admin.guidance_messaging_inline": ["Full messaging rules for agents", "/library/agent-rules", "inline"],
  "admin.guidance_claims_inline": ["Full claim rules for agents", "/library/agent-rules", "inline"],
};
/** Choices of one host that follow the fleet, are on, or are off. */
const HOST_CHOICES: Record<string, readonly [name: string, field: string]> = {
  "admin.host.auto_update": ["Automatic updates", "override"],
  "admin.host.launch_picker": ["Model picker", "override"],
  "admin.host.reverse_dns": ["DNS name check", "override"],
  "admin.host.browser_access": ["Browser", "browser_access"],
};
const SURFACES: Record<string, string> = { openai: "OpenAI", anthropic: "Anthropic", claude: "Anthropic", grok: "Grok", kimi: "Kimi" };

const engines = (value: unknown): string[] => (Array.isArray(value) ? value : text(value).split(",")).map((id) => String(id).trim()).filter(Boolean).map(engineLabel);
const list = (names: string[]): string => (names.length < 2 ? (names[0] ?? "") : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`);
const minutes = (value: unknown): string => (typeof value === "number" && value > 0 ? ` for ${value} minutes` : "");

const enginesOfHost: Say = ({ d, host }) => {
  const before = engines(d.previous); const after = engines(d.engines);
  const added = after.filter((name) => !before.includes(name)); const gone = before.filter((name) => !after.includes(name));
  if (added.length && !gone.length) return say`${list(added)} added to ${host}`;
  if (gone.length && !added.length) return say`${list(gone)} removed from ${host}`;
  return say`Engines of ${host} changed`;
};
const accountState: Say = ({ d, account }) =>
  d.to === "paused" ? say`${account()} paused` : d.to === "enabled" ? say`${account()} back in use` : say`${account()} is ${spaced(text(d.to)) || "changed"}`;

const SENTENCES: Record<string, Say> = {
  // Hosts
  "host.created": ({ host }) => say`${host} added`,
  "host.rotated": ({ host }) => say`${host} got a new key`,
  "host.pruned": ({ host }) => say`${host} removed by the clean-up`,
  "host.delete": ({ host }) => say`${host} uninstalled`,
  "host.engine.delete": ({ host, engine }) => say`${engine} uninstalled on ${host}`,
  "host.access_refused": ({ host }) => say`${host} was refused`,
  "host.lane.set": ({ d, host }) => say`Lane of ${host} set to ${text(d.effective_lane) || text(d.lane_preference) || "normal"}`,
  "host.model_defaults.set": ({ host }) => say`Default model of ${host} changed`,
  "admin.host.quick_register": ({ host }) => say`${host} added`,
  "admin.host.delete": ({ host }) => say`${host} removed`,
  "admin.host.engines": enginesOfHost,
  "admin.host.engines_added": enginesOfHost,
  "admin.host.ip_binding_released": ({ host }) => say`IP binding of ${host} released`,
  "admin.host.roaming": ({ d, host }) => say`IP changes ${d.allow_roaming ? "allowed" : "no longer allowed"} for ${host}`,
  "admin.host.secure": ({ d, host }) => say`${host} is ${d.secure ? "a trusted host now" : "no longer a trusted host"}`,
  "admin.host.vip": ({ d, host }) => say`${host} is ${d.vip ? "a VIP host now" : "no longer a VIP host"}`,
  "admin.host.temporary": ({ host }) => say`${host} stays for good`,
  "admin.host.curl_insecure": ({ d, host }) => say`TLS check ${d.curl_insecure ? "skipped" : "back on"} for ${host}`,
  "admin.host.model_overrides": ({ host }) => say`Models of ${host} changed`,
  "admin.host.agents_version_override": ({ host }) => say`Agent rules version of ${host} changed`,
  "admin.host.agents_extra": ({ host }) => say`Own agent rules of ${host} changed`,
  "admin.host.secret_scope": ({ host }) => say`Secrets for ${host} changed`,
  "admin.host.insecure_enable": ({ d, host }) => say`Access opened for ${host}${minutes(d.window_minutes)}`,
  "admin.host.insecure_extend": ({ host }) => say`Access extended for ${host}`,
  "admin.host.insecure_disable": ({ host }) => say`Access closed for ${host}`,
  "admin.host.insecure_revoke": ({ host }) => say`Access withdrawn from ${host}`,
  "admin.insecure.domain_allow": ({ d }) => say`Access opened for every host in ${code(d.domain)}${minutes(d.window_minutes)}`,
  "admin.install_token.create": ({ host }) => say`Install command created for ${host}`,
  "install.v2.token.consume": () => say`Install command used`,
  "agents.host_override_missing": ({ host }) => say`Agent rules version chosen for ${host} is gone`,

  // Engines and models
  "admin.engine.state": ({ d, engine }) => say`${engine} switched ${d.enabled ? "on" : "off"}`,
  "admin.engine.destroy": ({ d, engine }) => say`Deleting ${engine} ${d.op === "request" ? "requested" : spaced(text(d.op)) || "updated"}`,
  "admin.model_defaults": ({ d, engine }) => say`Default model of ${engine} set to ${code(d.model)}`,
  "admin.model_policy": ({ d, engine }) => say`Only current models for ${engine} switched ${d.latest_only ? "on" : "off"}`,
  "admin.model_tiers": () => say`${link("Model tiers", "/settings#model-tiers")} changed`,
  "admin.rtk": ({ d, engine }) => say`Output filtering for ${engine} ${typeof d.enabled === "boolean" ? `switched ${d.enabled ? "on" : "off"}` : "changed"}`,
  "admin.session_housekeeping": ({ engine }) => say`Clean-up of old ${engine} sessions changed`,
  "admin.claude_auto_compact": () => say`${link("Claude auto-compact", "/engines#claude-auto-compact")} changed`,

  // Fleet settings
  "admin.prune_policy": ({ d }) => (Number(d.inactivity_window_days) > 0
    ? say`${link("Inactive hosts", "/settings#prune-policy")} are removed after ${text(d.inactivity_window_days)} days`
    : say`${link("Inactive hosts", "/settings#prune-policy")} are kept`),
  "admin.quota_mode": () => say`${link("Limits", "/limits")} of the fleet changed`,
  "admin.authorization_mode": ({ d }) => say`${link("Role checks", "/settings#authorization")} set to ${spaced(text(d.mode))}`,
  "admin.response_verbosity": ({ d }) => say`${link("Answer length", "/library/agent-rules")} set to ${spaced(text(d.level))}`,
  "admin.address_form": ({ d }) => say`${link("Form of address", "/library/agent-rules")} set to ${spaced(text(d.form))}`,
  "admin.agents_generation_mode": ({ d }) => say`${link("Agent rules", "/library/agent-rules")} set to ${spaced(text(d.mode))}`,
  "admin.theme": ({ d }) => say`Default look set to ${spaced(text(d.theme))}`,
  "admin.api.surface_backend": ({ d }) => say`${link(`${SURFACES[text(d.surface)] ?? text(d.surface)} API`, "/api-keys")} is answered by ${engineLabel(text(d.backend))}`,
  "admin.api.surface_source": ({ d }) => say`${link(`${SURFACES[text(d.surface)] ?? text(d.surface)} API`, "/api-keys")} is answered by ${d.source === "upstream" ? "its provider" : "the fleet"}`,
  "admin.login_failed": () => say`Sign-in to the console failed`,
  "wrapper.rollout.changed": ({ d }) => say`${link("cxx release", "/settings#wrapper-rollout")} is ${spaced(text(d.status)) || "changed"}`,
  "wrapper.rollout.canary": ({ d, host }) => say`${host} ${d.enabled ? "gets" : "no longer gets"} new releases first`,

  // Browser
  "admin.browser.settings": ({ d }) => (typeof d.enabled === "boolean" ? say`${link("Browser", "/browser")} switched ${d.enabled ? "on" : "off"} for agents` : say`${link("Browser", "/browser")} settings changed`),
  "admin.browser.control": () => say`${link("Browser", "/browser")} controlled by hand`,
  "admin.browser.takeover": () => say`Browser tab taken over from an agent`,
  "admin.browser.takeover_released": () => say`Browser tab given back to the agent`,
  "admin.browser.task_closed": () => say`Browser task closed`,

  // Accounts
  "account.enrolled": ({ account }) => say`${account()} added`,
  "account.enrolled.web_login": ({ account }) => say`${account()} added`,
  "account.credentials.replaced": ({ account }) => say`${account()} signed in again`,
  "account.credentials.web_login": ({ account }) => say`${account()} signed in again`,
  "account.updated": ({ account }) => say`${account()} changed`,
  "account.policy.updated": ({ engine }) => say`Account rules of ${engine} changed`,
  "account.live_switch.updated": ({ d, engine }) => say`Moving running ${engine} sessions switched ${d.after ? "on" : "off"}`,
  "account.auto_drain.updated": ({ d, engine }) => say`Using up ${engine} accounts before a reset switched ${d.after ? "on" : "off"}`,
  "account.drain.auto_started": ({ account }) => say`${account()} is used up before its reset`,
  "accounts.banked_reset.used": ({ account }) => say`Banked reset used on ${account()}`,
  "provider_account.switched": ({ d, account }) => say`Moved from ${account("from_account_id")} to ${account(d.to_account_id ? "to_account_id" : "account_id")}`,
  "provider_account.switch_requested": ({ account }) => say`Move from ${account("from_account_id")} to ${account("to_account_id")} requested`,
  "provider_account.switch_withdrawn": ({ account }) => say`Move to ${account("to_account_id")} withdrawn`,
  "provider_account.switch_rolled_back": ({ account }) => say`Move to ${account("to_account_id")} undone`,
  "provider_account.switch_write_unfinished": ({ account }) => say`Move to ${account()} not finished`,
  "provider_account.switch_pause_started": () => say`Sessions paused for an account move`,
  "provider_account.switch_pause_finished": () => say`Sessions running again after an account move`,
  "provider_account.switch_pause_aborted": () => say`Pause for an account move given up`,
  "provider_account.move_blocked": ({ account }) => say`No other account for work on ${account()}`,
  "provider_account.state_changed": accountState,
  "provider_account.reserve_changed": ({ account }) => say`Reserve of ${account()} changed`,
  "provider_account.cvp_changed": ({ d, account }) => say`${account()} ${d.to ? "may use" : "may no longer use"} gated models`,
  "provider_account.login_started": ({ account }) => say`Sign-in started for ${account()}`,
  "provider_account.login_stored": ({ account }) => say`Sign-in finished for ${account()}`,
  "provider_account.login_failed": ({ account }) => say`Sign-in failed for ${account()}`,
  "provider_account.login_expired": ({ account }) => say`Sign-in ran out for ${account()}`,
  "provider_account.login_cancelled": ({ account }) => say`Sign-in cancelled for ${account()}`,
  "provider_account.login_rejected": ({ account }) => say`${account()} needs a new sign-in`,
  "provider_account.live_check_failed": ({ account }) => say`Check failed for ${account()}`,
  "provider_account.quota_exhausted": ({ account }) => say`${account()} reached its limit`,
  "provider_account.quota_exhaustion_cleared": ({ account }) => say`${account()} has capacity again`,
  "provider_account.quota_reset_early": ({ account }) => say`${account()} was reset early`,
  "provider_account.identity_unresolved": ({ engine }) => say`${engine} account could not be identified`,
  "provider_account.launch_fallback": ({ account }) => say`A start skipped ${account()}`,
  "provider_account.mythos_launch_refused": ({ d, account }) => say`${code(d.model)} refused on ${account()}`,
  "provider_account.refresh_spend": ({ account }) => say`Sign-in renewal of ${account()} updated`,
  "quota.policy.updated": ({ d, engine, account }) => say`Limits of ${d.account_id ? account() : engine} changed`,
  "quota.emulation.retry": () => say`A held message was sent again`,
  "auth.store": ({ engine }) => say`${engine} sign-in updated`,
  "auth.seed.v2.consume": ({ engine }) => say`${engine} sign-in uploaded with a one-time command`,
  "admin.auth.upload": ({ engine }) => say`${engine} sign-in uploaded`,

  // Agents and knowledge
  "messaging.runtime.suspended": () => say`${link("Messaging", "/agent-messaging")} paused`,
  "agent_message.late_result": () => say`A result came in late`,
  "resource_claim.resumed": () => say`Claims taken up again after a restart`,
  "git_registration.resumed": () => say`Git registrations taken up again after a restart`,
  "skill.generate": () => say`Skill drafted`,
  "skill.assist": () => say`Skill draft revised`,
};

const DONE: Record<string, string> = {
  create: "created", created: "created", update: "updated", updated: "updated", delete: "deleted", deleted: "deleted", store: "saved", write: "saved", append: "extended",
  toggle: "switched", done: "done", undone: "open again", archive: "archived", archived: "archived", unarchive: "restored", unarchived: "restored", restore: "restored",
  started: "started", failed: "failed", transient: "will be tried again", uncertain: "is unclear", deferred: "put off", candidate: "prepared", resumed: "resumed", changed: "changed",
};
const verb = (word: string | undefined): string => (word ? (DONE[word] ?? spaced(word)) : "changed");
const project = (d: Details): Part => (text(d.slug) ? link(text(d.slug), `/projects/${text(d.slug)}`) : "a project");
const PROJECT_THINGS: Record<string, string> = { todo: "Task", memory: "Note", changelog: "Changelog entry", file: "File", note: "Note", feedback: "Report", card: "Card" };

/** Families of actions that differ only in their object or verb. */
const FAMILIES: ReadonlyArray<readonly [RegExp, (match: RegExpExecArray, c: Context) => Part[]]> = [
  [/^(\w+)\.auth\.refresh\.(\w+)$/, ([, engine, step], { d, account }) => step === "accepted"
    ? say`Sign-in of ${d.account_id ? account() : engineLabel(engine!)} renewed`
    : say`Renewing the sign-in of ${d.account_id ? account() : engineLabel(engine!)} ${verb(step)}`],
  [/^auth\.(?:reverify_\w+|refresh_spend)$/, (_, { engine }) => say`${engine} sign-in renewed`],
  [/^(\w+)\.key\.(\w+)$/, ([, , step], { d }) => {
    const key: Part = link(text(d.name) || `#${text(d.key_id)}`, "/api-keys");
    return say`API key ${key} ${step === "toggle" ? `switched ${d.active ? "on" : "off"}` : verb(step)}`;
  }],
  [/^(\w+)\.model\.toggle$/, (_, { d }) => say`Model ${code(d.model)} switched ${d.enabled ? "on" : "off"}`],
  [/^admin\.(\w+)_settings$/, ([, engine]) => say`${SURFACES[engine!] ?? capital(engine!)} ${link("API settings", "/api-keys")} changed`],
  [/^(?:admin\.memory|shared_memory)\.(\w+)$/, ([, step], { d }) => say`Shared memory ${code(d.slug, "/library?type=memories")} ${verb(step)}`],
  [/^memory\.(\w+)$/, ([, step], { d }) => say`Host note ${code(d.id)} ${verb(step)}`],
  [/^project\.create$/, (_, { d }) => say`Project ${project(d)} created`],
  [/^project\.project\.(\w+)$/, ([, step], { d }) => say`Project ${project(d)} ${verb(step)}`],
  [/^project\.(\w+)\.(\w+)$/, ([, thing, step], { d }) => say`${PROJECT_THINGS[thing!] ?? capital(spaced(thing!))}${text(d.key) || text(d.todo_id) ? " " : ""}${text(d.key) ? code(d.key) : text(d.todo_id) ? `#${text(d.todo_id)}` : ""}${text(d.slug) ? " in " : ""}${text(d.slug) ? project(d) : ""} ${verb(step)}`],
];

function sentence(action: string, c: Context): Part[] {
  const fleet = SWITCHES[action];
  if (fleet) {
    const [name, href, field] = fleet;
    const value = field.startsWith("!") ? !c.d[field.slice(1)] : Boolean(c.d[field]);
    return say`${link(name, href)} switched ${value ? "on" : "off"}`;
  }
  const choice = HOST_CHOICES[action];
  if (choice) {
    const value = c.d[choice[1]];
    return value === null || value === undefined ? say`${choice[0]} on ${c.host}: like the fleet` : say`${choice[0]} on ${c.host} switched ${value ? "on" : "off"}`;
  }
  const known = SENTENCES[action];
  if (known) return known(c);
  for (const [pattern, words] of FAMILIES) {
    const match = pattern.exec(action);
    if (match) return words(match, c);
  }
  const words = action.split(".").filter((word) => word !== "admin");
  const step = words.length > 1 ? words.pop() : undefined;
  const name = text(c.d.slug) || text(c.d.name) || text(c.d.title);
  return say`${capital(spaced(words.join(" ")))}${name ? " " : ""}${name ? { text: name } : ""} ${verb(step)}`;
}

function shown(key: string, value: unknown): string {
  if (value === null || value === undefined || value === "") return "Not set";
  if (typeof value === "boolean") return value ? "On" : "Off";
  if (Array.isArray(value)) return value.length ? value.map((item) => (typeof item === "object" ? JSON.stringify(item) : engineLabel(String(item)))).join(", ") : "None";
  if (typeof value === "object") return JSON.stringify(value);
  return `${isEngine(String(value)) ? engineLabel(String(value)) : value}${key.endsWith("percent") && typeof value === "number" ? " %" : ""}`;
}
const isRecord = (value: unknown): value is Details => typeof value === "object" && value !== null && !Array.isArray(value);
const labelOf = (key: string): string => capital(spaced(key.replace(/_(percent|id|at|minutes|days)$/, (unit) => (unit === "_minutes" || unit === "_days" ? unit : ""))));

/** Values before and after, in the shapes the log knows: before/after, from/to, `previous` or `previous_x` beside `x`, a list of changes. */
function changesOf(d: Details, name: (key: string, value: unknown) => string, used: Set<string>): Change[] {
  const found: Change[] = [];
  const add = (key: string, before: unknown, after: unknown, label = labelOf(key)) => {
    if (JSON.stringify(before) !== JSON.stringify(after)) found.push({ label, before: name(key, before), after: name(key, after) });
  };
  if ("before" in d && "after" in d) {
    used.add("before").add("after");
    if (isRecord(d.before) || isRecord(d.after)) {
      const before = isRecord(d.before) ? d.before : {}; const after = isRecord(d.after) ? d.after : {};
      for (const key of new Set([...Object.keys(before), ...Object.keys(after)])) add(key, before[key], after[key]);
    } else add("value", d.before, d.after);
  }
  if ("from" in d && "to" in d) { used.add("from").add("to"); add("value", d.from, d.to); }
  if ("from_account_id" in d && "to_account_id" in d) { used.add("from_account_id").add("to_account_id"); add("account_id", d.from_account_id, d.to_account_id); }
  if ("previous" in d) {
    const key = ["engines", "backend", "source", "enabled"].find((candidate) => candidate in d);
    if (key) { used.add("previous").add(key); add(key, d.previous, d[key]); }
  }
  for (const key of Object.keys(d)) {
    const own = key.replace(/^previous_/, "");
    if (own !== key && own in d) { used.add(key).add(own); add(own, d[key], d[own]); }
  }
  if (Array.isArray(d.changes)) {
    used.add("changes");
    for (const change of d.changes) if (isRecord(change) && "from" in change && "to" in change) add("value", change.from, change.to, text(change.model) || text(change.field) || "Value");
  }
  return found;
}

/** Everything the console shows of one audit row. */
export function describe(row: AdminAuditLogRow, names: Names): Entry {
  const parsed = parseMaybe(row.details);
  const d: Details = isRecord(parsed) ? parsed : {};
  const hostId = text(row.host_id) || text(d.host_id);
  const known = hostId ? names.host(hostId) : undefined;
  const hostName = text(d.fqdn) || known || (hostId ? `Host #${hostId}` : "a host");
  const host: Part = { text: hostName, mono: hostName !== "a host", ...(known ? { href: `/hosts/${hostId}` } : {}) };
  const engineId = text(d.engine) || text(row.engine) || (isEngine(row.action.split(".")[0]!) ? row.action.split(".")[0]! : "");
  const engine: Part = engineId ? engineLabel(engineId) : "an engine";
  const accountName = (id: string): string => names.account(id) ?? `${engineId ? `${engineLabel(engineId)} ` : ""}account #${id}`;
  const account = (key = "account_id"): Part => {
    const id = text(d[key]);
    if (!id) return engineId ? `${/^[AEIOU]/.test(engineLabel(engineId)) ? "an" : "a"} ${engineLabel(engineId)} account` : "an account";
    const label = names.account(id);
    if (!label) return { text: accountName(id) };
    return { text: label, href: `/accounts${engineId ? `?engine=${engineId}` : ""}`, ...(isEngine(engineId) ? { engine: engineId } : {}) };
  };
  const parts = sentence(row.action, { d, host, engine, account });
  // "a host", "a Claude account" at the start; a real name keeps its spelling.
  const [first] = parts;
  if (typeof first === "string") parts[0] = capital(first);
  else if (first && first.text === "a host") parts[0] = { ...first, text: "A host" };
  // A row of one host always names it, also where the words are about something else.
  if (row.host_id !== null && row.host_id !== undefined && !plain(parts).includes(hostName)) parts.push(" on ", host);

  const used = new Set(["actor", "by", "actor_id", "fqdn", "host_id"]);
  const name = (key: string, value: unknown) => (/account_id$/.test(key) && text(value) ? accountName(text(value)) : shown(key, value));
  const changes = changesOf(d, name, used);
  const facts = Object.entries(d).filter(([key]) => !used.has(key)).map(([key, value]) => ({ label: labelOf(key), value: name(key, value), ...(typeof value === "object" && value !== null && !Array.isArray(value) ? { mono: true } : {}) }));
  return { parts, actor: text(d.actor) || text(d.by) || null, changes, facts };
}

/** What a group of actions (its first word) is called in the filter. A longer prefix from an old link stays as it is. */
const GROUPS: Record<string, string> = {
  admin: "Settings and host access", host: "Hosts", account: "Account rules", accounts: "Banked resets", provider_account: "Accounts at work", quota: "Limits", auth: "Sign-ins",
  install: "Install commands", agents: "Agent rules", agent_message: "Agent messages", messaging: "Messaging", resource_claim: "Claims", git_registration: "Git", memory: "Host notes",
  shared_memory: "Shared memory", skill: "Skills", project: "Projects", wrapper: "Releases", openai: "OpenAI API",
};
export function groupLabel(value: string): string {
  return GROUPS[value] ?? (isEngine(value) ? engineLabel(value) : value.includes(".") ? value : capital(spaced(value)));
}
