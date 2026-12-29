/**
 * Fleet admin: the tools of Chatty in a conversation whose switch is on
 * (docs/chat.md, "Fleet admin"). Chatty's registry is the one list. Reading
 * answers at once; every change is a card, with Chatty's preview, target proof
 * and typed name, and runs only after the user's click.
 */
import { z } from 'zod';
import type { RouteContext } from '../../routes/index.js';
import type { OwnerStateSnapshot } from '../../control-plane/state/store.js';
import { withOwnerActionIdentity } from '../../control-plane/state/runtime.js';
import { ApiError, ConflictError, ForbiddenError, NotFoundError } from '../../http/errors.js';
import { roleHasCapability } from '../../security/capabilities.js';
import { PRODUCT_NAME } from '../../util/product.js';
import { accountProverFor } from '../account-live-proof.js';
import { verifyAccount } from '../account-actions.js';
import { makeAdminEventsWriter } from '../admin-events-writer.js';
import { ClientVersionsService } from '../client-versions.js';
import { HostManagementService } from '../host-management.js';
import { InsecureWindowAdminService } from '../insecure-window-admin.js';
import { createPooledAuthStoreService } from '../pooled-auth-store.js';
import { ProviderAccountsService } from '../provider-accounts.js';
import { createRunnerClient } from '../runner-client.js';
import { createRunnerValidationService } from '../runner-validation.js';
import { SettingsService } from '../settings.js';
import { modelSafe, signature } from '../chatty/contracts.js';
import { assertConfirmText } from '../chatty/decisions.js';
import { loadKnowledge, searchKnowledge, sourceView, type KnowledgeBundle } from '../chatty/knowledge.js';
import { ownerToolProjection } from '../chatty/owner-actions.js';
import { present } from '../chatty/presentation.js';
import { checkRead, trackRead, type ReadState } from '../chatty/read-guard.js';
import { define } from '../chatty/tool-definition.js';
import { administrationTools, checkSnapshot, type ChattyTool, type ToolContext } from '../chatty/tools.js';
import type { ActionDraft, StoredAction } from './actions.js';
import type { ChatStore } from './store.js';

/** Tools with their arguments in one answer of `find`; more are named only. */
const DESCRIBED = 8;
/** Chatty's own buttons and links; the chat has neither. */
const CONSOLE_ONLY = new Set(['ui_links_check', 'ui_actions_check']);
/** What runs through more than one command or none, and may simply run again. */
const REPEATABLE = new Set(['account_verify', 'versions_check']);

interface Sealed {
  tool: string;
  args: Record<string, unknown>;
  before: unknown;
  proof: string | null;
  done: string[];
}

/** The card's page reads these words as "unknown", not as "refused" (ActionCard.svelte). */
const UNCERTAIN = 'Outcome unknown';
export const INTERRUPTED = `${UNCERTAIN}. ${PRODUCT_NAME} restarted while this was carried out. Look at the target before you try again.`;

const id = z.number().int().positive();
const hosts = (c: ToolContext) => new HostManagementService({ db: c.db, env: c.env, keyring: c.keyring, events: makeAdminEventsWriter(c.db) });
const hostBefore = async (c: ToolContext, a: { id: number }) => modelSafe(await hosts(c).requireById(a.id));

/** What Chatty offers only as a button of the console, through the services behind those buttons. */
export function buttonTools(): ChattyTool[] {
  return [
    define('host_auto_update', 'Switch automatic updates for one host on or off, against the fleet setting. null follows the fleet setting again.', 'hosts.manage',
      { id, auto_update_override: z.boolean().nullable() },
      (c, a) => hosts(c).setAutoUpdateOverride(a.id, a.auto_update_override), { confirm: true, snapshot: hostBefore, title: 'Automatic updates' }),
    define('host_insecure_close', 'Close the open access window of an insecure host now.', 'hosts.activate_insecure', { id },
      (c, a) => new InsecureWindowAdminService({ db: c.db, env: c.env, events: makeAdminEventsWriter(c.db) }).disable(a.id), { confirm: true, snapshot: hostBefore, title: 'Close access' }),
    define('account_verify', 'Check the sign-in of a provider account against the provider now and read its usage. Costs one small request.', 'auth.manage', { id },
      async (c, a) => {
        const accounts = new ProviderAccountsService(c.db, c.keyring), validation = createRunnerValidationService({ db: c.db, keyring: c.keyring });
        const store = createPooledAuthStoreService({ db: c.db, keyring: c.keyring, runnerValidation: validation, runner: createRunnerClient({ env: c.env }) });
        return verifyAccount(c, { accounts, validation, store, prover: accountProverFor(c) }, a.id, `admin:${c.actor.userId}`);
      },
      { confirm: true, snapshot: async (c, a) => ({ label: (await new ProviderAccountsService(c.db, c.keyring).get(a.id)).label }), title: 'Check the sign-in' }),
    define('versions_check', 'Ask the release sources of all engine CLIs for the newest versions now.', 'settings.manage', {},
      async (c) => {
        const versions = new ClientVersionsService(new SettingsService(c.db));
        return Object.fromEntries(await Promise.all((['codex', 'claude', 'grok', 'kimi'] as const).map(async (engine) => [engine, await versions.availableClientVersion(true, engine)])));
      },
      { confirm: true, snapshot: async () => null, title: 'Check for new versions' }),
  ];
}

