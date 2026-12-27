import { z } from 'zod';
import { and, eq } from 'drizzle-orm';
import { coordProjects, hosts } from '../../db/schema.js';
import { ownerRuntimeFor } from '../../control-plane/state/runtime.js';
import { roleHasCapability, type Capability } from '../../security/capabilities.js';
import { visibleHost } from '../internal-hosts.js';
import { SkillsService } from '../skills.js';
import { ClaudeArtifactsService } from '../claude-artifacts.js';
import { ProviderAccountsService } from '../provider-accounts.js';
import { loginInUse, loginUnchecked, windowNow, type AccountRow } from '../account-view.js';
import { ManualStore } from '../manual-articles.js';
import { SettingsService } from '../settings.js';
import { WorkflowsService } from '../workflows.js';
import { define } from './tool-definition.js';
import type { ChattyTool, ToolContext } from './tools.js';
import type { ActionElement } from './actions.js';

/**
 * Rich reply elements.
 *
 * The model names targets symbolically ({kind:'host', ref:'example.com'}); it never
 * supplies a URL or a label. This module checks each reference against a closed
 * route template set, confirms the entity exists and that the acting admin holds the
 * read capability, and only then builds a base-relative path and a server label.
 * Everything else is dropped and reported back so the answer cannot claim it.
 */

export const LINK_KINDS = [
  'host',
  'project',
  'skill',
  'subagent',
  'command',
  'output-style',
  'workflow',
  'workflow_run',
  'account',
  'manual',
  'page',
] as const;
export type LinkKind = (typeof LINK_KINDS)[number];
export const PROJECT_VIEWS = ['board', 'documents', 'reports', 'activity'] as const;

/** Base-relative console destinations (SvelteKit adds `/admin`). Keys are what the model may name. */
export const PAGE_TARGETS = {
  dashboard: { path: '/dashboard', label: 'Overview', capability: 'admin.read' },
  hosts: { path: '/hosts', label: 'Hosts', capability: 'hosts.read' },
  agents: { path: '/agents', label: 'Agents', capability: 'agent_portal.read' },
  projects: { path: '/projects', label: 'Projects', capability: 'projects.read' },
  questions: { path: '/project-questions', label: 'Questions', capability: 'projects.participate' },
  changelog: { path: '/project-changelog', label: 'Changelog', capability: 'projects.read' },
  plans: { path: '/plans', label: 'Plans', capability: 'plans.read' },
  messages: { path: '/agent-messaging', label: 'Messaging', capability: 'agent_messaging.read' },
  schedules: { path: '/schedules', label: 'Wake-ups', capability: 'agent_messaging.read' },
  'git-director': { path: '/git-director', label: 'Git merges', capability: 'git_director.read' },
  transfers: { path: '/transfers', label: 'Shared files', capability: 'transfers.read' },
  advisor: { path: '/advisor', label: 'Advisor', capability: 'admin.read' },
  connectors: { path: '/connectors', label: 'Connectors', capability: 'account.self_manage' },
  'external-clients': { path: '/external-clients', label: 'External clients', capability: 'external_clients.read' },
  workflows: { path: '/workflows', label: 'Workflows', capability: 'workflows.read' },
  'workflow-runs': { path: '/workflows/runs', label: 'Workflow runs', capability: 'workflows.read' },
  activity: { path: '/activity', label: 'Activity', capability: 'audit.read' },
  reports: { path: '/reports', label: 'Feedback', capability: 'feedback.read' },
  accounts: { path: '/accounts', label: 'Accounts', capability: 'auth.read_metadata' },
  engines: { path: '/engines', label: 'Engines', capability: 'settings.read' },
  'engine-state': { path: '/engines#engine-state', label: 'Engine switches', capability: 'settings.read' },
  limits: { path: '/limits', label: 'Usage limits', capability: 'settings.read' },
  'quota-enforcement': { path: '/limits#quota-enforcement', label: 'Action at the limit', capability: 'settings.read' },
  library: { path: '/library', label: 'Library', capability: 'content.read' },
  'agent-rules': { path: '/library/agent-rules', label: 'Agent rules', capability: 'content.read' },
  memories: { path: '/library?type=memories', label: 'Memories', capability: 'memory.read' },
  people: { path: '/people', label: 'People', capability: 'users.read' },
  'api-keys': { path: '/api-keys', label: 'API keys', capability: 'auth.read_metadata' },
  secrets: { path: '/secrets', label: 'Secrets', capability: 'secrets.read_metadata' },
  settings: { path: '/settings', label: 'Settings', capability: 'settings.read' },
  chatty: { path: '/settings#chatty', label: 'Chatty settings', capability: 'settings.read' },
  'host-settings': { path: '/settings#hosts', label: 'Host settings', capability: 'settings.read' },
  retention: { path: '/settings#retention', label: 'Retention', capability: 'settings.read' },
  supervisor: { path: '/settings#agent-supervisor', label: 'Agent supervisor', capability: 'settings.read' },
  manual: { path: '/manual', label: 'Manual', capability: 'admin.read' },
  account: { path: '/account', label: 'Account', capability: 'account.self_manage' },
} as const satisfies Record<string, { path: string; label: string; capability: Capability }>;
export type PageTarget = keyof typeof PAGE_TARGETS;

