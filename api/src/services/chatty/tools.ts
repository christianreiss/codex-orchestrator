import { visibleHost } from '../internal-hosts.js';
import { hostPresenceViews } from '../host-presence.js';
import { hostEnginesList } from '../host-engine-policy.js';
import { z } from 'zod';
import { RESERVE_MAX_PERCENT } from '../account-selection.js';
import { forgetEnginePace } from '../quota-pace/cache.js';
import { define } from './tool-definition.js';
import { handoffTool } from './handoff-tools.js';
import { actorAccess, linksCheckTool } from './elements.js';
import { actionsCheckTool } from './actions.js';
import { workflowTools } from './workflow-tools.js';
import { retentionTools } from './retention-tools.js';
import { quotaTools } from './quota-tools.js';
import { supervisorTools } from './supervisor-tools.js';
import { agentSessionTools } from './agent-session-tools.js';
import { eq, like, desc, and } from 'drizzle-orm';
import type { RouteContext } from '../../routes/index.js';
import type { Capability } from '../../security/capabilities.js';
import { ConflictError, NotFoundError } from '../../http/errors.js';
import {
  hosts,
  skills,
  providerAccounts,
  coordProjects,
  adminUsers,
  logs,
  versions,
  sharedMemories,
  agentsDocuments,
  clientConfigDocuments,
  claudeArtifacts,
  coordProjectNotes,
  openaiApiKeys,
  agentWatchdogs,
} from '../../db/schema.js';
import { ProjectContentService } from '../project-content.js';
import { OpenAiKeyService } from '../openai-keys.js';
import { AgentTransfersService } from '../agent-transfers.js';
import { SkillsService } from '../skills.js';
import { ProjectsService } from '../projects.js';
import { ProviderAccountsService } from '../provider-accounts.js';
import { HostManagementService } from '../host-management.js';
import { makeAdminEventsWriter } from '../admin-events-writer.js';
import { listEngineStates, setFleetEngineEnabled, ENGINE_DISABLED_FLAGS } from '../engine-switch.js';
import { SettingsService } from '../settings.js';
import { SchedulesService } from '../schedules.js';
import { SharedMemoriesService } from '../shared-memories.js';
import { AgentsService } from '../agents.js';
import { ClientConfigService } from '../client-config.js';
import { ClaudeArtifactsService } from '../claude-artifacts.js';
import { AdminAuthService } from '../admin-auth.js';
import { AdminUsersService } from '../admin-users.js';
import { SecretsService } from '../secrets.js';
import { GitDirectorService } from '../git-director.js';
import { BoardService } from '../board/index.js';
import { boardActorFromAdmin } from '../board/principal.js';
import { WatchdogsService } from '../watchdogs.js';
import { ExternalClientsService } from '../external-clients/index.js';
import { engineSchema, modelSafe, signature, type ChattyActor } from './contracts.js';

export interface ToolContext extends RouteContext {
  actor: ChattyActor;
}
export interface ChattyTool {
  name: string;
  /** Human title ("Read host"); never shown as the raw name. Missing on hand-built test tools. */
  title?: string;
  description: string;
  capability: Capability;
  write: boolean;
  confirm: boolean;
  parameters: Record<string, unknown>;
  parse: (args: unknown) => Record<string, unknown>;
  snapshot?: (ctx: ToolContext, args: Record<string, unknown>) => Promise<unknown>;
  run: (ctx: ToolContext, args: Record<string, unknown>) => Promise<unknown>;
  href?: (args: Record<string, unknown>) => string;
}
const id = z.number().int().positive();
const slug = z.string().min(1).max(191);
const text = z.string().min(1).max(60000);
const query = z.string().max(200).default('');
const project = (c: ToolContext) => new ProjectsService(c.db);
const host = (c: ToolContext) =>
  new HostManagementService({
    db: c.db,
    env: c.env,
    keyring: c.keyring,
    events: makeAdminEventsWriter(c.db),
  });
const content = (c: ToolContext) => new ProjectContentService(c.db, project(c));
/**
 * The 1.0 card tools over the board (card #3), acting as the signed-in operator
 * on channel `chatty`. A confirmed change runs as one owner command keyed by
 * the Chatty action id.
 */