export class ChatFleetAdmin {
  readonly tools: ReadonlyMap<string, ChattyTool>;
  private knowledge: KnowledgeBundle | undefined;
  constructor(
    private readonly ctx: RouteContext,
    private readonly store: ChatStore,
    tools: ChattyTool[] = [...administrationTools(), ...buttonTools()],
  ) {
    this.tools = new Map(tools.filter((tool) => !CONSOLE_ONLY.has(tool.name)).map((tool) => [tool.name, tool]));
  }

  private role(userId: number, snapshot: Pick<OwnerStateSnapshot, 'table'> = this.store.owner.state.snapshot()): string {
    const user = snapshot.table('adminUsers').get(userId);
    return user?.active ? user.accessLevel : '';
  }
  /** Whether this user has the switch at all. */
  offered(userId: number): boolean {
    return roleHasCapability(this.role(userId), 'chatty.use');
  }
  assertOffered(userId: number): void {
    if (!this.offered(userId)) throw new ForbiddenError('You may not use Fleet admin');
  }
  on(conversationId: string): boolean {
    return this.store.fleetAdmin(conversationId);
  }

  private may(userId: number, tool: ChattyTool, snapshot?: OwnerStateSnapshot): boolean {
    const role = this.role(userId, snapshot);
    return roleHasCapability(role, 'chatty.use') && roleHasCapability(role, tool.capability);
  }
  private tool(userId: number, name: string): ChattyTool {
    const tool = this.tools.get(name);
    if (!tool || !this.may(userId, tool)) throw new NotFoundError('There is no such tool. admin_find shows what there is.');
    return tool;
  }
  private context(userId: number): ToolContext {
    // The chat has no admin session of its own; the tools use only the user.
    return { ...this.ctx, actor: { userId, sessionId: 0 } };
  }
  private parsed(tool: ChattyTool, args: unknown): Record<string, unknown> {
    try {
      return tool.parse(args);
    } catch (error) {
      if (!(error instanceof z.ZodError)) throw error;
      const issue = error.issues[0];
      throw new ConflictError(`Invalid arguments: ${issue?.path.join('.') ?? ''} ${issue?.message ?? ''}. They must fit ${JSON.stringify(tool.parameters)}`);
    }
  }
  title(name: unknown): string {
    return this.tools.get(String(name))?.title ?? 'the fleet';
  }

  find(userId: number, query: string): unknown {
    const words = query.toLowerCase().split(/[\s,]+/).filter(Boolean);
    const score = (tool: ChattyTool) => words.reduce((sum, word) => sum + (tool.name.includes(word) ? 3 : 0) + (tool.description.toLowerCase().includes(word) ? 1 : 0), 0);
    const mine = [...this.tools.values()].filter((tool) => this.may(userId, tool));
    const found = words.length ? mine.map((tool) => ({ tool, score: score(tool) })).filter((entry) => entry.score).sort((a, b) => b.score - a.score).map((entry) => entry.tool) : [];
    const use = (tool: ChattyTool) => (tool.write ? 'admin_change' : 'admin_read');
    return {
      tools: found.slice(0, DESCRIBED).map((tool) => ({ name: tool.name, use: use(tool), description: tool.description, arguments: tool.parameters })),
      // Nothing found, or more than fits: the names lead on.
      others: (found.length ? found.slice(DESCRIBED) : mine).map((tool) => `${tool.name} (${use(tool)})`),
    };
  }
  async read(userId: number, reads: ReadState, name: string, args: unknown): Promise<unknown> {
    const tool = this.tool(userId, name);
    if (tool.write) throw new ConflictError(`${name} changes something. Prepare it with admin_change.`);
    const input = this.parsed(tool, args), result = await tool.run(this.context(userId), input);
    trackRead(reads, name, input, result);
    return modelSafe(result ?? null);
  }
  docs(query: string): unknown {
    this.knowledge ??= loadKnowledge();
    return searchKnowledge(this.knowledge, query).map(sourceView);
  }