const ref = z.string().trim().min(1).max(191);
/** One element as the model may write it. Strict: no href, label, url or extra field is accepted. */
export const elementRequestSchema = z.discriminatedUnion('type', [
  z
    .object({
      type: z.literal('link'),
      kind: z.enum(LINK_KINDS),
      ref,
      view: z.enum(PROJECT_VIEWS).optional(),
    })
    .strict(),
  z.object({ type: z.literal('suggestion'), text: z.string().trim().min(1).max(160) }).strict(),
  // A live entity card; every field is read and built on the server (resolveCard).
  z.object({ type: z.literal('card'), kind: z.enum(['host', 'account', 'workflow_run']), ref }).strict(),
  // Only the shape is checked here; actions.ts validates the ID and parameters against its registry.
  z
    .object({ type: z.literal('action'), action: z.string().min(1).max(64), params: z.record(z.string(), z.unknown()).optional() })
    .strict(),
]);
export type ElementRequest = z.infer<typeof elementRequestSchema>;
export const MAX_ELEMENTS = 8;
const MAX_LINKS = 6;
const MAX_SUGGESTIONS = 4;
const MAX_ACTION_ELEMENTS = 3;
const MAX_CARDS = 3;

export const CARD_KINDS = ['host', 'account', 'workflow_run'] as const;
export type CardKind = (typeof CARD_KINDS)[number];
export type CardTone = 'success' | 'warning' | 'danger' | 'neutral';
/** A rendered entity card: a closed set of labelled values, never a raw row. */
export interface EntityCard {
  type: 'card';
  kind: CardKind;
  /** "Host", "Account · Claude", "Workflow run". */
  kicker: string;
  title: string;
  status: { label: string; tone: CardTone } | null;
  /** When the shown state was last reported, with what that time means ("Last contact"). */
  updated: { label: string; at: string } | null;
  /** `at`: the value is a point in time; the console shows it in the viewer's zone (value stays the ISO text). */
  fields: Array<{ label: string; value: string; tone?: CardTone; at?: string }>;
  meters: Array<{ label: string; percent: number; resets_at: string | null }>;
  path: string;
  link_label: string;
}
/** What a card lookup reads; resolveCard cleans and bounds every value before it leaves the server. */
export type CardData = Omit<EntityCard, 'type' | 'kind'>;

export type ChattyElement =
  | { type: 'link'; kind: LinkKind; label: string; path: string }
  | { type: 'suggestion'; text: string }
  | EntityCard
  | ActionElement;
export interface RejectedElement {
  index: number;
  kind?: string;
  ref?: string;
  action?: string;
  reason: 'invalid' | 'unavailable' | 'limit';
  detail?: string;
}

/**
 * Turns a model action request into a verified, signed element (actions.ts). Without
 * one, every action element is refused: callers that cannot bind a proposal to an
 * admin session must not render action buttons.
 */
export type ActionElementResolver = (
  request: { action: string; params: Record<string, unknown> },
) => Promise<{ ok: true; element: ActionElement } | { ok: false; detail: string }>;