const board = (c: ToolContext) => {
  const service = new BoardService({ db: c.db });
  const user = service.ownerRuntime().state.snapshot().table('adminUsers').get(c.actor.userId);
  const caller = service.compat.adminCaller(
    boardActorFromAdmin({ id: c.actor.userId, name: user?.name ?? `Operator ${c.actor.userId}`, accessLevel: user?.accessLevel ?? 'viewer' }, 'chatty'),
  );
  return {
    read: async (slug: string) => {
      await service.ensureBoard(slug);
      return service.compat.adminBoard(slug, caller);
    },
    createCard: (args: Record<string, unknown>) => service.compat.createCard(args, caller),
    updateCard: (args: Record<string, unknown>) => service.compat.updateCard(args, caller),
    moveCard: (args: Record<string, unknown>) => service.compat.moveCard(args, caller),
    archiveCard: (args: Record<string, unknown>) => service.compat.archiveCard(args, caller),
  };
};
const account = (c: ToolContext) => new ProviderAccountsService(c.db, c.keyring);
const user = (c: ToolContext) =>
  new AdminUsersService(c.db, new AdminAuthService(c.db, c.env));
const hostSnapshot = async (c: ToolContext, a: { id: number }) =>
  modelSafe((await c.db.select().from(hosts).where(eq(hosts.id, a.id)).for('update'))[0] ?? null);
const skillSnapshot = async (c: ToolContext, a: { slug: string }) =>
  (await c.db.select().from(skills).where(eq(skills.slug, a.slug)).for('update'))[0] ?? null;
const projectSnapshot = async (c: ToolContext, a: { slug: string }) =>
  (await c.db.select().from(coordProjects).where(eq(coordProjects.slug, a.slug)).for('update'))[0] ?? null;
const accountSnapshot = async (c: ToolContext, a: { id: number }) =>
  modelSafe(
    (await c.db.select().from(providerAccounts).where(eq(providerAccounts.id, a.id)).for('update'))[0] ??
      null,
  );
const userSnapshot = async (c: ToolContext, a: { id: number }) =>
  modelSafe((await c.db.select().from(adminUsers).where(eq(adminUsers.id, a.id)).for('update'))[0] ?? null);

/**
 * Host rows for lists: per-host agent instructions (`agentsExtra`, up to 32 KiB
 * each) are reduced to their size so a 50-row search stays small. `host_read`
 * keeps the text for the one host asked about.
 */
export function hostListRow(row: object): Record<string, unknown> {
  const { agentsExtra, ...rest } = row as Record<string, unknown>;
  return typeof agentsExtra === 'string' && agentsExtra
    ? { ...rest, agentsExtraBytes: Buffer.byteLength(agentsExtra, 'utf8') }
    : rest;
}

async function configRead(c: ToolContext, engine: 'codex' | 'claude' | 'grok' | 'kimi') {
  const { content: _content, ...view } = await new ClientConfigService(c.db).adminFetch(engine);
  return modelSafe(view);
}
function mergeSettings(
  current: Record<string, unknown>,
  patch: Record<string, unknown>,
): Record<string, unknown> {
  const merged = { ...current };
  for (const [key, value] of Object.entries(patch)) {
    if (['__proto__', 'constructor', 'prototype'].includes(key))
      throw new ConflictError('Invalid settings key');
    const previous = merged[key];
    if (key === 'mcp_servers' && Array.isArray(value) && Array.isArray(previous)) {
      // Configuration reads hide credentials. Match named servers before patching
      // so editing their public fields cannot erase omitted env/header secrets.
      merged[key] = value.map((entry: unknown) => {
        if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return entry;
        const patchEntry = entry as Record<string, unknown>;
        const existing = previous.find((server) => server?.name === patchEntry.name);
        return existing ? mergeSettings(existing, patchEntry) : patchEntry;
      });
      continue;
    }
    merged[key] =
      value &&
      typeof value === 'object' &&
      !Array.isArray(value) &&
      previous &&
      typeof previous === 'object' &&
      !Array.isArray(previous)
        ? mergeSettings(previous as Record<string, unknown>, value as Record<string, unknown>)
        : value;
  }
  return merged;
}
export const HOSTS_SEARCH_DEFAULT_LIMIT = 25;
export const HOSTS_SEARCH_MAX_LIMIT = 100;

/**
 * The coordinator hands the model at most 16000 characters of a tool result and
 * replaces anything larger by a cut-off excerpt. A full host row is about 1.5
 * KiB, so a page is trimmed to this budget instead; `next_offset` then points
 * at the first host that did not fit and the note says so.
 */
const HOSTS_SEARCH_BUDGET = 14000;

/**
 * Filters, sorts, pages and annotates host rows. Pure so the filters, the
 * paging and the truncation note are testable without a database.
 */