  private proof(name: string, args: Record<string, unknown>, snapshot: OwnerStateSnapshot): string | null {
    return REPEATABLE.has(name) ? null : signature(ownerToolProjection(name, args, snapshot));
  }
  /** Reads the target and draws the card; changes nothing. */
  async prepare(userId: number, reads: ReadState, name: string, args: unknown): Promise<ActionDraft> {
    const tool = this.tool(userId, name);
    if (!tool.write) throw new ConflictError(`${name} only reads. Use admin_read.`);
    const input = this.parsed(tool, args);
    checkRead(reads, name, input);
    const proof = this.proof(name, input, this.store.owner.state.snapshot());
    const before = await tool.snapshot!(this.context(userId), input), { preview, done } = present(tool, input, before);
    const change = { ...preview, consequences: preview.consequences.map((line) => line.replace(/\bChatty\b/g, 'the chat')) };
    return { kind: 'admin_change', title: preview.title, detail: [], text: '', confirm: preview.confirm_label, change, args: { tool: name, args: input, before, proof, done } satisfies Sealed };
  }
  /** Before a click counts: a wrong name or a switch that is off leaves the card as it is. */
  assertDecidable({ action, args, userId, conversationId }: StoredAction, confirmText: string | undefined): void {
    if (action.state !== 'pending') return;
    if (!this.on(conversationId)) throw new ConflictError('Fleet admin is off in this chat. Switch it on to carry this out.', 'chat_fleet_admin_off');
    const tool = this.tools.get((args as unknown as Sealed).tool);
    if (!tool || !this.may(userId, tool)) throw new ForbiddenError('You may not do this');
    assertConfirmText(action.change, confirmText);
  }
  /** Carries out an approved change, if its target is still what the card showed. */
  async perform(card: StoredAction): Promise<string> {
    const { userId, conversationId, action } = card, { tool: name, args, before, proof, done } = card.args as unknown as Sealed;
    const tool = this.tool(userId, name), context = this.context(userId);
    const revalidate = (snapshot: OwnerStateSnapshot) => {
      if (!this.store.allowed(userId, snapshot) || !this.may(userId, tool, snapshot) || !this.store.fleetAdmin(conversationId, snapshot)) throw new ForbiddenError('You may not do this any more');
    };
    const revalidateTarget = (snapshot: OwnerStateSnapshot) => {
      if (this.proof(name, args, snapshot) !== proof) throw new ConflictError('The target changed since this was prepared, so nothing was done. Ask again.');
    };
    const now = this.store.owner.state.snapshot();
    revalidate(now);
    revalidateTarget(now);
    checkSnapshot(before, await tool.snapshot!(context, args));
    try {
      if (REPEATABLE.has(name)) return this.outcome(name, await tool.run(context, args)) ?? `${done.join('. ')}.`;
      await withOwnerActionIdentity({ id: action.id, principal: { principal: `admin:${userId}`, revalidate }, revalidateTarget }, () => tool.run(context, args));
      return `${done.join('. ')}.`;
    } catch (error) {
      if (error instanceof ApiError) throw error;
      const uncertain = new ConflictError(`${UNCERTAIN}. Look at ${action.change?.target?.name ?? 'the target'} before you try again.`, 'chat_change_uncertain');
      uncertain.cause = error;
      throw uncertain;
    }
  }
  private outcome(name: string, result: unknown): string | null {
    if (name === 'account_verify') {
      const { verification_state, reason } = result as { verification_state?: string; reason?: string | null };
      return `Checked: ${verification_state ?? 'unknown'}${reason ? ` (${reason})` : ''}.`;
    }
    if (name === 'versions_check')
      return `Newest: ${Object.entries(result as Record<string, { version?: string } | null>).map(([engine, found]) => `${engine} ${found?.version ?? 'unknown'}`).join(', ')}.`;
    return null;
  }
}