/** Entity lookups; database-backed in production, injected in tests. */
export interface ElementLookups {
  host(ref: string): Promise<{ id: number; fqdn: string } | null>;
  project(slug: string): Promise<{ slug: string } | null>;
  skill(slug: string): Promise<{ slug: string } | null>;
  artifact(kind: 'subagent' | 'command' | 'output-style', slug: string): Promise<{ slug: string } | null>;
  workflow(ref: string): Promise<{ slug: string; title: string } | null>;
  workflowRun(id: string): Promise<{ id: string } | null>;
  account(id: number): Promise<{ id: number; label: string } | null>;
  manual(slug: string): Promise<{ slug: string; title: string } | null>;
  /** Live card data; without it every card request is refused. */
  card?(kind: CardKind, ref: string): Promise<CardData | null>;
}

const CARD_CAPABILITY: Record<CardKind, Capability> = {
  host: 'hosts.read',
  account: 'auth.read_metadata',
  workflow_run: 'workflows.read',
};
const TONES: readonly CardTone[] = ['success', 'warning', 'danger', 'neutral'];
const tone = (value: unknown): CardTone => (TONES.includes(value as CardTone) ? (value as CardTone) : 'neutral');
const isoTime = (value: unknown): string | null => {
  if (typeof value !== 'string' || !value) return null;
  const at = Date.parse(value);
  return Number.isFinite(at) ? new Date(at).toISOString() : null;
};
const CARD_REF: Record<CardKind, RegExp> = {
  host: /^(?:\d{1,15}|[A-Za-z0-9][A-Za-z0-9.-]{0,252})$/,
  account: /^\d{1,15}$/,
  workflow_run: /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
};

/** Checks the capability, reads live data and bounds every value: labels are plain one-line text, percents 0-100. */
async function resolveCard(
  item: { kind: CardKind; ref: string },
  lookups: ElementLookups,
  can: (capability: Capability) => boolean,
): Promise<EntityCard | null> {
  if (!can(CARD_CAPABILITY[item.kind]) || !lookups.card || !CARD_REF[item.kind].test(item.ref)) return null;
  const data = await lookups.card(item.kind, item.ref);
  if (!data || !safePath(data.path)) return null;
  const title = cleanLabel(String(data.title ?? ''), 80);
  if (!title) return null;
  const updatedAt = data.updated ? isoTime(data.updated.at) : null;
  return {
    type: 'card',
    kind: item.kind,
    kicker: cleanLabel(String(data.kicker ?? ''), 40),
    title,
    status: data.status && cleanLabel(String(data.status.label ?? ''), 40) ? { label: cleanLabel(String(data.status.label), 40), tone: tone(data.status.tone) } : null,
    updated: data.updated && updatedAt ? { label: cleanLabel(String(data.updated.label ?? ''), 30) || 'Updated', at: updatedAt } : null,
    fields: (Array.isArray(data.fields) ? data.fields : [])
      .map((f) => {
        const at = f?.at ? isoTime(f.at) : null;
        return { label: cleanLabel(String(f?.label ?? ''), 30), value: at ?? cleanLabel(String(f?.value ?? ''), 80), ...(f?.tone ? { tone: tone(f.tone) } : {}), ...(at ? { at } : {}) };
      })
      .filter((f) => f.label && f.value)
      .slice(0, 6),
    meters: (Array.isArray(data.meters) ? data.meters : [])
      .filter((m) => typeof m?.percent === 'number' && Number.isFinite(m.percent))
      .map((m) => ({ label: cleanLabel(String(m.label ?? ''), 20), percent: Math.min(100, Math.max(0, Math.round(m.percent))), resets_at: isoTime(m.resets_at) }))
      .filter((m) => m.label)
      .slice(0, 3),
    path: data.path,
    link_label: cleanLabel(String(data.link_label ?? ''), 48) || 'Open',
  };
}