export function searchHosts<T extends { id: number; fqdn: string; engines: string; secure: number }>(
  all: readonly T[],
  presenceOf: (row: T) => 'online' | 'offline',
  args: { engine?: string; online?: boolean; secure?: boolean; limit: number; offset: number },
  budget = HOSTS_SEARCH_BUDGET,
): Record<string, unknown> {
  const matches = all
    .filter((row) => !args.engine || (hostEnginesList(row.engines) as string[]).includes(args.engine))
    .filter((row) => args.secure === undefined || (row.secure === 1) === args.secure)
    .filter((row) => args.online === undefined || (presenceOf(row) === 'online') === args.online)
    .sort((x, y) => x.fqdn.localeCompare(y.fqdn) || x.id - y.id);
  const total = matches.length;
  const rows = matches
    .slice(args.offset, args.offset + args.limit)
    .map((row) => ({ ...hostListRow(row), presence: presenceOf(row) }));
  // Keep the whole result under the budget, always at least one row.
  let size = JSON.stringify(modelSafe(rows)).length + 600;
  let trimmed = false;
  while (rows.length > 1 && size > budget) {
    const dropped = rows.pop()!;
    size -= JSON.stringify(modelSafe(dropped)).length + 1;
    trimmed = true;
  }
  const end = args.offset + rows.length;
  const nextOffset = end < total ? end : null;
  const note =
    nextOffset !== null
      ? `INCOMPLETE: showing ${rows.length} of ${total} matching hosts (offsets ${args.offset}-${end - 1}${trimmed ? ', shortened to fit the result size' : ''}). ${total - end} more are not shown. Call hosts_search again with offset=${nextOffset} to continue; do not state a list as complete from this page alone.`
      : rows.length === 0 && total > 0
        ? `No hosts at offset ${args.offset}: there are only ${total} matching hosts.`
        : `COMPLETE: all ${total} matching hosts are listed.`;
  return { total, offset: args.offset, limit: args.limit, returned: rows.length, next_offset: nextOffset, note, hosts: rows };
}
/** Each entry invokes a named domain operation; no arbitrary HTTP, SQL or code. */
export function administrationTools(): ChattyTool[] {
  const tools: ChattyTool[] = [
    define(
      'hosts_search',
      'List registered hosts, optionally filtered, with paging. Filters (all optional, combined with AND): query (substring of the FQDN), engine (hosts with that engine assigned), online (true = connected now, false = offline), secure (true = secure hosts, false = insecure hosts). Rows carry a presence field (online/offline). The result states total (all matches; use limit 1 for a bare count), offset, limit, returned and next_offset (null when everything was returned). A page may hold fewer rows than limit; when next_offset is set the list is incomplete, so call again with offset=next_offset before answering a "which hosts" question. Resolve exact IDs before changes.',
      'hosts.read',
      {
        query,
        engine: engineSchema.optional(),
        online: z.boolean().optional(),
        secure: z.boolean().optional(),
        limit: z.number().int().min(1).max(HOSTS_SEARCH_MAX_LIMIT).default(HOSTS_SEARCH_DEFAULT_LIMIT),
        offset: z.number().int().min(0).default(0),
      },
      async (c, a) => {
        const rows = await c.db
          .select()
          .from(hosts)
          .where(and(a.query ? like(hosts.fqdn, `%${a.query}%`) : undefined, visibleHost));
        const presence = await hostPresenceViews(c.db, rows);
        return modelSafe(searchHosts(rows, (row) => presence.get(row.id)?.presence ?? 'offline', a));
      },
    ),
    define(
      'host_read',
      'Read a host configuration and current reported state.',
      'hosts.read',
      { id },
      async (c, a) => modelSafe(await host(c).requireById(a.id)),
    ),
    define(
      'host_delete',
      'Delete a registered host and revoke its managed access.',
      'hosts.security_transition',
      { id },
      async (c, a) => host(c).delete(a.id),
      { confirm: true, snapshot: hostSnapshot },
    ),
    define(
      'host_engines',
      'Set the engines assigned to an existing host.',
      'hosts.security_transition',
      { id, engines: z.array(engineSchema).min(1).max(engineSchema.options.length) },
      async (c, a) => modelSafe(await host(c).setEngines(a.id, a.engines)),
      { confirm: true, snapshot: hostSnapshot },
    ),
    define(
      'accounts_list',
      'List provider accounts, verification and quota metadata. No credentials.',
      'auth.read_metadata',
      {},
      async (c) => modelSafe(await account(c).list()),
    ),
    define(
      'account_read',
      'Read one provider account: verification, login health and quota windows. No credentials.',
      'auth.read_metadata',
      { id },
      async (c, a) => {
        // The list view carries login health and quota windows; the bare row does not.
        const row = (await account(c).list()).find((entry) => entry.id === a.id);
        if (!row || row.state === 'removing') throw new NotFoundError('Provider account not found');
        return modelSafe(row);
      },
      { title: 'Read account' },
    ),
    define(
      'account_update',
      'Rename, pause or enable a provider account, or set its quota reserve: the percent of its subscription kept for the operator\'s own use (0-50; the fleet stops that many points earlier).',
      'auth.manage',
      {
        id,
        label: z.string().min(1).max(191).optional(),
        state: z.enum(['enabled', 'paused']).optional(),
        reserve_percent: z.number().int().min(0).max(RESERVE_MAX_PERCENT).optional(),
      },
      async (c, a) => {
        const result = await account(c).update(a.id, { label: a.label, state: a.state, reserve_percent: a.reserve_percent });
        // The pace counts each account up to its own target; running scopes follow at the next policy pass.
        if (result.reserve_changed) forgetEnginePace(result.engine);
        return modelSafe(await account(c).get(a.id));
      },
      { confirm: true, snapshot: accountSnapshot, href: () => '/admin/accounts' },
    ),
    define(
      'account_remove',
      'Retire an account after its active leases drain.',
      'auth.manage',
      { id },
      async (c, a) => {
        await account(c).update(a.id, { state: 'removing' });
        return { status: 'removing', id: a.id };
      },
      { confirm: true, snapshot: accountSnapshot },
    ),
    define('engines_read', 'Read fleet engine master switches and effects.', 'settings.read', {}, async (c) =>
      listEngineStates(c.db),
    ),
    define(
      'engine_set',
      'Enable or suspend an engine fleet-wide; assignments and accounts are retained.',
      'settings.manage',
      { engine: engineSchema, enabled: z.boolean() },
      async (c, a) => setFleetEngineEnabled(c.db, a.engine, a.enabled, `admin:${c.actor.userId}`),
      {
        confirm: true,
        snapshot: async (c, a) =>
          (
            await c.db
              .select()
              .from(versions)
              .where(eq(versions.name, ENGINE_DISABLED_FLAGS[a.engine]))
              .for('update')
          )[0] ?? null,
        href: () => '/admin/settings',
      },
    ),
    define(
      'skills_search',
      'Find skills, including managed skills; use before authoring.',
      'content.read',
      { query },
      async (c, a) =>
        (await new SkillsService(c.db).list())
          .filter((s) =>
            `${s.slug} ${s.display_name} ${s.description}`.toLowerCase().includes(a.query.toLowerCase()),
          )
          .slice(0, 50)
          .map(({ manifest: _manifest, ...s }) => s),
    ),
    define(
      'skill_read',
      'Read the complete current skill manifest and ownership. Read skill-manager before authoring.',
      'content.read',
      { slug, offset: z.number().int().min(0).default(0) },
      async (c, a) => {
        const value = await new SkillsService(c.db).find(a.slug);
        if (!value) return null;
        const end = Math.min(value.manifest.length, a.offset + 8000);
        return {
          ...value,
          manifest: value.manifest.slice(a.offset, end),
          offset: a.offset,
          truncated: end < value.manifest.length,
          next_offset: end < value.manifest.length ? end : null,
        };
      },
    ),
    define(
      'skill_store',
      'Create or update a skill. Existing content must be read first; preserve its unrelated sections.',
      'content.manage',
      {
        slug,
        manifest: text,
        display_name: z.string().max(191).optional(),
        description: z.string().max(2000).optional(),
        engine: engineSchema.nullable().optional(),
        expected_sha256: z.string().length(64).nullable(),
      },
      async (c, a) => {
        const svc = new SkillsService(c.db);
        const current = await svc.find(a.slug);
        if ((current?.sha256 ?? null) !== a.expected_sha256)
          throw new ConflictError('Skill changed; read it again');
        const result = await svc.store(a);
        const saved = await svc.find(a.slug);
        if (saved?.sha256 !== result.sha256) throw new ConflictError('Skill receipt could not be verified');
        return { ...result, synchronization: 'Stored centrally; host synchronization is separate.' };
      },
      { snapshot: skillSnapshot, href: (a) => `/admin/library/skills/${encodeURIComponent(a.slug)}` },
    ),
    define(
      'skill_delete',
      'Delete an authored skill; managed content stays protected.',
      'content.manage',
      { slug },
      async (c, a) => new SkillsService(c.db).softDelete(a.slug),
      { confirm: true, snapshot: skillSnapshot },
    ),
    define('projects_list', 'List shared projects.', 'projects.read', {}, async (c) => project(c).list()),
    define(
      'project_read',
      'Read a project summary, metadata, notes and work board context.',
      'projects.read',
      { slug },
      async (c, a) => project(c).detail(a.slug),
    ),
    define(
      'project_create',
      'Create a shared project.',
      'projects.manage',
      { slug, about: z.record(z.string(), z.unknown()) },
      async (c, a) => project(c).create(a),
      { snapshot: projectSnapshot, href: (a) => `/admin/projects/${encodeURIComponent(a.slug)}` },
    ),
    define(
      'project_about',
      'Change project metadata: keys left out stay, a key sent as null is removed.',
      'projects.manage',
      { slug, about: z.record(z.string(), z.unknown()) },
      async (c, a) => project(c).updateAbout(a.slug, { about: a.about }),
      { snapshot: projectSnapshot, href: (a) => `/admin/projects/${encodeURIComponent(a.slug)}` },
    ),
    define(
      'project_roster',
      'Update the project roster text.',
      'projects.manage',
      { slug, roster_markdown: text },
      async (c, a) => project(c).updateRoster(a.slug, a),
      { snapshot: projectSnapshot },
    ),
    define(
      'project_archive',
      'Archive or unarchive a project.',
      'projects.manage',
      { slug, archived: z.boolean() },
      async (c, a) => project(c).setArchived(a.slug, a.archived),
      { confirm: true, snapshot: projectSnapshot },
    ),
    define(
      'project_delete',
      'Delete a project and its associated records.',
      'projects.manage',
      { slug },
      async (c, a) => project(c).deleteBySlug(a.slug),
      { confirm: true, snapshot: projectSnapshot },
    ),
    define(
      'shared_memory_search',
      'Search fleet knowledge; records are dated context, not live state.',
      'memory.read',
      { query },
      async (c, a) => new SharedMemoriesService(c.db).search(a),
    ),
    define(
      'shared_memory_read',
      'Read a complete memory using offset windows; preserve its digest across windows.',
      'memory.read',
      { slug, offset: z.number().int().min(0).default(0) },
      async (c, a) => new SharedMemoriesService(c.db).read({ ...a, max_chars: 8000 }),
    ),
    define(
      'agents_read',
      'Read the current served fleet instructions and available versions.',
      'content.read',
      { engine: engineSchema },
      async (c, a) => new AgentsService(c.db).adminFetch(a.engine),
    ),
    define(
      'config_read',
      'Read fleet-managed engine configuration.',
      'content.read',
      { engine: engineSchema },
      async (c, a) => configRead(c, a.engine),
    ),
    define(
      'claude_artifacts_list',
      'List Claude-only subagents, commands or output styles.',
      'content.read',
      { kind: z.enum(['subagent', 'command', 'output-style']) },
      async (c, a) => new ClaudeArtifactsService(c.db).list(a.kind),
    ),
    define('users_list', 'List administrative users and roles.', 'users.read', {}, async (c) =>
      user(c).list(),
    ),
    define(
      'user_update',
      'Update user metadata or access level. Only an owner may change an owner or grant the owner role; the last-owner invariants apply.',
      'users.manage',
      {
        id,
        name: z.string().max(255).optional(),
        access_level: z
          .enum(['owner', 'admin', 'fleet_operator', 'trusted_user', 'viewer', 'user'])
          .optional(),
        active: z.boolean().optional(),
      },
      async (c, a) => user(c).update(a.id, a, c.actor.userId),
      { confirm: true, snapshot: userSnapshot, href: () => '/admin/people' },
    ),
    define(
      'user_delete',
      'Delete an admin account. Only an owner may delete an owner; last-owner protection applies.',
      'users.manage',
      { id },
      async (c, a) => {
        await user(c).remove(a.id, c.actor.userId);
        return { deleted: true, id: a.id };
      },
      { confirm: true, snapshot: userSnapshot },
    ),
    define(
      'secrets_search',
      'Search credential metadata without revealing values.',
      'secrets.read_metadata',
      { query },
      async (c, a) => new SecretsService({ db: c.db, keyring: c.keyring }).search(a.query),
    ),
    define(
      'schedules_list',
      'Read existing scheduled work; Chatty cannot create or reactivate host work.',
      'agent_messaging.read',
      {},
      async (c) => new SchedulesService(c.db, c.keyring).list(),
    ),
    define(
      'schedule_read',
      'Read a schedule and its execution history.',
      'agent_messaging.read',
      { id: z.guid() },
      async (c, a) => new SchedulesService(c.db, c.keyring).get(a.id),
    ),
    define(
      'schedule_pause',
      'Pause an existing schedule at the supplied version.',
      'agent_messaging.manage',
      { id: z.guid(), version: id },
      async (c, a) =>
        new SchedulesService(c.db, c.keyring).update({ ...a, enabled: false }, `admin:${c.actor.userId}`),
      { snapshot: async (c, a) => new SchedulesService(c.db, c.keyring).get(a.id) },
    ),
    define(
      'schedule_delete',
      'Delete an existing schedule at the supplied version.',
      'agent_messaging.manage',
      { id: z.guid(), version: id },
      async (c, a) => new SchedulesService(c.db, c.keyring).remove(a, `admin:${c.actor.userId}`),
      { confirm: true, snapshot: async (c, a) => new SchedulesService(c.db, c.keyring).get(a.id) },
    ),
    define(
      'git_director_read',
      'Read clone registrations, tasks and merge leases.',
      'git_director.read',
      {},
      async (c) => new GitDirectorService({ db: c.db, settings: new SettingsService(c.db) }).adminClones(),
    ),
    define(
      'logs_read',
      'Read recent sanitized operational log entries by action prefix.',
      'audit.read',
      { query },
      async (c, a) =>
        modelSafe(
          await c.db
            .select({
              id: logs.id,
              action: logs.action,
              created_at: logs.createdAt,
              engine: logs.engine,
              host_id: logs.hostId,
            })
            .from(logs)
            .where(like(logs.action, `${a.query}%`))
            .orderBy(desc(logs.id))
            .limit(50),
        ),
    ),
    define(
      'settings_read',
      'Read selected non-secret fleet limits and quota settings.',
      'settings.read',
      {},
      async (c) => {
        const svc = new SettingsService(c.db);
        return Object.fromEntries(
          await Promise.all(
            [
              'quota_hard_fail',
              'quota_limit_percent',
              'quota_week_partition',
              'authorization_mode',
              'inactivity_window_days',
            ].map(async (key) => [key, await svc.getRaw(key)]),
          ),
        );
      },
    ),
  ];
  const toggles = [
    // VIP can make the host a System Spawn source: the same gate as registering one.
    ['vip', 'setVip', 'hosts.security_transition', true],
    ['roaming', 'setRoaming', 'hosts.manage', true],
    ['secure', 'setSecure', 'hosts.security_transition', true],
    ['curl_insecure', 'setCurlInsecure', 'hosts.manage', true],
    ['browser_access', 'setBrowserAccess', 'hosts.manage', true],
  ] as const;
  for (const [name, method, cap, confirm] of toggles)
    tools.push(
      define(
        `host_${name}`,
        `Set ${name} for one host.`,
        cap,
        { id, enabled: z.boolean() },
        async (c, a) => modelSafe(await host(c)[method](a.id, a.enabled)),
        { confirm, snapshot: hostSnapshot, href: (a) => `/admin/hosts/${a.id}` },
      ),
    );
  tools.push(
    define(
      'models_read',
      'Read enabled models and fleet defaults for an engine.',
      'settings.read',
      { engine: engineSchema },
      async (c, a) => configRead(c, a.engine),
    ),
    define(
      'config_store',
      'Patch fleet configuration and model defaults; omitted settings are preserved. Read first and supply its digest. Secret fields require the existing UI.',
      'content.manage',
      {
        engine: engineSchema,
        settings: z.record(z.string(), z.unknown()),
        expected_sha256: z.string().length(64).nullable(),
      },
      async (c, a) => {
        if (signature(modelSafe(a.settings)) !== signature(a.settings))
          throw new ConflictError('Use the configuration UI for credential fields.');
        const service = new ClientConfigService(c.db);
        const current = await service.adminFetch(a.engine);
        if ((current.sha256 ?? null) !== a.expected_sha256)
          throw new ConflictError('Configuration changed; read it again.');
        const result = await service.store(
          {
            settings: mergeSettings((current.settings ?? {}) as Record<string, unknown>, a.settings),
            sha256: a.expected_sha256,
          },
          null,
          a.engine,
        );
        return { saved: true, engine: a.engine, sha256: result.sha256 };
      },
      {
        confirm: true,
        snapshot: async (c, a) =>
          await c.db
            .select({
              id: clientConfigDocuments.id,
              sha256: clientConfigDocuments.sha256,
              updatedAt: clientConfigDocuments.updatedAt,
            })
            .from(clientConfigDocuments)
            .where(eq(clientConfigDocuments.engine, a.engine))
            .for('update'),
      },
    ),
    define(
      'agents_store',
      'Replace authored fleet instructions for one engine. Read first and preserve unrelated sections; managed feature text stays managed.',
      'content.manage',
      { engine: engineSchema, body: text },
      async (c, a) => new AgentsService(c.db).store(a.body, null, null, a.engine),
      {
        confirm: true,
        snapshot: async (c, a) =>
          c.db
            .select()
            .from(agentsDocuments)
            .where(eq(agentsDocuments.engine, a.engine))
            .orderBy(desc(agentsDocuments.id))
            .limit(1)
            .for('update'),
      },
    ),
    define(
      'shared_memory_store',
      'Create or replace a fleet memory with a complete preserved body and expected digest. Never replace from an excerpt.',
      'memory.write',
      {
        slug,
        content: text,
        title: z.string().max(255).optional(),
        expected_sha256: z.string().length(64).nullable(),
        tags: z.array(z.string().max(100)).max(20).optional(),
      },
      async (c, a) => {
        const row = (await c.db.select().from(sharedMemories).where(eq(sharedMemories.slug, a.slug)))[0];
        if ((row && !row.deletedAt ? row.contentSha256 : null) !== a.expected_sha256)
          throw new ConflictError('Memory changed; read the complete current body');
        return new SharedMemoriesService(c.db).write(a);
      },
      {
        snapshot: async (c, a) =>
          (
            await c.db.select().from(sharedMemories).where(eq(sharedMemories.slug, a.slug)).for('update')
          )[0] ?? null,
      },
    ),
    define(
      'shared_memory_delete',
      'Delete an entire obsolete fleet memory.',
      'memory.write',
      { slug },
      async (c, a) => new SharedMemoriesService(c.db).delete(a),
      {
        confirm: true,
        snapshot: async (c, a) =>
          (
            await c.db.select().from(sharedMemories).where(eq(sharedMemories.slug, a.slug)).for('update')
          )[0] ?? null,
      },
    ),
    define(
      'claude_artifact_read',
      'Read a Claude subagent, command or output style.',
      'content.read',
      { kind: z.enum(['subagent', 'command', 'output-style']), slug },
      async (c, a) => new ClaudeArtifactsService(c.db).requireBySlug(a.kind, a.slug),
    ),
    define(
      'claude_artifact_store',
      'Create or update a Claude-native artifact; does not start work.',
      'content.manage',
      { kind: z.enum(['subagent', 'command', 'output-style']), slug, body: text },
      async (c, a) => new ClaudeArtifactsService(c.db).store(a.kind, a),
      {
        snapshot: async (c, a) =>
          (
            await c.db
              .select()
              .from(claudeArtifacts)
              .where(and(eq(claudeArtifacts.kind, a.kind), eq(claudeArtifacts.slug, a.slug)))
              .for('update')
          )[0] ?? null,
      },
    ),
    define(
      'claude_artifact_delete',
      'Delete a Claude-native artifact.',
      'content.manage',
      { kind: z.enum(['subagent', 'command', 'output-style']), slug },
      async (c, a) => new ClaudeArtifactsService(c.db).softDelete(a.kind, a.slug),
      {
        confirm: true,
        snapshot: async (c, a) =>
          (
            await c.db
              .select()
              .from(claudeArtifacts)
              .where(and(eq(claudeArtifacts.kind, a.kind), eq(claudeArtifacts.slug, a.slug)))
              .for('update')
          )[0] ?? null,
      },
    ),
    define('project_notes', 'Read the notes of a shared project.', 'projects.read', { slug }, async (c, a) =>
      content(c).listNotes(a.slug),
    ),
    define(
      'project_note_store',
      'Create a note with id null, or update a note after reading its complete content.',
      'projects.manage',
      { slug, id: id.nullable(), header: z.string().min(1).max(255), body: text },
      async (c, a) => content(c).upsertNote(a.slug, a.id, a),
      {
        snapshot: async (c, a) => {
          await projectSnapshot(c, a);
          return a.id
            ? ((
                await c.db
                  .select()
                  .from(coordProjectNotes)
                  .where(eq(coordProjectNotes.id, a.id))
                  .for('update')
              )[0] ?? null)
            : null;
        },
      },
    ),
    define(
      'project_note_delete',
      'Delete a project note.',
      'projects.manage',
      { slug, id },
      async (c, a) => content(c).deleteNote(a.slug, a.id),
      {
        confirm: true,
        snapshot: async (c, a) =>
          (
            await c.db.select().from(coordProjectNotes).where(eq(coordProjectNotes.id, a.id)).for('update')
          )[0] ?? null,
      },
    ),
    define(
      'project_board_read',
      'Read the project board and cards.',
      'projects.read',
      { slug },
      async (c, a) => board(c).read(a.slug),
    ),
    define(
      'project_card_create',
      'Create a planning card; this does not dispatch work to an agent.',
      'projects.manage',
      {
        slug,
        title: z.string().min(1).max(255),
        detail: z.string().max(32000).optional(),
        column: slug.optional(),
      },
      async (c, a) => board(c).createCard(a),
      { snapshot: projectSnapshot },
    ),
    define(
      'project_card_update',
      'Edit a project planning card.',
      'projects.manage',
      {
        slug,
        card: slug,
        title: z.string().max(255).optional(),
        detail: z.string().max(32000).optional(),
        priority: z.number().int().optional(),
      },
      async (c, a) => board(c).updateCard(a),
      {
        snapshot: async (c, a) => {
          await projectSnapshot(c, a);
          return board(c).read(a.slug);
        },
      },
    ),
    define(
      'project_card_move',
      'Move a planning card to an existing column.',
      'projects.manage',
      { slug, card: slug, column: slug },
      async (c, a) => board(c).moveCard(a),
      {
        snapshot: async (c, a) => {
          await projectSnapshot(c, a);
          return board(c).read(a.slug);
        },
      },
    ),
    define(
      'project_card_archive',
      'Archive a planning card.',
      'projects.manage',
      { slug, card: slug },
      async (c, a) => board(c).archiveCard(a),
      {
        confirm: true,
        snapshot: async (c, a) => {
          await projectSnapshot(c, a);
          return board(c).read(a.slug);
        },
      },
    ),
    define(
      'project_files',
      'List project files and metadata; use the product UI for uploads.',
      'projects.read',
      { slug },
      async (c, a) => content(c).listFiles(a.slug),
    ),
    define('project_feedback', 'Read project feedback.', 'projects.read', { slug }, async (c, a) =>
      content(c).listFeedback(a.slug),
    ),
    define('watchdogs_list', 'Read bounded recovery watchdogs.', 'agent_messaging.read', {}, async (c) =>
      modelSafe(await new WatchdogsService(c.db, c.keyring).list()),
    ),
    define(
      'watchdog_disable',
      'Disable existing recovery; cannot enable or extend it.',
      'agent_messaging.manage',
      { id: z.guid(), version: id },
      async (c, a) => {
        await new WatchdogsService(c.db, c.keyring).finish(a, `admin:${c.actor.userId}`, true);
        return { disabled: true, id: a.id };
      },
      {
        snapshot: async (c, a) =>
          modelSafe(
            (await c.db.select().from(agentWatchdogs).where(eq(agentWatchdogs.id, a.id)).for('update'))[0] ??
              null,
          ),
      },
    ),
    define(
      'gateway_keys_list',
      'List gateway keys for a surface, independently of the engine serving that surface. No key values.',
      'auth.read_metadata',
      { surface: engineSchema },
      async (c, a) => new OpenAiKeyService(c).listByEngine(a.surface),
    ),
    define(
      'gateway_key_active',
      'Enable or suspend a gateway key by surface.',
      'keys.manage',
      { id, surface: engineSchema, active: z.boolean() },
      async (c, a) => modelSafe(await new OpenAiKeyService(c).setActive(a.id, a.active, a.surface)),
      {
        confirm: true,
        snapshot: async (c, a) =>
          modelSafe(
            (
              await c.db
                .select()
                .from(openaiApiKeys)
                .where(and(eq(openaiApiKeys.id, a.id), eq(openaiApiKeys.engine, a.surface)))
                .for('update')
            )[0] ?? null,
          ),
      },
    ),
    define(
      'gateway_key_delete',
      'Delete a gateway key and revoke access.',
      'keys.manage',
      { id, surface: engineSchema },
      async (c, a) => ({ deleted: await new OpenAiKeyService(c).delete(a.id, a.surface) }),
      {
        confirm: true,
        snapshot: async (c, a) =>
          modelSafe(
            (
              await c.db
                .select()
                .from(openaiApiKeys)
                .where(and(eq(openaiApiKeys.id, a.id), eq(openaiApiKeys.engine, a.surface)))
                .for('update')
            )[0] ?? null,
          ),
      },
    ),
    define(
      'transfers_list',
      'List current file-transfer metadata without downloading file content.',
      'transfers.read',
      {},
      async (c) =>
        new AgentTransfersService({
          db: c.db,
          settings: new SettingsService(c.db),
          dataRoot: c.env.DATA_ROOT ?? '/app/storage',
        }).list(),
    ),
    define(
      'external_clients_list',
      'List external clients (bots and bridges outside the fleet that use agent messaging): name, description, trust level, enabled, key prefix, agent address and last poll. Never returns a key.',
      'external_clients.read',
      {},
      async (c) => modelSafe(await new ExternalClientsService(c.db, c.env, c.keyring).list()),
    ),
    handoffTool(),
    linksCheckTool(),
    actionsCheckTool(actorAccess),
  );
  tools.push(...workflowTools(), ...retentionTools(), ...quotaTools(), ...supervisorTools(), ...agentSessionTools());
  return tools;
}

export function requireTool(tools: ChattyTool[], name: string) {
  const tool = tools.find((t) => t.name === name);
  if (!tool) throw new NotFoundError('Unknown or unavailable Chatty tool');
  return tool;
}

export function checkSnapshot(expected: unknown, actual: unknown) {
  if (signature(expected) !== signature(actual))
    throw new ConflictError('Target changed since preparation. Read it again and prepare a new action.');
}
