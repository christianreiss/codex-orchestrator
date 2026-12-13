import {persistAuditLog} from './audit-log.js';
import { currentNativePrincipal, type NativePrincipal } from '../control-plane/state/native-principal.js';
import { ownedNativeSession } from '../control-plane/state/messaging.js';
import { nativeClaimAttachment } from '../control-plane/state/resource-claims.js';
import { AsyncLocalStorage } from 'node:async_hooks';
import { ownerRuntimeFor, mutateOwnerState, type OwnerMutationContext } from '../control-plane/state/runtime.js';
import { stageUpdate, stageDelete } from '../control-plane/state/rows.js';
import { stageProjectEvent } from '../control-plane/state/projects.js';
import type { Json } from '../control-plane/commands.js';
import { ownerPresence } from '../control-plane/presence.js';
import { readWorkspace } from './agent-messaging/workspace.js';
const boardCommand = new AsyncLocalStorage<OwnerMutationContext>();
const activeCommand = (): OwnerMutationContext => {
  const context = boardCommand.getStore();
  if (!context) throw new Error('Project board writes need an owner command');
  return context;
};
const boardPrincipals = new WeakMap<OwnerMutationContext,NativePrincipal>();
/**
 * The project board: cards as the unit of coordinated work, with claim/lease
 * semantics mirroring the Git Director.
 *
 * A todo is a checkbox. A card is a claim: it records who is working on it, in
 * what capacity and since when. The claim belongs to the native process that took
 * it. When that process is gone the board shows the claim as uncertain at once,
 * which a flat list cannot; it stays until somebody releases it.
 *
 * ADVISORY, like everything else the orchestrator says about machines it cannot
 * see. Moving a card into a lane your role does not match still moves the card;
 * the response and the recorded event carry an advisory and a `logs` row records
 * it. Exceeding a WIP limit is the same. The single thing the board declines to
 * do is record a claim somebody else already holds, and that is a fact about
 * this table rather than a restriction on the agent — nothing stops it working,
 * it just will not be able to tell everyone else that the card is its own.
 *
 * THE TRANSACTION INVARIANT, which is not optional:
 *
 *   1. `SELECT latest_event_seq FROM coord_projects … FOR UPDATE`
 *   2. `SELECT … FROM coord_project_cards … FOR UPDATE`
 *   3. decide — on refusal, return HERE, consuming no seq and writing no event
 *   4. mutate the card, bump the seq, insert the event
 *   5. commit, and only then publish
 *
 * Step 1 is both the event-seq allocator and the per-project mutex; MySQL has no
 * partial unique index, so a row lock is what makes a claim exclusive, the same
 * choice `git_merge_requests` makes. Step 3 matters more than it looks: writing
 * an event for a refused claim would mean a polling agent floods the project's
 * change log with its own rejections. And every event here goes through
 * `HostProjectsService._recordEventTx` rather than its `recordEvent`, because
 * that one opens its own transaction and would block on a different pool
 * connection until `innodb_lock_wait_timeout` — 50 seconds, intermittent, under
 * exactly the contention this feature exists for.
 *
 * Card movements are not stored here. Every create, move, claim, release and
 * reclaim is a `coord_project_events` row with `entity_type = 'card'`, so board
 * activity reaches the `project_changes` poll agents already run, and the board
 * needs no history table of its own.
 */
import { randomUUID } from 'node:crypto';
import { and, desc, eq } from 'drizzle-orm';
import type { Database } from '../db/client.js';
import {
  coordProjectBoardColumns,
  coordProjectBoards,
  coordProjectCards,
  coordProjectCardDeps,
  coordProjectEvents,
  type CoordProjectBoardColumn,
  type CoordProjectCard,
  type Host,
} from '../db/schema.js';
import { ConflictError, NotFoundError, ValidationError } from '../http/errors.js';
import { isoOffsetSeconds, nowIso } from '../util/timestamp.js';
import { wsPublisher } from '../ws/publisher.js';
import type { SettingsService } from './settings.js';
import type { HostProjectsService, ProjectEventTx } from './host-projects.js';
import { normalizeProjectBoardRole, PROJECT_BOARD_ROLES } from './project-board-roles.js';
import { sha256Hex } from '../security/hash.js';

/** The `versions` row that switches the whole module on. Absent means off. */
export const PROJECT_BOARD_ENABLED_FLAG = 'project_board_enabled';

export const DEFAULT_BOARD_SLUG = 'default';

const MAX_TITLE = 255;
const MAX_DETAIL = 32000;
const MAX_LABELS = 16;
const MAX_LABEL_LENGTH = 64;
const MAX_BLOCKED_REASON = 500;
const MAX_NOTE_LENGTH = 1000;
/** Cap on cards rendered per lane, so one enormous backlog cannot bloat a tool result. */
const MAX_CARDS_PER_COLUMN = 200;
const RECENT_EVENTS = 20;

export type ProjectBoardDb = Pick<Database, 'insert' | 'update' | 'select' | 'delete'>;

/**
 * The seeded lanes, which must stay in step with the backfill in
 * `migrations/0026_add_project_board.sql`. They are duplicated rather than
 * shared because SQL cannot import TypeScript; `project-board.test.ts` pins the
 * two spellings against each other so a divergence fails the build.
 *
 * `ops` deliberately has no lane of its own — it is the role that acts on the
 * open ones, where `allowedRoles` is null.
 */
export interface SeededColumn {
  key: string;
  title: string;
  allowedRoles: string[] | null;
  next: string | null;
  isIntake?: boolean;
  isTerminal?: boolean;
  isBlocked?: boolean;
}

/**
 * The default lanes, and the ones migration 0026 seeds. Kept as the `software`
 * template rather than being renamed, because that is what every existing board
 * already has.
 */
export const SEEDED_COLUMNS: readonly SeededColumn[] = [
  { key: 'backlog', title: 'Backlog', allowedRoles: null, next: 'planning', isIntake: true },
  { key: 'planning', title: 'Planning', allowedRoles: ['plan'], next: 'coding' },
  { key: 'coding', title: 'Coding', allowedRoles: ['code'], next: 'review' },
  { key: 'review', title: 'Review', allowedRoles: ['review'], next: 'verifying' },
  { key: 'verifying', title: 'Verifying', allowedRoles: ['verify'], next: 'done' },
  { key: 'done', title: 'Done', allowedRoles: null, next: null, isTerminal: true },
  { key: 'blocked', title: 'Blocked', allowedRoles: null, next: null, isBlocked: true },
];

/**
 * Lane sets a project can be provisioned with.
 *
 * The default set is a software pipeline, and for infrastructure work it does
 * not fit: on the live `dns_switch_work` board every card sits in `backlog`,
 * `done` or `blocked`, and `planning`/`coding`/`review`/`verifying` are all
 * empty — not because the work had no stages, but because its stages were
 * discovery, a staged rollout and a canary, none of which those lanes name.
 * Columns were already per-project rows carrying `allowed_roles` and
 * `default_next_column_id`; only the seed was fixed.
 *
 * Roles stay the fleet-fixed five. A template chooses which lanes exist and who
 * is expected in each, not a new vocabulary — an agent that knows `plan` and
 * `verify` can work either board.
 */
export const BOARD_TEMPLATES: Readonly<Record<string, readonly SeededColumn[]>> = {
  software: SEEDED_COLUMNS,
  migration: [
    { key: 'backlog', title: 'Backlog', allowedRoles: null, next: 'discovery', isIntake: true },
    { key: 'discovery', title: 'Discovery', allowedRoles: ['plan'], next: 'plan' },
    { key: 'plan', title: 'Plan', allowedRoles: ['plan'], next: 'cutover' },
    { key: 'cutover', title: 'Cutover', allowedRoles: ['ops'], next: 'verify' },
    { key: 'verify', title: 'Verify', allowedRoles: ['verify'], next: 'done' },
    { key: 'done', title: 'Done', allowedRoles: null, next: null, isTerminal: true },
    { key: 'blocked', title: 'Blocked', allowedRoles: null, next: null, isBlocked: true },
  ],
};

export const DEFAULT_BOARD_TEMPLATE = 'software';

export function normalizeBoardTemplate(value: unknown): string | null {
  if (value === undefined || value === null || value === '') return DEFAULT_BOARD_TEMPLATE;
  const name = String(value).trim().toLowerCase();
  return Object.prototype.hasOwnProperty.call(BOARD_TEMPLATES, name) ? name : null;
}

export function boardTemplateList(): string {
  return Object.keys(BOARD_TEMPLATES).join(', ');
}

// ── pure helpers (exported for unit tests) ───────────────────────────────────

/**
 * The cycle through `start`, as a list of card ids ending where it began, or
 * null. Depth-first with an on-stack marker: the stack at the moment an on-stack
 * node is reached again IS the cycle, which is what lets the error name it.
 */
export function findDependencyCycle(
  adjacency: Map<string, string[]>,
  start: string,
): string[] | null {
  const stack: string[] = [];
  const onStack = new Set<string>();
  const done = new Set<string>();

  const walk = (node: string): string[] | null => {
    if (onStack.has(node)) return [...stack.slice(stack.indexOf(node)), node];
    if (done.has(node)) return null;
    stack.push(node);
    onStack.add(node);
    for (const next of adjacency.get(node) ?? []) {
      const found = walk(next);
      if (found) return found;
    }
    stack.pop();
    onStack.delete(node);
    done.add(node);
    return null;
  };

  return walk(start);
}

/**
 * A due date, normalized to the RFC3339 spelling `nowIso()` writes so the column
 * sorts lexically the way every other timestamp in this schema does. `null`
 * clears it; anything unparseable is refused rather than stored as a string
 * nothing can compare.
 */
export function normalizeDueAt(value: unknown): string | null {
  if (value === null || value === undefined || value === '') return null;
  const text = String(value).trim();
  const parsed = Date.parse(text);
  if (!Number.isFinite(parsed)) {
    throw new ValidationError('due_at must be an RFC3339 timestamp, or null to clear it', {
      param: 'due_at',
    });
  }
  return isoOffsetSeconds(0, new Date(parsed));
}