const CAPABILITY: Record<Exclude<LinkKind, 'page'>, Capability> = {
  host: 'hosts.read',
  project: 'projects.read',
  skill: 'content.read',
  subagent: 'content.read',
  command: 'content.read',
  'output-style': 'content.read',
  workflow: 'workflows.read',
  workflow_run: 'workflows.read',
  account: 'auth.read_metadata',
  manual: 'admin.read',
};
const ARTIFACT_LABEL = { subagent: 'subagent', command: 'command', 'output-style': 'reply style' } as const;
const ARTIFACT_PATH = { subagent: 'subagents', command: 'commands', 'output-style': 'output-styles' } as const;
const VIEW_LABEL = { board: 'board', documents: 'documents', reports: 'reports', activity: 'activity' } as const;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SLUG = /^[A-Za-z0-9][A-Za-z0-9._-]{0,190}$/;
const MANUAL_SLUG = /^[a-z0-9][a-z0-9-]{0,63}$/;


/** Control, zero-width and bidirectional formatting characters that could disguise a label. */
const hidden = (code: number) =>
  code <= 0x1f ||
  (code >= 0x7f && code <= 0x9f) ||
  (code >= 0x200b && code <= 0x200f) ||
  (code >= 0x202a && code <= 0x202e) ||
  (code >= 0x2066 && code <= 0x2069) ||
  code === 0xfeff;

/** Plain text, one line, no control or bidirectional override characters, bounded. */
export function cleanLabel(value: string, max = 60) {
  const text = Array.from(value, (char) => (hidden(char.codePointAt(0)!) ? ' ' : char))
    .join('')
    .replace(/\s+/g, ' ')
    .trim();
  return text.length > max ? `${text.slice(0, max - 1).trimEnd()}…` : text;
}

/** Final gate: only base-relative paths built from the templates above can leave this module. */
const ALLOWED_PATH =
  /^\/(?:dashboard|hosts|agents|projects|project-questions|project-changelog|plans|agent-messaging|schedules|git-director|transfers|advisor|connectors|external-clients|workflows|activity|reports|accounts|engines|limits|library|people|api-keys|secrets|settings|manual|account)(?:\/[A-Za-z0-9._~%-]+)*(?:\?type=[a-z-]+)?(?:#[a-z-]+)?$/;
export function safePath(path: string) {
  return ALLOWED_PATH.test(path) && !path.includes('//') && !/(^|\/)\.\.?(\/|$|\?|#)/.test(path);
}

async function resolveLink(
  item: Extract<ElementRequest, { type: 'link' }>,
  lookups: ElementLookups,
  can: (capability: Capability) => boolean,
): Promise<{ label: string; path: string } | null> {
  if (item.kind === 'page') {
    const page = PAGE_TARGETS[item.ref as PageTarget];
    if (!Object.hasOwn(PAGE_TARGETS, item.ref) || !page || !can(page.capability)) return null;
    return { label: `Open ${page.label}`, path: page.path };
  }
  if (!can(CAPABILITY[item.kind])) return null;
  if (item.view && item.kind !== 'project') return null;
  switch (item.kind) {
    case 'host': {
      const host = await lookups.host(item.ref);
      return host && Number.isSafeInteger(host.id) && host.id > 0
        ? { label: `Open host ${cleanLabel(host.fqdn, 48)}`, path: `/hosts/${host.id}` }
        : null;
    }
    case 'project': {
      const project = SLUG.test(item.ref) ? await lookups.project(item.ref) : null;
      if (!project) return null;
      const name = cleanLabel(project.slug, 40);
      return item.view
        ? { label: `Open the ${VIEW_LABEL[item.view]} of project ${name}`, path: `/projects/${encodeURIComponent(project.slug)}/${item.view}` }
        : { label: `Open project ${name}`, path: `/projects/${encodeURIComponent(project.slug)}` };
    }
    case 'skill': {
      const skill = SLUG.test(item.ref) ? await lookups.skill(item.ref) : null;
      return skill
        ? { label: `Open skill ${cleanLabel(skill.slug, 48)}`, path: `/library/skills/${encodeURIComponent(skill.slug)}` }
        : null;
    }
    case 'subagent':
    case 'command':
    case 'output-style': {
      const artifact = SLUG.test(item.ref) ? await lookups.artifact(item.kind, item.ref) : null;
      return artifact
        ? {
            label: `Open ${ARTIFACT_LABEL[item.kind]} ${cleanLabel(artifact.slug, 44)}`,
            path: `/library/${ARTIFACT_PATH[item.kind]}/${encodeURIComponent(artifact.slug)}`,
          }
        : null;
    }
    case 'workflow': {
      const workflow = SLUG.test(item.ref) ? await lookups.workflow(item.ref) : null;
      return workflow
        ? {
            label: `Open workflow ${cleanLabel(workflow.title || workflow.slug, 44)}`,
            path: `/workflows/definitions/${encodeURIComponent(workflow.slug)}`,
          }
        : null;
    }
    case 'workflow_run': {
      const run = UUID.test(item.ref) ? await lookups.workflowRun(item.ref) : null;
      return run && UUID.test(run.id) ? { label: 'Open workflow run', path: `/workflows/runs/${run.id.toLowerCase()}` } : null;
    }
    case 'account': {
      // Accounts have no detail route; the button opens the list after the account is confirmed.
      const account = /^\d{1,15}$/.test(item.ref) ? await lookups.account(Number(item.ref)) : null;
      return account ? { label: `Open Accounts (${cleanLabel(account.label, 36)})`, path: '/accounts' } : null;
    }
    case 'manual': {
      const article = MANUAL_SLUG.test(item.ref) ? await lookups.manual(item.ref) : null;
      return article
        ? { label: `Help: ${cleanLabel(article.title, 52)}`, path: `/manual/${article.slug}` }
        : null;
    }
  }
}

/**
 * Turns model-written element requests into renderable elements. Never throws for
 * model input: every invalid, unknown, forbidden or surplus entry becomes a rejection.
 */
export async function resolveElements(
  raw: readonly unknown[],
  can: (capability: Capability) => boolean,
  lookups: ElementLookups,
  resolveAction?: ActionElementResolver,
): Promise<{ elements: ChattyElement[]; rejected: RejectedElement[] }> {
  const elements: ChattyElement[] = [];
  const rejected: RejectedElement[] = [];
  const seen = new Set<string>();
  let links = 0;
  let suggestions = 0;
  let actions = 0;
  let cards = 0;
  for (const [index, value] of raw.slice(0, MAX_ELEMENTS).entries()) {
    const parsed = elementRequestSchema.safeParse(value);
    if (!parsed.success) {
      rejected.push({ index, reason: 'invalid' });
      continue;
    }
    const item = parsed.data;
    if (item.type === 'suggestion') {
      const text = cleanLabel(item.text, 160);
      if (!text || seen.has(`s:${text}`)) continue;
      if (suggestions >= MAX_SUGGESTIONS) {
        rejected.push({ index, reason: 'limit' });
        continue;
      }
      seen.add(`s:${text}`);
      suggestions++;
      elements.push({ type: 'suggestion', text });
      continue;
    }
    if (item.type === 'action') {
      const action = cleanLabel(item.action, 64);
      let outcome: Awaited<ReturnType<ActionElementResolver>> = { ok: false, detail: 'Action buttons are unavailable here.' };
      try {
        if (resolveAction) outcome = await resolveAction({ action: item.action, params: item.params ?? {} });
      } catch {
        outcome = { ok: false, detail: 'The action could not be verified.' };
      }
      if (!outcome.ok) {
        rejected.push({ index, action, reason: 'unavailable', detail: cleanLabel(outcome.detail, 160) });
        continue;
      }
      const key = `a:${outcome.element.action}:${JSON.stringify(outcome.element.params)}`;
      if (seen.has(key)) continue;
      if (actions >= MAX_ACTION_ELEMENTS) {
        rejected.push({ index, action, reason: 'limit' });
        continue;
      }
      seen.add(key);
      actions++;
      elements.push(outcome.element);
      continue;
    }
    if (item.type === 'card') {
      let card: EntityCard | null = null;
      try {
        card = await resolveCard(item, lookups, can);
      } catch {
        card = null;
      }
      if (!card) {
        rejected.push({ index, kind: item.kind, ref: cleanLabel(item.ref, 80), reason: 'unavailable' });
        continue;
      }
      if (seen.has(`c:${card.path}`)) continue;
      if (cards >= MAX_CARDS) {
        rejected.push({ index, kind: item.kind, ref: cleanLabel(item.ref, 80), reason: 'limit' });
        continue;
      }
      seen.add(`c:${card.path}`);
      cards++;
      elements.push(card);
      continue;
    }
    let link: { label: string; path: string } | null = null;
    try {
      link = await resolveLink(item, lookups, can);
    } catch {
      link = null;
    }
    if (!link || !safePath(link.path) || !link.label) {
      rejected.push({ index, kind: item.kind, ref: cleanLabel(item.ref, 80), reason: 'unavailable' });
      continue;
    }
    if (seen.has(`l:${link.path}`)) continue;
    if (links >= MAX_LINKS) {
      rejected.push({ index, kind: item.kind, ref: cleanLabel(item.ref, 80), reason: 'limit' });
      continue;
    }
    seen.add(`l:${link.path}`);
    links++;
    elements.push({ type: 'link', kind: item.kind, label: link.label, path: link.path });
  }
  for (let index = MAX_ELEMENTS; index < raw.length; index++) rejected.push({ index, reason: 'limit' });
  return { elements, rejected };
}

const nullOnMissing = async <T>(fn: () => Promise<T>) => {
  try {
    return await fn();
  } catch {
    return null;
  }
};

/** Production lookups; every read hides internal hosts and soft-deleted content. */
export function databaseLookups(c: ToolContext, manual = new ManualStore(c.env.STATIC_ROOT)): ElementLookups {
  return {
    async host(value) {
      const where = /^\d{1,15}$/.test(value) ? eq(hosts.id, Number(value)) : eq(hosts.fqdn, value);
      const row = (
        await c.db.select({ id: hosts.id, fqdn: hosts.fqdn }).from(hosts).where(and(where, visibleHost)).limit(1)
      )[0];
      return row ? { id: row.id, fqdn: row.fqdn } : null;
    },
    async project(slug) {
      const row = (
        await c.db.select({ slug: coordProjects.slug }).from(coordProjects).where(eq(coordProjects.slug, slug)).limit(1)
      )[0];
      return row ?? null;
    },
    async skill(slug) {
      const skill = await new SkillsService(c.db).find(slug);
      return skill && !skill.deleted_at ? { slug: skill.slug } : null;
    },
    async artifact(kind, slug) {
      return nullOnMissing(async () => {
        const artifact = await new ClaudeArtifactsService(c.db).requireBySlug(kind, slug);
        return (artifact as { deleted_at?: string | null }).deleted_at ? null : { slug: artifact.slug };
      });
    },
    async workflow(value) {
      return nullOnMissing(async () => {
        const workflow = await workflowService(c).get(value);
        return { slug: workflow.slug, title: String(workflow.title ?? '') };
      });
    },
    async workflowRun(id) {
      return nullOnMissing(async () => {
        await workflowService(c).runGet(id, { limit: 1 });
        return { id };
      });
    },
    async account(id) {
      return nullOnMissing(async () => {
        const account = await new ProviderAccountsService(c.db, c.keyring).get(id);
        return account.state === 'removing' ? null : { id: account.id, label: account.label };
      });
    },
    async manual(slug) {
      const article = manual.article(slug);
      return article ? { slug: article.slug, title: article.meta.title || article.slug } : null;
    },
    async card(kind, value) {
      return nullOnMissing(() => (kind === 'host' ? hostCard(c, value) : kind === 'account' ? accountCard(c, Number(value)) : workflowRunCard(c, value)));
    },
  };
}

const ENGINE_NAMES: Record<string, string> = { codex: 'Codex', claude: 'Claude', grok: 'Grok', kimi: 'Kimi Code' };
const engineNames = (raw: string | null | undefined) =>
  (raw ?? '').split(',').map((e) => e.trim()).filter(Boolean).map((e) => ENGINE_NAMES[e] ?? e).join(' · ');

async function hostCard(c: ToolContext, value: string): Promise<CardData | null> {
  const where = /^\d{1,15}$/.test(value) ? eq(hosts.id, Number(value)) : eq(hosts.fqdn, value);
  const row = (await c.db.select().from(hosts).where(and(where, visibleHost)).limit(1))[0];
  if (!row) return null;
  const fields: CardData['fields'] = [{ label: 'Engines', value: engineNames(row.engines) || 'None' }];
  if (row.wrapperVersion) fields.push({ label: 'Version', value: `cxx ${row.wrapperVersion}` });
  fields.push({ label: 'Access', value: row.secure ? 'Secure host' : 'Needs temporary access', ...(row.secure ? {} : { tone: 'warning' as const }) });
  if (row.vip) fields.push({ label: 'VIP', value: 'Yes' });
  return {
    kicker: 'Host',
    title: row.fqdn,
    status: row.status === 'active' ? null : { label: row.status, tone: 'warning' },
    updated: row.lastContactAt ? { label: 'Last contact', at: row.lastContactAt } : null,
    fields,
    meters: [],
    path: `/hosts/${row.id}`,
    link_label: 'Open host',
  };
}

const LOGIN_STATUS: Record<string, { label: string; tone: CardTone }> = {
  ok: { label: 'Sign-in OK', tone: 'neutral' },
  unchecked: { label: 'Sign-in not checked', tone: 'warning' },
  in_use: { label: 'Sign-in in use', tone: 'neutral' },
  pending: { label: 'Sign-in not checked', tone: 'warning' },
  failed: { label: 'Sign-in failed', tone: 'danger' },
  rejected: { label: 'Sign-in needed', tone: 'danger' },
};
/**
 * An account card's status: the login in the console's words. Console `accountStatus`: an unchecked
 * login with sessions on it and a recent check reads "Sign-in in use"; a login that is not checked
 * (or not verified yet) warns only when its access token expired and the server's renewal of it failed
 * (`loginUnchecked`, 2026-12-15); a planned renewal reads neutral.
 */
export function accountCardStatus(row: AccountRow, now: number): { label: string; tone: CardTone } | null {
  if (row.state !== 'enabled') return { label: row.state === 'paused' ? 'Paused' : String(row.state), tone: 'neutral' };
  const health = row.login_health === 'unchecked' && loginInUse(row, now) ? 'in_use' : String(row.login_health);
  const status = LOGIN_STATUS[health] ?? null;
  if (status && (health === 'unchecked' || health === 'pending')) return { ...status, tone: loginUnchecked(row, now) ? 'warning' : 'neutral' };
  return status;
}

async function accountCard(c: ToolContext, id: number): Promise<CardData | null> {
  const row = (await new ProviderAccountsService(c.db, c.keyring).list()).find((a) => a.id === id);
  if (!row || row.state === 'removing') return null;
  const usage = (row.usage ?? {}) as Record<string, unknown>;
  const meter = (label: string, window: 'short' | 'long', percent: unknown, resets: unknown) => {
    // Grok has no such window here: a refusal must not give it a meter it never had.
    const { used, reset } = windowNow(row.engine === 'grok' ? { quota_exhausted: null } : (row as unknown as AccountRow), window, typeof percent === 'number' ? percent : null, typeof resets === 'string' ? resets : null, Date.now());
    return used === null ? [] : [{ label, percent: used, resets_at: reset }];
  };
  const status = accountCardStatus(row as unknown as AccountRow, Date.now());
  return {
    kicker: `Account · ${ENGINE_NAMES[row.engine] ?? row.engine}`,
    title: row.label,
    status,
    updated: typeof usage.fetched_at === 'string' ? { label: 'Usage read', at: usage.fetched_at } : null,
    fields: [],
    meters: [
      ...meter('5-hour', 'short', usage.short_used_percent, usage.short_resets_at),
      ...meter('Weekly', 'long', usage.weekly_used_percent, usage.weekly_resets_at),
    ],
    path: '/accounts',
    link_label: 'Open Accounts',
  };
}

const RUN_STATUS: Record<string, { label: string; tone: CardTone }> = {
  pending: { label: 'Pending', tone: 'neutral' },
  running: { label: 'Running', tone: 'neutral' },
  paused: { label: 'Paused', tone: 'warning' },
  blocked: { label: 'Blocked', tone: 'warning' },
  evaluating: { label: 'Evaluating', tone: 'neutral' },
  completed: { label: 'Completed', tone: 'success' },
};
const RUN_OUTCOME: Record<string, { label: string; tone: CardTone }> = {
  succeeded: { label: 'Succeeded', tone: 'success' },
  partial: { label: 'Partly succeeded', tone: 'warning' },
  failed: { label: 'Failed', tone: 'danger' },
  canceled: { label: 'Canceled', tone: 'neutral' },
  unknown: { label: 'Outcome unknown', tone: 'warning' },
};
async function workflowRunCard(c: ToolContext, id: string): Promise<CardData | null> {
  const run = (await workflowService(c).runGet(id, { limit: 1 })) as Record<string, unknown>;
  const status = RUN_STATUS[String(run.status)] ?? null;
  const outcome = run.outcome ? RUN_OUTCOME[String(run.outcome)] : undefined;
  // The definition's title, not its internal ID.
  const workflow = await nullOnMissing(async () => {
    const definition = await workflowService(c).get(String(run.workflow_id));
    return String(definition.title || definition.slug || '');
  });
  return {
    kicker: 'Workflow run',
    title: String(run.title || 'Workflow run'),
    status: outcome ?? status,
    updated: typeof run.updated_at === 'string' ? { label: 'Updated', at: run.updated_at } : null,
    fields: [
      // A run usually carries its workflow's title; the field only adds something when they differ.
      ...(workflow && workflow !== String(run.title || '') ? [{ label: 'Workflow', value: workflow }] : []),
      ...(outcome && status ? [{ label: 'Status', value: status.label }] : []),
      typeof run.started_at === 'string' ? { label: 'Started', value: run.started_at, at: run.started_at } : { label: 'Started', value: 'Not yet' },
    ],
    meters: [],
    path: `/workflows/runs/${id.toLowerCase()}`,
    link_label: 'Open run',
  };
}
const workflowService = (c: ToolContext) =>
  new WorkflowsService({
    db: c.db,
    settings: new SettingsService(c.db),
    keyring: c.keyring,
    publicBaseUrl: c.env.PUBLIC_BASE_URL,
  });

export const capabilityChecker = (accessLevel: string) => (capability: Capability) =>
  roleHasCapability(accessLevel, capability);

/** The acting admin's current role; an unknown or inactive account holds nothing. */
export async function actorAccess(c: ToolContext) {
  const owner = ownerRuntimeFor(c.db);
  const user = owner.state.snapshot().table('adminUsers').get(c.actor.userId);
  return user?.active ? capabilityChecker(user.accessLevel) : () => false;
}

const linkRequest = z
  .object({ kind: z.enum(LINK_KINDS), ref, view: z.enum(PROJECT_VIEWS).optional() })
  .strict();
const cardRequest = z.object({ kind: z.enum(CARD_KINDS), ref }).strict();

/**
 * Read-only check the model uses before promising a button: the same resolver the
 * answer goes through, so a link reported available here is one the reply can carry.
 */
export function linksCheckTool(
  access: (c: ToolContext) => Promise<(capability: Capability) => boolean> = actorAccess,
  lookups: (c: ToolContext) => ElementLookups = databaseLookups,
): ChattyTool {
  return define(
    'ui_links_check',
    `Check console links and entity cards for an answer. Links: host (FQDN or ID), project (slug, optional view), skill, subagent, command, output-style, workflow (slug), workflow_run (UUID), account (ID), manual (help article slug) or page (named console page). Cards: host (FQDN or ID), account (ID) or workflow_run (UUID). Returns which references can be attached. Attach them as answer elements; never write URLs. Page names: ${Object.keys(PAGE_TARGETS).join(', ')}.`,
    'chatty.use',
    {
      links: z.array(linkRequest).max(MAX_ELEMENTS).default([]),
      cards: z.array(cardRequest).max(MAX_CARDS).default([]),
    },
    async (c, a) => {
      const can = await access(c);
      const source = lookups(c);
      const results = [];
      for (const link of a.links) {
        const { elements } = await resolveElements([{ type: 'link', ...link }], can, source);
        const element = elements[0];
        results.push(
          element?.type === 'link'
            ? { ...link, available: true, label: element.label }
            : { ...link, available: false },
        );
      }
      const cards = [];
      for (const card of a.cards) {
        const { elements } = await resolveElements([{ type: 'card', ...card }], can, source);
        cards.push({ ...card, available: elements[0]?.type === 'card' });
      }
      return {
        links: results,
        ...(a.cards.length ? { cards } : {}),
        instruction:
          'Only available links and cards can be attached. Do not mention a button or card for an unavailable reference.',
      };
    },
    { title: 'Check console links' },
  );
}