/** Card numbers for `depends_on`, deduped and order-preserving. */
export function normalizeDependsOn(value: unknown): number[] | null {
  if (value === undefined) return null;
  if (value === null) return [];
  if (!Array.isArray(value)) {
    throw new ValidationError('depends_on must be an array of card numbers', { param: 'depends_on' });
  }
  const out: number[] = [];
  for (const entry of value) {
    const number = typeof entry === 'number' ? entry : Number(String(entry).replace(/^#/, ''));
    if (!Number.isInteger(number) || number <= 0) {
      throw new ValidationError('depends_on entries must be positive card numbers', {
        param: 'depends_on',
      });
    }
    if (!out.includes(number)) out.push(number);
  }
  return out;
}


export interface Advisory {
  code: string;
  message: string;
}

/**
 * A card reference as an agent may spell it: the UUID, or the per-project card
 * number, as a string or a number. Returning both as null is what the caller
 * turns into a ValidationError; guessing would resolve `"seventeen"` to card 0.
 */
export function normalizeCardRef(raw: unknown): { id: string | null; number: number | null } {
  if (typeof raw === 'number' && Number.isInteger(raw) && raw > 0) {
    return { id: null, number: raw };
  }
  const text = String(raw ?? '').trim();
  if (!text) return { id: null, number: null };
  if (/^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/.test(text)) {
    return { id: text.toLowerCase(), number: null };
  }
  // `#17` is how the board renders a card, so accept how it reads.
  const digits = text.startsWith('#') ? text.slice(1) : text;
  if (/^\d+$/.test(digits)) {
    const value = Number(digits);
    if (Number.isSafeInteger(value) && value > 0) return { id: null, number: value };
  }
  return { id: null, number: null };
}

export type ClaimDecision =
  /** Nobody holds it. */
  | { outcome: 'granted' }
  /** The same actor already holds it; extend rather than mint a second claim. */
  | { outcome: 'renewed' }
  /** The same client_request_id against a live claim: a retried tool call. */
  | { outcome: 'retry' }
  /** Somebody else holds it, and the board will not say otherwise. */
  | { outcome: 'held' };

/** A claim is live until it is released. */
export const claimIsLive = (card: Pick<CoordProjectCard, 'claimedAt' | 'claimReleasedAt'>): boolean =>
  Boolean(card.claimedAt && !card.claimReleasedAt);

export interface AdvisoryColumn {
  key: string;
  title: string;
  allowedRoles: string[] | null;
  wipLimit: number | null;
}

/**
 * What is wrong with this move, without stopping it.
 *
 * A missing role produces nothing: admin moves from the console have no role to
 * declare, and advising on every one of them would train readers to ignore the
 * field. Only a role that was declared and does not match is worth saying out
 * loud, because that is a claim about capacity the board can check.
 */
export function columnAdvisories(input: {
  role: string | null;
  column: AdvisoryColumn;
  occupancy: number;
}): Advisory[] {
  const advisories: Advisory[] = [];
  const allowed = input.column.allowedRoles;
  if (input.role && allowed && allowed.length > 0 && !allowed.includes(input.role)) {
    advisories.push({
      code: 'role_not_allowed',
      message: `"${input.column.title}" expects ${allowed.join(' or ')}; this card was moved by ${input.role}.`,
    });
  }
  const limit = input.column.wipLimit;
  if (limit !== null && limit > 0 && input.occupancy + 1 > limit) {
    advisories.push({
      code: 'wip_limit_exceeded',
      message: `"${input.column.title}" has a WIP limit of ${limit} and would hold ${input.occupancy + 1}.`,
    });
  }
  return advisories;
}

export interface ReleaseColumn {
  id: string;
  defaultNextColumnId: string | null;
}

/**
 * Where a released card lands. Precedence, highest first:
 *
 *   1. a column the caller named — an explicit instruction always wins
 *   2. `resolution: 'handoff'` — stay put, because a handoff means somebody else
 *      picks this card up where it is, not that the work advanced
 *   3. `resolution: 'blocked'` — the blocked lane
 *   4. `resolution: 'done'` — the terminal lane
 *   5. the current column's `default_next_column_id` — the auto-advance, which
 *      is what a bare release does
 *   6. the current column, when the chain ends there
 *
 * This exact order is repeated in `project_card_release`'s tool description. An
 * agent that has to guess it will guess wrong, and a card that silently did not
 * move is the kind of wrong nobody notices until the board is stale.
 */
export function resolveReleaseTarget(input: {
  current: ReleaseColumn;
  requestedColumnId: string | null;
  resolution: CardResolution | null;
  terminalColumnId: string | null;
  blockedColumnId: string | null;
}): string {
  if (input.requestedColumnId) return input.requestedColumnId;
  if (input.resolution === 'handoff') return input.current.id;
  if (input.resolution === 'blocked' && input.blockedColumnId) return input.blockedColumnId;
  if (input.resolution === 'done' && input.terminalColumnId) return input.terminalColumnId;
  return input.current.defaultNextColumnId ?? input.current.id;
}

export const CARD_RESOLUTIONS = ['done', 'blocked', 'handoff'] as const;
export type CardResolution = (typeof CARD_RESOLUTIONS)[number];

export function normalizeResolution(value: unknown): CardResolution | null {
  if (value === null || value === undefined) return null;
  const text = String(value).trim().toLowerCase();
  return (CARD_RESOLUTIONS as readonly string[]).includes(text) ? (text as CardResolution) : null;
}

// ── argument coercion ────────────────────────────────────────────────────────

function optionalString(args: Record<string, unknown>, key: string): string | null {
  const raw = args[key];
  if (raw === undefined || raw === null) return null;
  const text = String(raw).trim();
  return text.length > 0 ? text : null;
}

function requiredString(args: Record<string, unknown>, key: string): string {
  const value = optionalString(args, key);
  if (!value) throw new ValidationError(`${key} is required`, { param: key });
  return value;
}

// Row summaries have smaller limits than event notes. Count Unicode characters,
// as MySQL VARCHAR does, and keep the complete explanation in the event log.
function textSummary(value: string, max: number): string {
  const characters = Array.from(value);
  return characters.length > max ? characters.slice(0, max - 1).join('') + '…' : value;
}

function boundedText(value: string, max: number, param: string): string {
  if (value.length > max) throw new ValidationError(`${param} exceeds ${max} characters`, { param });
  return value;
}

function normalizeLabels(raw: unknown): string[] | null {
  if (raw === undefined || raw === null) return null;
  if (!Array.isArray(raw)) throw new ValidationError('labels must be an array', { param: 'labels' });
  const labels: string[] = [];
  for (const entry of raw) {
    const text = String(entry ?? '').trim();
    if (!text) continue;
    if (text.length > MAX_LABEL_LENGTH) {
      throw new ValidationError(`label exceeds ${MAX_LABEL_LENGTH} characters`, { param: 'labels' });
    }
    if (!labels.includes(text)) labels.push(text);
  }
  if (labels.length > MAX_LABELS) {
    throw new ValidationError(`at most ${MAX_LABELS} labels`, { param: 'labels' });
  }
  return labels;
}

function jsonStringArray(raw: unknown): string[] | null {
  if (raw === null || raw === undefined) return null;
  const value = typeof raw === 'string' ? safeJson(raw) : raw;
  if (!Array.isArray(value)) return null;
  const list = value.map((entry) => String(entry)).filter((entry) => entry.length > 0);
  return list.length > 0 ? list : null;
}

function safeJson(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

// ── the service ──────────────────────────────────────────────────────────────

export interface ProjectBoardServiceDeps {
  db: Database;
  projects: HostProjectsService;
  /**
   * Optional, because the `project_todo_*` shim runs through this service and
   * must keep working whether or not the board module is switched on. Todos
   * predate the flag; turning the board off hides its tools and its page, and
   * has never been a reason for a todo call to start failing. Only
   * `getEnabled`/`adminState`/`setEnabled` need it, and only the routes that own
   * the switch pass it.
   */
  settings?: SettingsService;
  now?: () => string;
  freshSeconds?: number;
}

/** The `project_todo_*` wire shape, unchanged from before the board existed. */
export interface ProjectTodoWire {
  id: number;
  project_id: number;
  title: string;
  detail: string;
  done: boolean;
  done_at: string | null;
  source_host_id: number | null;
  created_at: string | null;
  updated_at: string | null;
}

export interface ProjectBoardModuleState {
  enabled: boolean;
  boards: number;
  cards: number;
  claimed: number;
  updated_at: string | null;
}

/** The identity a card mutation is attributed to. */
export interface CardActor {
  hostId: number | null;
  username: string | null;
  engine: string | null;
  worktreePath: string | null;
}

export function actorFromHost(host: Host, args: Record<string, unknown>, engine?: string | null): CardActor {
  return {
    hostId: host.id,
    username: optionalString(args, 'username'),
    engine: engine ?? null,
    worktreePath: optionalString(args, 'worktree_path'),
  };
}

/** The console has no worktree and no role; it acts as the operator. */
export const OPERATOR_ACTOR: CardActor = {
  hostId: null,
  username: null,
  engine: null,
  worktreePath: null,
};

type ProjectRow = Awaited<ReturnType<HostProjectsService['requireProject']>>;

interface PendingPublish {
  event: string;
  payload: Record<string, unknown>;
}

interface BoardContext {
  tx: ProjectEventTx & ProjectBoardDb;
  project: ProjectRow;
  boardId: string;
  columns: ColumnRow[];
  now: string;
  actor: CardActor;
  publishes: PendingPublish[];
}

type ColumnRow = CoordProjectBoardColumn;

/** One card a dependent is waiting on, as the wire renders it. */
export interface WaitingOn {
  number: number;
  title: string;
  column: string | null;
}

/**
 * Dependency edges resolved against the board's current state, computed once per
 * render rather than per card: a project's edge set is small and reading it once
 * is cheaper than asking per card.
 *
 * `waitingOn` holds only the UNFINISHED dependencies — a card whose dependencies
 * have all reached a terminal lane is ready, and says nothing about them.
 */
export interface CardReadiness {
  dependsOn: Map<string, WaitingOn[]>;
  waitingOn: Map<string, WaitingOn[]>;
}

const EMPTY_READINESS: CardReadiness = { dependsOn: new Map(), waitingOn: new Map() };

const boardTables={coordProjectBoards,coordProjectBoardColumns,coordProjectCards,coordProjectCardDeps};
export class ProjectBoardService {
  private readonly now: () => string;
  private nativeProof(actor:CardActor,supplied?:NativePrincipal){
    const owner=ownerRuntimeFor(this.deps.db);const principal=supplied??(boardCommand.getStore()?boardPrincipals.get(boardCommand.getStore()!):undefined)??currentNativePrincipal();
    if(!principal)throw new ConflictError('Authenticated native session required for card ownership','card_identity_required');
    const {session}=ownedNativeSession(owner.state.snapshot(),principal.sessionId,principal.bridgeToken);
    // The session's location is its bound workspace (agent_context_update rebinds
    // it; session.cwd stays the launch directory), resolved exactly as the Git
    // Director does. A bound session may name its checkout root or its cwd.
    const workspace=readWorkspace(session.workspace),worktree=workspace?.git_root??workspace?.cwd??session.cwd;
    const worktreePaths=workspace?[...new Set([workspace.git_root,workspace.cwd].filter((path):path is string=>Boolean(path)))]:[session.cwd];
    const fields=[...(session.hostId!==actor.hostId?['host']:[]),...(actor.engine&&session.engine!==actor.engine?['engine']:[]),...(actor.username&&session.username!==actor.username?['username']:[]),...(actor.worktreePath&&!worktreePaths.includes(actor.worktreePath)?['worktree_path']:[])];
    if(fields.length)throw new ConflictError(`Card actor differs from authenticated native session: ${fields.join(', ')}`,'card_identity_mismatch',{fields,session:{engine:session.engine,username:session.username,worktree_paths:worktreePaths}});
    const instances=new Set(ownerPresence(owner).session(session.id,session.bindingGeneration,'session').map(a=>a.scope.native_instance_id).filter(Boolean));if(instances.size!==1)throw new ConflictError('Exactly one proven native instance required','card_connection_required');const attachment=nativeClaimAttachment(owner,session);if(!attachment?.scope.native_instance_id)throw new ConflictError('Attached native instance required for card ownership','card_connection_required');
    actor.username=session.username;actor.worktreePath=worktree;actor.engine=session.engine;
    return {session,instance:attachment.scope.native_instance_id};
  }
  private claimConnected(card:CoordProjectCard):boolean{const owner=ownerRuntimeFor(this.deps.db);if(!card.claimSessionId||card.claimBindingGeneration===null||!card.claimNativeInstanceId)return false;return ownerPresence(owner).session(card.claimSessionId,card.claimBindingGeneration,'session').some(a=>a.scope.native_instance_id===card.claimNativeInstanceId);}
  private snapshot(){const context=boardCommand.getStore();if(context)return context.draft.view();const owner=ownerRuntimeFor(this.deps.db);owner.assertOwner();return owner.state.snapshot();}
  private async insertRow<K extends 'coordProjectBoards'|'coordProjectBoardColumns'|'coordProjectCards'|'coordProjectCardDeps'>(name:K,values:typeof boardTables[K]['$inferInsert']):Promise<void>{
    const ctx=activeCommand();
    const defaults=name==='coordProjectCards'?{claimRole:null,claimedByHostId:null,claimedByUsername:null,claimedWorktreePath:null,claimedWorktreeHash:null,claimedAgentBusAddressId:null,claimClientRequestId:null,claimedAt:null,claimReleasedAt:null,claimReleaseReason:null,dueAt:null,claimSessionId:null,claimBindingGeneration:null,claimNativeInstanceId:null,claimUncertaintyReason:null}:{};
    ctx.draft.upsert(name,{...defaults,...values} as never);ctx.write(async owned=>owned.insert(boardTables[name] as typeof coordProjectCards).values(values as typeof coordProjectCards.$inferInsert));
  }
  private async updateRow<K extends 'coordProjectBoards'|'coordProjectBoardColumns'|'coordProjectCards'>(name:K,id:string,patch:Partial<typeof boardTables[K]['$inferSelect']>):Promise<void>{const ctx=activeCommand();stageUpdate(ctx,name,id,patch as never);return;}
  private async deleteDependencies(field:'cardId'|'dependsOnCardId',id:string):Promise<void>{const ctx=activeCommand();for(const row of ctx.draft.table('coordProjectCardDeps').all())if(row[field]===id)stageDelete(ctx,'coordProjectCardDeps',row.id);return;}


  constructor(private readonly deps: ProjectBoardServiceDeps) {
    this.now = deps.now ?? nowIso;
  }

  // ── module switch ─────────────────────────────────────────────────────────

  async getEnabled(): Promise<boolean> {
    if (!this.deps.settings) return false;
    return await this.deps.settings.getFlag(PROJECT_BOARD_ENABLED_FLAG, false);
  }

  private requireSettings(): SettingsService {
    if (!this.deps.settings) throw new Error('ProjectBoardService was built without a settings service');
    return this.deps.settings;
  }

  async adminState(): Promise<ProjectBoardModuleState> {
    const meta = await this.requireSettings().getWithMeta(PROJECT_BOARD_ENABLED_FLAG);
    const boardRows = this.snapshot().table('coordProjectBoards').all().filter(row=>!row.archivedAt);
    const cardRows = this.snapshot().table('coordProjectCards').all();
    const live = cardRows.filter((row) => !row.archivedAt);
    return {
      enabled: await this.getEnabled(),
      boards: boardRows.length,
      cards: live.length,
      claimed: live.filter(claimIsLive).length,
      updated_at: meta.updatedAt,
    };
  }

  async setEnabled(enabled: boolean): Promise<ProjectBoardModuleState> {
    await this.requireSettings().setFlag(PROJECT_BOARD_ENABLED_FLAG, enabled, { publish: false });
    wsPublisher.publish('settings.changed', { kind: 'project_board', enabled });
    wsPublisher.publish('project_board.module_toggled', { enabled });
    return await this.adminState();
  }

  // ── board provisioning ────────────────────────────────────────────────────

  /**
   * The board for a project, created on first touch.
   *
   * Migration 0026 seeds one for every project that existed when it ran, but a
   * project created afterwards has none — and putting the seed in
   * `createProject` would leave the board depending on a code path the admin and
   * host services each have their own copy of. Provisioning here means every
   * entry point gets the same board whether or not anyone remembered.
   */
  private async ensureBoard(
    project: ProjectRow,
    now: string,
    template: string = DEFAULT_BOARD_TEMPLATE,
  ): Promise<{ boardId: string; columns: ColumnRow[] }> {
    const existing = this.snapshot().table('coordProjectBoards').all().filter(row=>row.projectId===project.id&&row.slug===DEFAULT_BOARD_SLUG);

    let boardId = existing[0]?.id ?? null;
    if (!boardId) {
      boardId = randomUUID();
      await this.insertRow('coordProjectBoards', {
        id: boardId,
        projectId: project.id,
        slug: DEFAULT_BOARD_SLUG,
        title: 'Board',
        nextCardNumber: 1,
        archivedAt: null,
        createdAt: now,
        updatedAt: now,
      });
    }

    let columns = await this.fetchColumns(boardId);
    if (columns.length === 0) {
      const seeds = BOARD_TEMPLATES[template] ?? SEEDED_COLUMNS;
      const ids = new Map<string, string>();
      for (const seed of seeds) ids.set(seed.key, randomUUID());
      for (const [position, seed] of seeds.entries()) {
        await this.insertRow('coordProjectBoardColumns', {
          id: ids.get(seed.key)!,
          boardId,
          projectId: project.id,
          columnKey: seed.key,
          title: seed.title,
          position,
          wipLimit: null,
          allowedRoles: seed.allowedRoles,
          defaultNextColumnId: seed.next ? (ids.get(seed.next) ?? null) : null,
          isIntake: seed.isIntake ? 1 : 0,
          isTerminal: seed.isTerminal ? 1 : 0,
          isBlocked: seed.isBlocked ? 1 : 0,
          createdAt: now,
          updatedAt: now,
        });
      }
      columns = await this.fetchColumns(boardId);
    }
    return { boardId, columns };
  }

  /**
   * Provision a project's board up front with a chosen lane set.
   *
   * `ensureBoard` is lazy — it runs on the first board call — which leaves a
   * template argument passed at `project_create` with nowhere to wait. Rather
   * than storing the choice on the project just to replay it later, creating a
   * project with a template provisions the board there and then; every later
   * call finds the lanes already in place and changes nothing.
   *
   * Does nothing if the board already has columns, so it is safe to call twice.
   */
  async provisionBoard(slug: string, template: string): Promise<void> {
    const project = await this.deps.projects.requireProject(slug);
    const now = this.now();
    const owner=ownerRuntimeFor(this.deps.db);await mutateOwnerState(owner,{kind:'project.board.provision',payload:{slug,template},prepare:ctx=>boardCommand.run(ctx,async()=>{await this.ensureBoard(project,now,template);return null;})});return;
  }

  /**
   * Resolve a project's dependency edges against its cards.
   *
   * Reads the whole edge set for the project in one query. A card is "not ready"
   * while any card it depends on sits outside a terminal lane; a dangling edge
   * (the dependency was deleted) is dropped rather than blocking forever.
   */
  private async loadReadiness(
    projectId: number,
    cards: CoordProjectCard[],
    columns: ColumnRow[],
  ): Promise<CardReadiness> {
    const edges = this.snapshot().table('coordProjectCardDeps').all().filter(row=>row.projectId===projectId);
    if (edges.length === 0) return EMPTY_READINESS;

    const byId = new Map(cards.map((card) => [card.id, card]));
    const terminal = new Set(columns.filter((column) => column.isTerminal === 1).map((c) => c.id));
    const dependsOn = new Map<string, WaitingOn[]>();
    const waitingOn = new Map<string, WaitingOn[]>();

    for (const edge of edges) {
      const target = byId.get(edge.dependsOnCardId);
      if (!target) continue; // dangling edge: the dependency is gone, so nothing to wait for
      const column = columns.find((entry) => entry.id === target.columnId) ?? null;
      const wire: WaitingOn = {
        number: Number(target.cardNumber),
        title: target.title,
        column: column?.columnKey ?? null,
      };
      (dependsOn.get(edge.cardId) ?? dependsOn.set(edge.cardId, []).get(edge.cardId)!).push(wire);
      if (!terminal.has(target.columnId)) {
        (waitingOn.get(edge.cardId) ?? waitingOn.set(edge.cardId, []).get(edge.cardId)!).push(wire);
      }
    }
    for (const list of dependsOn.values()) list.sort((a, b) => a.number - b.number);
    for (const list of waitingOn.values()) list.sort((a, b) => a.number - b.number);
    return { dependsOn, waitingOn };
  }

  /**
   * Replace a card's dependency edges.
   *
   * Refuses a cycle, and names the chain: "card 5 → 4 → 5" is actionable where
   * "dependency cycle" is not. The check walks the edge set as it would be AFTER
   * the write, so it catches a cycle the write itself would create.
   */
  private async setDependencies(
    ctx: BoardContext,
    card: CoordProjectCard,
    dependsOnNumbers: number[],
  ): Promise<void> {
    const cards = await this.cardsOf(ctx.project.id);
    const byNumber = new Map(cards.map((entry) => [Number(entry.cardNumber), entry]));

    const targets: CoordProjectCard[] = [];
    for (const number of dependsOnNumbers) {
      if (number === Number(card.cardNumber)) {
        throw new ValidationError(`card #${number} cannot depend on itself`, {
          param: 'depends_on',
        });
      }
      const target = byNumber.get(number);
      if (!target) {
        throw new NotFoundError(`Card #${number} not found on this project`, 'card_not_found');
      }
      targets.push(target);
    }

    const edges = this.snapshot().table('coordProjectCardDeps').all().filter(row=>row.projectId===ctx.project.id);

    // The graph as it will be once this write lands: this card's edges replaced,
    // everybody else's kept.
    const adjacency = new Map<string, string[]>();
    for (const edge of edges) {
      if (edge.cardId === card.id) continue;
      (adjacency.get(edge.cardId) ?? adjacency.set(edge.cardId, []).get(edge.cardId)!).push(edge.dependsOnCardId);
    }
    adjacency.set(card.id, targets.map((entry) => entry.id));

    const cycle = findDependencyCycle(adjacency, card.id);
    if (cycle) {
      const numbers = cycle.map((id) => {
        const found = cards.find((entry) => entry.id === id);
        return found ? `#${Number(found.cardNumber)}` : id.slice(0, 8);
      });
      throw new ValidationError(`depends_on would create a cycle: ${numbers.join(' → ')}`, {
        param: 'depends_on',
      });
    }

    await this.deleteDependencies('cardId', card.id);
    for (const target of targets) {
      await this.insertRow('coordProjectCardDeps', {
        id: randomUUID(),
        projectId: ctx.project.id,
        cardId: card.id,
        dependsOnCardId: target.id,
        createdAt: ctx.now,
      });
    }
  }

  private async fetchColumns(boardId: string): Promise<ColumnRow[]> {
    const state=this.snapshot();return [...state.table('coordProjectBoardColumns').all()].filter(row=>row.boardId===boardId).sort((a,b)=>a.position-b.position);
  }

  /**
   * Two intake columns is an operator error rather than a corruption — MySQL
   * cannot express a partial unique index, so nothing prevents it. Lowest
   * `position` wins, consistently, in every lane lookup.
   */
  private pickFlagged(columns: ColumnRow[], flag: 'isIntake' | 'isTerminal' | 'isBlocked'): ColumnRow | null {
    return columns.filter((column) => column[flag] === 1).sort((a, b) => a.position - b.position)[0] ?? null;
  }

  private intakeColumn(columns: ColumnRow[]): ColumnRow {
    const column = this.pickFlagged(columns, 'isIntake') ?? columns[0];
    if (!column) throw new NotFoundError('This board has no columns');
    return column;
  }

  // ── the mutation frame ────────────────────────────────────────────────────

  /**
   * Run one card operation under the invariant this file's header states: lock
   * the project row, provision the board, then decide. Everything the operation
   * wants published is collected and flushed AFTER the commit, because a
   * subscriber that reacts to an event by reading the row must not be able to
   * read it before it exists.
   */
  private async withBoard<T>(
    slug: string,
    actor: CardActor,
    run: (ctx: BoardContext) => Promise<T>,
    readOnly=false,
  ): Promise<T> {
    const project = await this.deps.projects.requireProject(slug);
    const now = this.now();
    const publishes: PendingPublish[] = [];
    const owner=ownerRuntimeFor(this.deps.db),nativePrincipal=currentNativePrincipal();
    if(readOnly){const board=owner.state.snapshot().table('coordProjectBoards').all().find(row=>row.projectId===project.id&&row.slug===DEFAULT_BOARD_SLUG);const columns=board?await this.fetchColumns(board.id):[];return run({tx:this.deps.db,project,boardId:board?.id??'',columns,now,actor,publishes});}
    let value!:T,nativeFence:string|undefined;await mutateOwnerState(owner,{kind:'project.board.command',payload:{slug,hostId:actor.hostId},authorize:()=>{if(nativePrincipal&&actor.hostId!==null){const proof=this.nativeProof(actor,nativePrincipal),fence=proof.session.id+':'+proof.session.bindingGeneration+':'+proof.instance;if(nativeFence&&nativeFence!==fence)throw new ConflictError('Native ownership changed during card command','card_connection_required');nativeFence=fence;}},prepare:ctx=>boardCommand.run(ctx,async()=>{
          if(nativePrincipal)boardPrincipals.set(ctx,nativePrincipal);
          if(!ctx.snapshot.table('coordProjects').has(project.id))throw new NotFoundError('Project not found');
          const {boardId,columns}=await this.ensureBoard(project,now);
          const context = {tx:this.deps.db,project,boardId,columns,now,actor,publishes};
          value=await run(context);return value as Json;
        })});for(const pending of publishes)wsPublisher.publish(pending.event,pending.payload);return value;
  }

  /**
   * Record a card event inside the caller's transaction and queue the two
   * publishes that go with it. Never use `HostProjectsService.recordEvent` here
   * — see this file's header.
   */
  private async emit(
    ctx: BoardContext,
    action: string,
    card: { id: string; cardNumber: number | bigint },
    payload: Record<string, unknown>,
    event: string,
  ): Promise<void> {
    const owned=activeCommand();
    const seq = stageProjectEvent(owned,ctx.project.id,'card',action,'card',card.id,payload,ctx.actor.hostId).seq;
    ctx.publishes.push({
      event: 'project.changed',
      payload: { slug: ctx.project.slug, seq, event_type: 'card', action, source_host_id: ctx.actor.hostId },
    });
    ctx.publishes.push({
      event,
      payload: {
        slug: ctx.project.slug,
        card_id: card.id,
        card_number: Number(card.cardNumber),
        source_host_id: ctx.actor.hostId,
      },
    });
  }

  private async log(hostId: number | null, action: string, details: Record<string, unknown>): Promise<void> {
    const ctx=activeCommand();ctx.write(async tx=>persistAuditLog(tx, {hostId,action,details:JSON.stringify(details),createdAt:this.now(),engine:null}));return;
  }

  // ── card lookup ───────────────────────────────────────────────────────────

  private async cardsOf(projectId: number): Promise<CoordProjectCard[]> {
    const state=this.snapshot();return [...state.table('coordProjectCards').all()].filter(row=>row.projectId===projectId&&!row.archivedAt).sort((a,b)=>b.priority-a.priority||a.enteredColumnAt.localeCompare(b.enteredColumnAt));
  }

  private async requireCard(
    projectId: number,
    ref: unknown,
  ): Promise<CoordProjectCard> {
    const { id, number } = normalizeCardRef(ref);
    if (!id && number === null) {
      throw new ValidationError('card must be a card number or a card id', { param: 'card' });
    }
    const state=this.snapshot();const card=state.table('coordProjectCards').all().find(row=>row.projectId===projectId&&(id?row.id===id:Number(row.cardNumber)===number));if(!card||card.archivedAt)throw new NotFoundError('Card not found');return card;
  }

  private async allocateCardNumber(boardId: string, now: string): Promise<number> {
    const ctx=activeCommand();const row=ctx.draft.table('coordProjectBoards').get(boardId);if(!row)throw new NotFoundError('Board not found');const next=Number(row.nextCardNumber)||1;stageUpdate(ctx,'coordProjectBoards',boardId,{nextCardNumber:next+1,updatedAt:now});return next;
  }

  // ── wire rendering ────────────────────────────────────────────────────────

  private columnWire(column: ColumnRow): Record<string, unknown> {
    return {
      id: column.id,
      key: column.columnKey,
      title: column.title,
      position: column.position,
      wip_limit: column.wipLimit,
      allowed_roles: jsonStringArray(column.allowedRoles),
      default_next_column_id: column.defaultNextColumnId,
      is_intake: column.isIntake === 1,
      is_terminal: column.isTerminal === 1,
      is_blocked: column.isBlocked === 1,
    };
  }

  private claimWire(
    card: CoordProjectCard,
    now: string,
    actor: CardActor,
    hostLabels: Map<number, string>,
  ): Record<string, unknown> | null {
    if (!claimIsLive(card)) {
      return card.claimReleaseReason
        ? { held: false, released_at: card.claimReleasedAt, release_reason: card.claimReleaseReason }
        : null;
    }
    const hash = actor.worktreePath ? sha256Hex(actor.worktreePath) : null;
    return {
      held: true,
      role: card.claimRole,
      username: card.claimedByUsername,
      host_id: card.claimedByHostId === null ? null : Number(card.claimedByHostId),
      host: card.claimedByHostId === null ? null : (hostLabels.get(Number(card.claimedByHostId)) ?? null),
      worktree_path: card.claimedWorktreePath,
      claimed_at: card.claimedAt,
      ownership_state: !card.claimUncertaintyReason && this.claimConnected(card) ? 'active' : 'uncertain',
      agent_address_bound: card.claimedAgentBusAddressId !== null,
      yours:
        card.claimedByHostId !== null &&
        Number(card.claimedByHostId) === actor.hostId &&
        card.claimedByUsername === actor.username &&
        card.claimedWorktreeHash === hash,
    };
  }

  private cardWire(
    card: CoordProjectCard,
    columns: ColumnRow[],
    now: string,
    actor: CardActor,
    hostLabels: Map<number, string>,
    readiness?: CardReadiness,
  ): Record<string, unknown> {
    const column = columns.find((entry) => entry.id === card.columnId) ?? null;
    const waiting = readiness?.waitingOn.get(card.id) ?? [];
    return {
      id: card.id,
      number: Number(card.cardNumber),
      title: card.title,
      detail: card.detail,
      labels: jsonStringArray(card.labels) ?? [],
      priority: card.priority,
      due_at: card.dueAt ?? null,
      // `ready` answers "is everything this card waits on finished?". It is
      // advice like every other board verdict: a claim on a card that is not
      // ready still succeeds and comes back with an advisory.
      ready: waiting.length === 0,
      waiting_on: waiting,
      depends_on: (readiness?.dependsOn.get(card.id) ?? []).map((dep) => dep.number),
      blocked_reason: card.blockedReason,
      column: column ? { id: column.id, key: column.columnKey, title: column.title } : null,
      claim: this.claimWire(card, now, actor, hostLabels),
      entered_column_at: card.enteredColumnAt,
      created_at: card.createdAt,
      updated_at: card.updatedAt,
    };
  }

  /** fqdn lookup for the holder line, so "held by alice on host01" is possible. */
  private async hostLabels(ids: readonly (number | null)[]): Promise<Map<number, string>> {
    const unique = [...new Set(ids.filter((id): id is number => typeof id === 'number'))];
    const state=this.snapshot();return new Map(state.hosts.all().filter(row=>unique.includes(row.id)).map(row=>[row.id,row.fqdn]));
  }

  private capabilities(enabled: boolean): Record<string, boolean> {
    return {
      list: true,
      create: enabled,
      claim: enabled,
      move: enabled,
      release: enabled,
      update: enabled,
      // Said out loud for the same reason the Git Director says
      // `enforce_merges: false`: an agent should not have to discover by
      // experiment that the board advises rather than blocks.
      enforce_roles: false,
      enforce_wip: false,
    };
  }

  // ── public operations ─────────────────────────────────────────────────────

  /**
   * The discovery entry point: what boards exist, what is in them, and who holds
   * what. Every argument is optional, so an agent that knows nothing can still
   * call it — the same shape `git_list` and `shared_memory_list` have, and for
   * the same reason: a tool you must already know something to call is not a
   * discovery tool.
   *
   * It never throws on a disabled module. `status: 'disabled'` with an empty
   * list is distinguishable from `status: 'available'` with an empty list, and
   * an agent that cannot tell those apart will report the wrong thing.
   */
  async listBoards(args: Record<string, unknown>, host: Host | null): Promise<Record<string, unknown>> {
    const enabled = await this.getEnabled();
    if (!enabled) {
      return {
        status: 'disabled',
        capabilities: this.capabilities(false),
        roles: [...PROJECT_BOARD_ROLES],
        boards: [],
        count: 0,
      };
    }
    const actor: CardActor = host
      ? actorFromHost(host, args, optionalString(args, 'engine'))
      : OPERATOR_ACTOR;
    const slug = optionalString(args, 'slug');
    const slugs = slug ? [slug] : await this.projectSlugs();

    const filters = {
      column: optionalString(args, 'column'),
      role: normalizeProjectBoardRole(args['role']),
      mine: args['mine'] === true,
      unclaimed: args['unclaimed'] === true,
    };

    const boards: Record<string, unknown>[] = [];
    for (const each of slugs) {
      try {
        // A named project gets the full frame because
        // the caller is about to act on it. The fleet-wide listing does NOT: this
        // is the tool every agent calls first in every session, and taking a
        // write transaction and a `FOR UPDATE` on every project in the fleet to
        // answer "what is there" would make the cheapest call the most expensive
        // one.
        boards.push(
          slug
            ? await this.withBoard(each, actor, (ctx) => this.renderBoard(ctx, filters),true)
            : await this.readBoard(each, actor, filters, !filters.column && !filters.role && !filters.mine && !filters.unclaimed),
        );
      } catch (error) {
        // A project deleted between listing and rendering is not an error for a
        // discovery call; an explicitly named one still is.
        if (slug) throw error;
      }
    }
    return {
      status: 'available',
      capabilities: this.capabilities(true),
      roles: [...PROJECT_BOARD_ROLES],
      boards,
      count: boards.length,
    };
  }

  /**
   * Render one board without provisioning, renewing or sweeping. Used only by
   * the fleet-wide listing; a project whose board has not been provisioned yet
   * renders as an empty board rather than being created by somebody looking at
   * it, which is the read-only half of "polling must not mint rows".
   */
  private async readBoard(
    slug: string,
    actor: CardActor,
    filters: { column: string | null; role: string | null; mine: boolean; unclaimed: boolean },
    compact = false,
  ): Promise<Record<string, unknown>> {
    const project = await this.deps.projects.requireProject(slug);
    const boards = this.snapshot().table('coordProjectBoards').all().filter(row=>row.projectId===project.id&&row.slug===DEFAULT_BOARD_SLUG);
    const boardId = boards[0]?.id;
    const columns = boardId ? await this.fetchColumns(boardId) : [];
    return await this.renderBoard(
      {
        tx: this.deps.db,
        project,
        boardId: boardId ?? '',
        columns,
        now: this.now(),
        actor,
        publishes: [],
      },
      filters,
      compact,
    );
  }

  /**
   * The compact board block `project_summary` embeds: enough to know which lanes
   * exist, how full they are, what is open and what is yours — with no card
   * `detail` bodies, which are the part that scales with the project.
   *
   * Deliberately built on `readBoard`, not `withBoard`: a summary is a discovery
   * call, and discovery must not renew a claim. An agent proves it is alive by
   * touching the card (`project_card_get` is the cheapest way), not by reading
   * the project it is working in.
   */
  async summaryFor(slug: string, actor: CardActor): Promise<Record<string, unknown>> {
    const enabled = await this.getEnabled();
    if (!enabled) return { status: 'disabled', columns: [], open_cards: [], your_claims: [] };

    const board = await this.readBoard(slug, actor, {
      column: null,
      role: null,
      mine: false,
      unclaimed: false,
    });
    const columns = Array.isArray(board['columns']) ? (board['columns'] as Record<string, unknown>[]) : [];

    const openCards: Record<string, unknown>[] = [];
    const columnSummaries = columns.map((column) => {
      const terminal = column['is_terminal'] === true;
      const cards = Array.isArray(column['cards']) ? (column['cards'] as Record<string, unknown>[]) : [];
      if (!terminal) {
        for (const card of cards) {
          const claim = card['claim'] as Record<string, unknown> | null;
          openCards.push({
            number: card['number'],
            title: card['title'],
            column: column['key'],
            priority: card['priority'],
            due_at: card['due_at'] ?? null,
            ready: card['ready'] !== false,
            waiting_on: card['waiting_on'] ?? [],
            blocked_reason: card['blocked_reason'] ?? null,
            held_by: claim && claim['held'] === true ? (claim['username'] ?? null) : null,
          });
        }
      }
      return {
        key: column['key'],
        title: column['title'],
        card_count: column['card_count'],
        is_intake: column['is_intake'] === true,
        is_terminal: terminal,
        is_blocked: column['is_blocked'] === true,
        over_wip: column['over_wip'] === true,
      };
    });

    const yourClaims = Array.isArray(board['your_claims'])
      ? (board['your_claims'] as Record<string, unknown>[]).map((card) => ({
          number: card['number'],
          title: card['title'],
          column: (card['column'] as Record<string, unknown> | null)?.['key'] ?? null,
        }))
      : [];

    return {
      status: 'available',
      board_slug: DEFAULT_BOARD_SLUG,
      roles: [...PROJECT_BOARD_ROLES],
      columns: columnSummaries,
      open_cards: openCards,
      your_claims: yourClaims,
    };
  }

  private async projectSlugs(): Promise<string[]> {
    const state=this.snapshot();return state.table('coordProjects').all().filter(row=>!row.archivedAt).map(row=>row.slug);
  }

  private async renderBoard(
    ctx: BoardContext,
    filters: { column: string | null; role: string | null; mine: boolean; unclaimed: boolean },
    compact = false,
  ): Promise<Record<string, unknown>> {
    const cards = await this.cardsOf(ctx.project.id);
    if (compact) {
      const counts = new Map<string, number>();
      const yourClaims = [];
      const labels = new Map<number, string>();
      for (const card of cards) {
        counts.set(card.columnId, (counts.get(card.columnId) ?? 0) + 1);
        const claim = this.claimWire(card, ctx.now, ctx.actor, labels);
        if (claim?.['yours'] === true) {
          yourClaims.push({ number: Number(card.cardNumber), title: card.title });
        }
      }
      return {
        project: ctx.project.slug,
        board_slug: DEFAULT_BOARD_SLUG,
        columns: ctx.columns.map((column) => ({ key: column.columnKey, card_count: counts.get(column.id) ?? 0 })),
        your_claims: yourClaims,
      };
    }
    const labels = await this.hostLabels(
      cards.map((card) => (card.claimedByHostId === null ? null : Number(card.claimedByHostId))),
    );
    // Once per render, not once per card: a project's edge set is small and the
    // per-card answers all come out of the same read.
    const readiness = await this.loadReadiness(ctx.project.id, cards, ctx.columns);

    const visible = cards.filter((card) => {
      const live = claimIsLive(card);
      if (filters.unclaimed && live) return false;
      if (filters.role && card.claimRole !== filters.role) return false;
      if (filters.mine) {
        const wire = this.claimWire(card, ctx.now, ctx.actor, labels);
        if (!wire || wire['yours'] !== true) return false;
      }
      return true;
    });

    const columns = ctx.columns
      .filter((column) => !filters.column || column.columnKey === filters.column)
      .map((column) => {
        const inColumn = visible.filter((card) => card.columnId === column.id);
        const occupancy = cards.filter((card) => card.columnId === column.id).length;
        return {
          ...this.columnWire(column),
          card_count: occupancy,
          over_wip: column.wipLimit !== null && column.wipLimit > 0 && occupancy > column.wipLimit,
          cards: inColumn
            .slice(0, MAX_CARDS_PER_COLUMN)
            .map((card) => this.cardWire(card, ctx.columns, ctx.now, ctx.actor, labels, readiness)),
          truncated: inColumn.length > MAX_CARDS_PER_COLUMN,
        };
      });

    const yours = cards
      .filter((card) => {
        const wire = this.claimWire(card, ctx.now, ctx.actor, labels);
        return wire !== null && wire['yours'] === true;
      })
      .map((card) => this.cardWire(card, ctx.columns, ctx.now, ctx.actor, labels, readiness));

    return {
      project: ctx.project.slug,
      board_slug: DEFAULT_BOARD_SLUG,
      latest_seq: ctx.project.latest_event_seq,
      columns,
      your_claims: yours,
    };
  }

  /** One card, its claim, and the tail of its own history. Also the renew surface. */
  async getCard(args: Record<string, unknown>, host: Host | null): Promise<Record<string, unknown>> {
    const slug = requiredString(args, 'slug');
    const actor = host ? actorFromHost(host, args, optionalString(args, 'engine')) : OPERATOR_ACTOR;
    return await this.withBoard(slug, actor, async (ctx) => {
      const card = await this.requireCard(ctx.project.id, args['card']);
      const labels = await this.hostLabels([
        card.claimedByHostId === null ? null : Number(card.claimedByHostId),
      ]);
      const events = await ctx.tx
        .select()
        .from(coordProjectEvents)
        .where(
          and(
            eq(coordProjectEvents.projectId, ctx.project.id),
            eq(coordProjectEvents.entityType, 'card'),
            eq(coordProjectEvents.entityId, card.id),
          ),
        )
        .orderBy(desc(coordProjectEvents.seq))
        .limit(RECENT_EVENTS);
      const readiness = await this.loadReadiness(
        ctx.project.id,
        await this.cardsOf(ctx.project.id),
        ctx.columns,
      );
      return {
        project: ctx.project.slug,
        card: this.cardWire(card, ctx.columns, ctx.now, ctx.actor, labels, readiness),
        history: events.map((event) => ({
          seq: Number(event.seq),
          action: event.action,
          created_at: event.createdAt,
          source_host_id: event.sourceHostId === null ? null : Number(event.sourceHostId),
        })),
      };
    },true);
  }

  async createCard(args: Record<string, unknown>, host: Host | null): Promise<Record<string, unknown>> {
    const slug = requiredString(args, 'slug');
    const actor = host ? actorFromHost(host, args, optionalString(args, 'engine')) : OPERATOR_ACTOR;
    const title = boundedText(requiredString(args, 'title'), MAX_TITLE, 'title');
    const detail = boundedText(optionalString(args, 'detail') ?? '', MAX_DETAIL, 'detail');
    const labels = normalizeLabels(args['labels']);
    const priority = Number.isInteger(args['priority']) ? Number(args['priority']) : 0;
    const dueAt = normalizeDueAt(args['due_at']);
    const dependsOn = normalizeDependsOn(args['depends_on']);

    const result = await this.withBoard(slug, actor, async (ctx) => {
      await this.log(actor.hostId,'project.card.create',{slug,title});
      const requested = optionalString(args, 'column');
      const column = requested ? this.columnByRef(ctx.columns, requested) : this.intakeColumn(ctx.columns);
      const number = await this.allocateCardNumber(ctx.boardId, ctx.now);
      const id = randomUUID();
      await this.insertRow('coordProjectCards', {
        id,
        projectId: ctx.project.id,
        boardId: ctx.boardId,
        columnId: column.id,
        cardNumber: number,
        title,
        detail,
        labels,
        priority,
        dueAt,
        blockedReason: null,
        createdByHostId: actor.hostId,
        enteredColumnAt: ctx.now,
        archivedAt: null,
        createdAt: ctx.now,
        updatedAt: ctx.now,
      });
      await this.emit(
        ctx,
        'create',
        { id, cardNumber: number },
        { card_id: id, card_number: number, title, column: column.columnKey },
        'project.card.created',
      );
      const card = await this.requireCard(ctx.project.id, id);
      if (dependsOn && dependsOn.length > 0) await this.setDependencies(ctx, card, dependsOn);
      const readiness = await this.loadReadiness(
        ctx.project.id,
        await this.cardsOf(ctx.project.id),
        ctx.columns,
      );
      return {
        project: ctx.project.slug,
        card: this.cardWire(card, ctx.columns, ctx.now, ctx.actor, new Map(), readiness),
      };
    });
    return result;
  }

  /**
   * Take the card, declaring what you are doing to it.
   *
   * The only operation on this board that can decline. It declines to RECORD,
   * not to permit: an agent is free to work on a card somebody else holds, and
   * the response says who to talk to rather than pretending the card does not
   * exist.
   */
  async claimCard(
    args: Record<string, unknown>,
    host: Host,
    engine?: string | null,
  ): Promise<Record<string, unknown>> {
    const slug = requiredString(args, 'slug');
    const actor = actorFromHost(host, args, engine ?? optionalString(args, 'engine'));
    const roleRaw = requiredString(args, 'role');
    const role = normalizeProjectBoardRole(roleRaw);
    if (!role) {
      throw new ValidationError(`role must be one of: ${PROJECT_BOARD_ROLES.join(', ')}`, { param: 'role' });
    }
    const clientRequestId = optionalString(args, 'client_request_id');
    const note = optionalString(args, 'note');
    if (note) boundedText(note, MAX_NOTE_LENGTH, 'note');

    return await this.withBoard(slug, actor, async (ctx) => {
      const card = await this.requireCard(ctx.project.id, args['card']);
      const proof=this.nativeProof(actor);
      const held=Boolean(card.claimedAt&&!card.claimReleasedAt);
      const same=card.claimSessionId===proof.session.id&&card.claimBindingGeneration===proof.session.bindingGeneration&&card.claimNativeInstanceId===proof.instance;
      const decision:ClaimDecision=(held?(same?{outcome:clientRequestId&&clientRequestId===card.claimClientRequestId?'retry':'renewed'}:{outcome:'held'}):{outcome:'granted'});
      const labels = await this.hostLabels([
        card.claimedByHostId === null ? null : Number(card.claimedByHostId),
      ]);

      if (decision.outcome === 'held') {
        // Refusing writes NOTHING. A polling agent must not be able to fill the
        // project's change log with its own rejections.
        const holder = this.claimWire(card, ctx.now, actor, labels);
        return {
          claimed: false,
          project: ctx.project.slug,
          card: this.cardWire(card, ctx.columns, ctx.now, actor, labels),
          holder,
          reason: this.holderReason(card, labels),
        };
      }

      if (decision.outcome === 'retry') {
        if(card.claimUncertaintyReason){await this.updateRow('coordProjectCards',card.id,{claimUncertaintyReason:null});await this.emit(ctx,'claim_recovered',card,{card_id:card.id},'project.card.claimed');}
        return {
          claimed: true,
          retried: true,
          project: ctx.project.slug,
          card: this.cardWire(card, ctx.columns, ctx.now, actor, labels),
          role: card.claimRole,
          advisories: [],
        };
      }

      const addressId = proof.session.agentBusAddressId;
      const column = ctx.columns.find((entry) => entry.id === card.columnId) ?? null;
      const occupancy = (await this.cardsOf(ctx.project.id)).filter(
        (entry) => entry.columnId === card.columnId && entry.id !== card.id,
      ).length;
      const advisories = column
        ? columnAdvisories({
            role,
            column: {
              key: column.columnKey,
              title: column.title,
              allowedRoles: jsonStringArray(column.allowedRoles),
              wipLimit: column.wipLimit,
            },
            occupancy,
          })
        : [];

      // Claiming a card whose dependencies are unfinished is advice, not a
      // refusal. The board does not enforce roles or WIP limits either; making
      // this the one hard rule would mean an agent that knows the order is fine
      // has no way to say so. The claim is granted, and the reply names what is
      // still open.
      const claimReadiness = await this.loadReadiness(
        ctx.project.id,
        await this.cardsOf(ctx.project.id),
        ctx.columns,
      );
      const unmet = claimReadiness.waitingOn.get(card.id) ?? [];
      if (unmet.length > 0) {
        advisories.push({
          code: 'depends_unmet',
          message:
            `This card waits on ${unmet.map((entry) => `#${entry.number}`).join(', ')}, ` +
            `which ${unmet.length === 1 ? 'has' : 'have'} not reached a terminal column.`,
        });
      }

      await this.updateRow('coordProjectCards',card.id,{
          claimSessionId: proof.session.id,
          claimBindingGeneration: proof.session.bindingGeneration,
          claimNativeInstanceId: proof.instance,
          claimUncertaintyReason: null,
          claimRole: role,
          claimedByHostId: actor.hostId,
          claimedByUsername: actor.username,
          claimedWorktreePath: actor.worktreePath,
          claimedWorktreeHash: actor.worktreePath ? sha256Hex(actor.worktreePath) : null,
          claimedAgentBusAddressId: addressId,
          claimClientRequestId: clientRequestId,
          claimedAt: decision.outcome === 'renewed' ? (card.claimedAt ?? ctx.now) : ctx.now,
          claimReleasedAt: null,
          claimReleaseReason: null,
          updatedAt: ctx.now,
        });

      await this.emit(
        ctx,
        decision.outcome === 'renewed' ? 'claim_renew' : 'claim',
        card,
        {
          card_id: card.id,
          card_number: Number(card.cardNumber),
          title: card.title,
          role,
          username: actor.username,
          worktree_path: actor.worktreePath,
          note,
          advisories,
        },
        'project.card.claimed',
      );

      const fresh = await this.requireCard(ctx.project.id, card.id);
      return {
        claimed: true,
        renewed: decision.outcome === 'renewed',
        project: ctx.project.slug,
        card: this.cardWire(fresh, ctx.columns, ctx.now, actor, labels),
        role,
        agent_address_bound: addressId !== null,
        advisories,
      };
    });
  }

  private holderReason(card: CoordProjectCard, labels: Map<number, string>): string {
    const who = card.claimedByUsername ?? 'another agent';
    const hostId = card.claimedByHostId === null ? null : Number(card.claimedByHostId);
    const where = hostId !== null ? (labels.get(hostId) ?? `host ${hostId}`) : 'an unknown host';
    const since = card.claimedAt ?? 'an unknown time';
    return (
      `Card #${Number(card.cardNumber)} "${card.title}" is claimed by ${who} on ${where} since ${since}, ` +
      `until they release it. Take another card, or ask them to release it. Nothing stops you working on it anyway — ` +
      `the board simply will not record it as yours.`
    );
  }

  /** Move a card. Never refuses; a violation comes back as an advisory. */
  async moveCard(args: Record<string, unknown>, host: Host | null): Promise<Record<string, unknown>> {
    const slug = requiredString(args, 'slug');
    const actor = host ? actorFromHost(host, args, optionalString(args, 'engine')) : OPERATOR_ACTOR;
    const target = requiredString(args, 'column');
    const role = normalizeProjectBoardRole(args['role']);
    const note = optionalString(args, 'note');
    if (note) boundedText(note, MAX_NOTE_LENGTH, 'note');

    return await this.withBoard(slug, actor, async (ctx) => {
      const card = await this.requireCard(ctx.project.id, args['card']);
      const column = this.columnByRef(ctx.columns, target);
      const from = ctx.columns.find((entry) => entry.id === card.columnId) ?? null;
      const result = await this.applyMove(ctx, card, column, role, note, null);
      return {
        project: ctx.project.slug,
        card: result.card,
        from_column: from ? { key: from.columnKey, title: from.title } : null,
        to_column: { key: column.columnKey, title: column.title },
        advisories: result.advisories,
      };
    });
  }

  /**
   * The shared body of a move, used by `moveCard` and by `releaseCard`'s
   * auto-advance so the two cannot drift on advisories, WIP accounting or what
   * entering a terminal lane does to a claim.
   */
  private async applyMove(
    ctx: BoardContext,
    card: CoordProjectCard,
    column: ColumnRow,
    role: string | null,
    note: string | null,
    blockedReason: string | null,
  ): Promise<{ card: Record<string, unknown>; advisories: Advisory[] }> {
    const occupancy = (await this.cardsOf(ctx.project.id)).filter(
      (entry) => entry.columnId === column.id && entry.id !== card.id,
    ).length;
    const advisories =
      card.columnId === column.id
        ? []
        : columnAdvisories({
            role,
            column: {
              key: column.columnKey,
              title: column.title,
              allowedRoles: jsonStringArray(column.allowedRoles),
              wipLimit: column.wipLimit,
            },
            occupancy,
          });

    // Landing in the terminal lane ends the claim: a card nobody is working on
    // any more must not keep a lease that would have to expire on its own.
    const terminal = column.isTerminal === 1;
    await this.updateRow('coordProjectCards', card.id, {
        columnId: column.id,
        enteredColumnAt: card.columnId === column.id ? card.enteredColumnAt : ctx.now,
        blockedReason: column.isBlocked === 1 ? (blockedReason ?? card.blockedReason) : null,
        ...(terminal
          ? { claimReleasedAt: ctx.now, claimReleaseReason: 'Card reached a terminal column.' }
          : {}),
        updatedAt: ctx.now,
      });

    await this.emit(
      ctx,
      'move',
      card,
      {
        card_id: card.id,
        card_number: Number(card.cardNumber),
        title: card.title,
        from: ctx.columns.find((entry) => entry.id === card.columnId)?.columnKey ?? null,
        to: column.columnKey,
        role,
        note,
        advisories,
      },
      'project.card.moved',
    );

    for (const advisory of advisories) {
      await this.log(ctx.actor.hostId, 'project.card.advisory', {
        slug: ctx.project.slug,
        card_id: card.id,
        card_number: Number(card.cardNumber),
        column: column.columnKey,
        role,
        code: advisory.code,
        message: advisory.message,
      });
    }

    const fresh = await this.requireCard(ctx.project.id, card.id);
    return {
      card: this.cardWire(fresh, ctx.columns, ctx.now, ctx.actor, new Map()),
      advisories,
    };
  }

  /**
   * Give the card back, and advance it. Precedence is `resolveReleaseTarget`'s,
   * and it is spelled out in the tool description because an agent that guesses
   * it wrong leaves a card that looks finished sitting where it started.
   */
  async releaseCard(args: Record<string, unknown>, host: Host | null): Promise<Record<string, unknown>> {
    const slug = requiredString(args, 'slug');
    const actor = host ? actorFromHost(host, args, optionalString(args, 'engine')) : OPERATOR_ACTOR;
    const resolution = normalizeResolution(args['resolution']);
    if (args['resolution'] !== undefined && args['resolution'] !== null && !resolution) {
      throw new ValidationError(`resolution must be one of: ${CARD_RESOLUTIONS.join(', ')}`, {
        param: 'resolution',
      });
    }
    const note = optionalString(args, 'note');
    if (note) boundedText(note, MAX_NOTE_LENGTH, 'note');
    const requestedColumn = optionalString(args, 'column');

    return await this.withBoard(slug, actor, async (ctx) => {
      const card = await this.requireCard(ctx.project.id, args['card']);
      if(host&&card.claimedAt&&!card.claimReleasedAt){const proof=this.nativeProof(actor);if(card.claimSessionId!==proof.session.id||card.claimBindingGeneration!==proof.session.bindingGeneration||card.claimNativeInstanceId!==proof.instance)throw new ConflictError('Original native owner required to release card','card_owner_uncertain');}
      const current = ctx.columns.find((entry) => entry.id === card.columnId) ?? null;
      if (!current) throw new NotFoundError('Card is not in any column of this board');

      const targetId = resolveReleaseTarget({
        current: { id: current.id, defaultNextColumnId: current.defaultNextColumnId },
        requestedColumnId: requestedColumn ? this.columnByRef(ctx.columns, requestedColumn).id : null,
        resolution,
        terminalColumnId: this.pickFlagged(ctx.columns, 'isTerminal')?.id ?? null,
        blockedColumnId: this.pickFlagged(ctx.columns, 'isBlocked')?.id ?? null,
      });
      const target = ctx.columns.find((entry) => entry.id === targetId) ?? current;

      const moved =
        target.id === current.id
          ? null
          : await this.applyMove(
              ctx,
              card,
              target,
              // No role is asserted by a release. The auto-advance lands the card
              // in the NEXT lane, which by construction belongs to a different
              // role — handing work to review is not a claim to be a reviewer.
              // Passing the holder's role here made a role advisory fire on
              // almost every healthy handoff, which is the fastest way to teach
              // a reader that advisories mean nothing. A WIP advisory still
              // applies: the destination really would be over its limit.
              null,
              note,
              resolution === 'blocked' ? textSummary(note ?? 'Blocked without a stated reason.', MAX_BLOCKED_REASON) : null,
            );

      // A move into a terminal lane already released the claim; releasing again
      // would overwrite the reason with a less specific one.
      const after = await this.requireCard(ctx.project.id, card.id);
      if (!after.claimReleasedAt) {
        await this.updateRow('coordProjectCards', card.id, {
            claimReleasedAt: ctx.now,
            claimReleaseReason: note ? textSummary(`Released: ${note}`, 255) : 'Released by its holder.',
            updatedAt: ctx.now,
          });
      }

      await this.emit(
        ctx,
        'release',
        card,
        {
          card_id: card.id,
          card_number: Number(card.cardNumber),
          title: card.title,
          resolution,
          from: current.columnKey,
          to: target.columnKey,
          note,
        },
        'project.card.released',
      );

      const fresh = await this.requireCard(ctx.project.id, card.id);
      return {
        released: true,
        project: ctx.project.slug,
        card: this.cardWire(fresh, ctx.columns, ctx.now, actor, new Map()),
        from_column: { key: current.columnKey, title: current.title },
        to_column: { key: target.columnKey, title: target.title },
        advisories: moved?.advisories ?? [],
      };
    });
  }

  async updateCard(args: Record<string, unknown>, host: Host | null): Promise<Record<string, unknown>> {
    const slug = requiredString(args, 'slug');
    const actor = host ? actorFromHost(host, args, optionalString(args, 'engine')) : OPERATOR_ACTOR;

    return await this.withBoard(slug, actor, async (ctx) => {
      const card = await this.requireCard(ctx.project.id, args['card']);
      const patch: Record<string, unknown> = { updatedAt: ctx.now };
      if (args['title'] !== undefined) {
        patch['title'] = boundedText(requiredString(args, 'title'), MAX_TITLE, 'title');
      }
      if (args['detail'] !== undefined) {
        patch['detail'] = boundedText(optionalString(args, 'detail') ?? '', MAX_DETAIL, 'detail');
      }
      if (args['labels'] !== undefined) patch['labels'] = normalizeLabels(args['labels']);
      if (args['priority'] !== undefined) patch['priority'] = Number(args['priority']) || 0;
      if (args['blocked_reason'] !== undefined) {
        const reason = optionalString(args, 'blocked_reason');
        patch['blockedReason'] = reason ? boundedText(reason, MAX_BLOCKED_REASON, 'blocked_reason') : null;
      }
      if (args['due_at'] !== undefined) patch['dueAt'] = normalizeDueAt(args['due_at']);

      await this.updateRow('coordProjectCards', card.id, patch);
      const dependsOn = normalizeDependsOn(args['depends_on']);
      if (dependsOn !== null) await this.setDependencies(ctx, card, dependsOn);
      const fresh = await this.requireCard(ctx.project.id, card.id);
      await this.emit(
        ctx,
        'update',
        card,
        { card_id: card.id, card_number: Number(card.cardNumber), title: fresh.title },
        'project.card.updated',
      );
      const readiness = await this.loadReadiness(
        ctx.project.id,
        await this.cardsOf(ctx.project.id),
        ctx.columns,
      );
      return {
        project: ctx.project.slug,
        card: this.cardWire(fresh, ctx.columns, ctx.now, actor, new Map(), readiness),
      };
    });
  }

  /** Archive rather than delete, so the card's events keep a row to point at. */
  async archiveCard(args: Record<string, unknown>, host: Host | null): Promise<Record<string, unknown>> {
    const slug = requiredString(args, 'slug');
    const actor = host ? actorFromHost(host, args, optionalString(args, 'engine')) : OPERATOR_ACTOR;
    return await this.withBoard(slug, actor, async (ctx) => {
      const card = await this.requireCard(ctx.project.id, args['card']);
      await this.updateRow('coordProjectCards', card.id, {
          archivedAt: ctx.now,
          claimReleasedAt: card.claimReleasedAt ?? ctx.now,
          claimReleaseReason: card.claimReleaseReason ?? 'Card archived.',
          updatedAt: ctx.now,
        });
      // Edges in both directions: a dependency on an archived card would leave
      // its dependents waiting on something nobody can finish, and the table
      // declares no foreign keys to do this for us.
      await this.deleteDependencies('cardId', card.id);
      await this.deleteDependencies('dependsOnCardId', card.id);
      await this.emit(
        ctx,
        'delete',
        card,
        { card_id: card.id, card_number: Number(card.cardNumber) },
        'project.card.deleted',
      );
      return { project: ctx.project.slug, deleted: Number(card.cardNumber) };
    });
  }

  private columnByRef(columns: ColumnRow[], ref: string): ColumnRow {
    const needle = ref.trim().toLowerCase();
    const found =
      columns.find((column) => column.id === ref) ??
      columns.find((column) => column.columnKey.toLowerCase() === needle) ??
      columns.find((column) => column.title.toLowerCase() === needle);
    if (!found) {
      throw new ValidationError(
        `No column "${ref}" on this board. Available: ${columns.map((column) => column.columnKey).join(', ')}`,
        { param: 'column' },
      );
    }
    return found;
  }

  // ── the todo compatibility shim ───────────────────────────────────────────

  /**
   * `project_todo_*` did not go away; it became a view of this table.
   *
   * Migration 0026 moved every todo onto a card AND KEPT ITS ID as the card
   * number, so `project_todo_done(4711)` still resolves to the same work item it
   * always did. That is the whole reason the shim can exist without a
   * translation table: the identifier never changed, only what it points at.
   *
   * Todos are deliberately NOT a second store kept in step with this one. One
   * work item is one row; there is nothing to reconcile, and no way for the two
   * views to disagree about whether something is done. What a todo caller loses
   * is expressiveness — it sees `done`, not which of five lanes the card is in —
   * and that is the honest shape of the older API rather than a bug in it.
   */
  private todoWire(card: CoordProjectCard, columns: ColumnRow[]): ProjectTodoWire {
    const column = columns.find((entry) => entry.id === card.columnId) ?? null;
    const done = column?.isTerminal === 1;
    return {
      id: Number(card.cardNumber),
      project_id: card.projectId === null ? 0 : Number(card.projectId),
      title: card.title,
      detail: card.detail,
      done,
      done_at: done ? card.enteredColumnAt : null,
      source_host_id: card.createdByHostId === null ? null : Number(card.createdByHostId),
      created_at: card.createdAt,
      updated_at: card.updatedAt,
    };
  }

  /**
   * The read path for todos, and for `project_detail`'s counts. Deliberately
   * does not sweep or open a transaction: it runs on every project detail, and
   * a listing that reclaims claims would make an innocuous read a write.
   */
  async todoRowsFor(projectId: number): Promise<ProjectTodoWire[]> {
    const boards = this.snapshot().table('coordProjectBoards').all().filter(row=>row.projectId===projectId&&row.slug===DEFAULT_BOARD_SLUG);
    const boardId = boards[0]?.id;
    if (!boardId) return [];
    const [columns, cards] = await Promise.all([
      this.fetchColumns(boardId),
      this.cardsOf(projectId),
    ]);
    return cards
      .map((card) => this.todoWire(card, columns))
      .sort((a, b) => String(b.updated_at).localeCompare(String(a.updated_at)) || b.id - a.id);
  }

  async todoCreate(
    slug: string,
    payload: { title: string; detail: string },
    sourceHostId: number | null,
  ): Promise<{ project: string; todo: ProjectTodoWire }> {
    const actor: CardActor = { ...OPERATOR_ACTOR, hostId: sourceHostId };
    return await this.withBoard(slug, actor, async (ctx) => {
      const column = this.intakeColumn(ctx.columns);
      const number = await this.allocateCardNumber(ctx.boardId, ctx.now);
      const id = randomUUID();
      await this.insertRow('coordProjectCards', {
        id,
        projectId: ctx.project.id,
        boardId: ctx.boardId,
        columnId: column.id,
        cardNumber: number,
        title: payload.title,
        detail: payload.detail,
        labels: null,
        priority: 0,
        blockedReason: null,
        createdByHostId: actor.hostId,
        enteredColumnAt: ctx.now,
        archivedAt: null,
        createdAt: ctx.now,
        updatedAt: ctx.now,
      });
      await this.emit(
        ctx,
        'create',
        { id, cardNumber: number },
        { card_id: id, card_number: number, title: payload.title, column: column.columnKey, via: 'todo' },
        'project.card.created',
      );
      const card = await this.requireCard(ctx.project.id, id);
      await this.log(sourceHostId, 'project.todo.create', { slug: ctx.project.slug, todo_id: number });
      return { project: ctx.project.slug, todo: this.todoWire(card, ctx.columns) };
    });
  }

  async todoUpdate(
    slug: string,
    id: number,
    payload: { title: string; detail: string },
    sourceHostId: number | null,
  ): Promise<{ project: string; todo: ProjectTodoWire }> {
    const actor: CardActor = { ...OPERATOR_ACTOR, hostId: sourceHostId };
    return await this.withBoard(slug, actor, async (ctx) => {
      const card = await this.requireCardAsTodo(ctx, id);
      await this.updateRow('coordProjectCards', card.id, { title: payload.title, detail: payload.detail, updatedAt: ctx.now });
      const fresh = await this.requireCard(ctx.project.id, card.id);
      await this.emit(
        ctx,
        'update',
        card,
        { card_id: card.id, card_number: Number(card.cardNumber), title: fresh.title, via: 'todo' },
        'project.card.updated',
      );
      await this.log(sourceHostId, 'project.todo.update', { slug: ctx.project.slug, todo_id: id });
      return { project: ctx.project.slug, todo: this.todoWire(fresh, ctx.columns) };
    });
  }

  /**
   * `done` moves the card to the terminal lane. `undone` is a NO-OP on a card
   * that is not there — the old contract is "not finished", which a card sitting
   * in Coding already satisfies, and teleporting it back to Backlog would
   * silently throw away its position in the pipeline. Only a card that really is
   * in the terminal lane moves, and it goes to intake because nothing records
   * where it came from.
   */
  async todoSetDone(
    slug: string,
    id: number,
    done: boolean,
    sourceHostId: number | null,
  ): Promise<{ project: string; todo: ProjectTodoWire }> {
    const actor: CardActor = { ...OPERATOR_ACTOR, hostId: sourceHostId };
    return await this.withBoard(slug, actor, async (ctx) => {
      const card = await this.requireCardAsTodo(ctx, id);
      const current = ctx.columns.find((entry) => entry.id === card.columnId) ?? null;
      const isDone = current?.isTerminal === 1;
      if (done !== isDone) {
        const target = done ? this.pickFlagged(ctx.columns, 'isTerminal') : this.intakeColumn(ctx.columns);
        if (target) await this.applyMove(ctx, card, target, null, null, null);
      }
      const fresh = await this.requireCard(ctx.project.id, card.id);
      await this.log(sourceHostId, 'project.todo.done', { slug: ctx.project.slug, todo_id: id, done });
      return { project: ctx.project.slug, todo: this.todoWire(fresh, ctx.columns) };
    });
  }

  /** `Todo not found` rather than `Card not found`: the caller asked for a todo. */
  private async requireCardAsTodo(ctx: BoardContext, id: number): Promise<CoordProjectCard> {
    try {
      return await this.requireCard(ctx.project.id, id);
    } catch {
      throw new NotFoundError('Todo not found', 'todo_not_found');
    }
  }

  // ── admin surface ─────────────────────────────────────────────────────────

  async adminBoard(slug: string): Promise<Record<string, unknown>> {
    return this.readBoard(slug,OPERATOR_ACTOR,{column:null,role:null,mine:false,unclaimed:false});
  }

  /**
   * Take a card back on behalf of the operator. The console is the escape hatch
   * for a claim whose holder is unreachable but not detectably dead — a wedged
   * process, a laptop asleep — which neither signal in `sweepClaims` will catch.
   */
  async adminForceRelease(slug: string, ref: unknown, reason: string | null): Promise<Record<string, unknown>> {
    return await this.withBoard(slug, OPERATOR_ACTOR, async (ctx) => {
      const card = await this.requireCard(ctx.project.id, ref);
      const message = reason?.trim()
        ? `Released by an operator: ${reason.trim()}`
        : 'Released by an operator.';
      await this.updateRow('coordProjectCards', card.id, { claimReleasedAt: ctx.now, claimReleaseReason: textSummary(message, 255), updatedAt: ctx.now });
      await this.emit(
        ctx,
        'force_release',
        card,
        {
          card_id: card.id,
          card_number: Number(card.cardNumber),
          title: card.title,
          previous_holder: card.claimedByUsername,
          reason: message,
        },
        'project.card.released',
      );
      const fresh = await this.requireCard(ctx.project.id, card.id);
      return {
        released: true,
        project: ctx.project.slug,
        card: this.cardWire(fresh, ctx.columns, ctx.now, OPERATOR_ACTOR, new Map()),
      };
    });
  }
}
