/** Which engines and models a chat can use right now, and the account that answers. */
import type { RouteContext } from '../../routes/index.js';
import { ConflictError, ServiceUnavailableError, ValidationError } from '../../http/errors.js';
import { requireOwnerRuntime } from '../../control-plane/state/runtime.js';
import { ENGINES, type Engine } from '../../util/engine.js';
import { readFleetEngineState } from '../engine-switch.js';
import { createGatewayBackends } from '../gateway-backends.js';
import { createGrokAuthOwner } from '../grok-auth-owner.js';
import { createKimiAuthOwner } from '../kimi-auth-owner.js';
import { registryEntry } from '../model-registry/index.js';
import { ProviderAccountsService } from '../provider-accounts.js';
import { createRunnerClient } from '../runner-client.js';
import { createRunnerValidationService } from '../runner-validation.js';
import { acquireServerAccount, type ServerAccountLease } from '../server-account-lease.js';
import { TURN_SECONDS, type ChatSelection } from './contracts.js';
import { accountSource, type AnswerSource, type ChatCredit, type Tried } from './credit.js';
import type { ChatRunner, EngineCapabilities } from './runner.js';

export interface EngineStatus {
  engine: Engine;
  available: boolean;
  reason: string | null;
  images: boolean;
  documents: boolean;
  web_search: boolean;
  models: Array<{ id: string; label: string; efforts: string[]; default_effort: string | null }>;
}

export class ChatEngines {
  private readonly backends;
  constructor(
    private readonly ctx: RouteContext,
    private readonly runner: ChatRunner,
    private readonly credit: ChatCredit,
  ) {
    this.backends = createGatewayBackends(ctx);
  }

  /** Engines that are switched off fleet-wide do not appear at all. */
  async status(): Promise<EngineStatus[]> {
    const flags = await readFleetEngineState(this.ctx.db);
    const [capabilities, accounts] = [await this.runner.capabilities(), new ProviderAccountsService(this.ctx.db, this.ctx.keyring)];
    return Promise.all(
      ENGINES.filter((engine) => flags[engine]).map(async (engine) => {
        const can: EngineCapabilities | undefined = capabilities?.[engine];
        const models = (await this.backends.get(engine).models.catalog()).map((model) => {
          const entry = registryEntry(engine, model.id);
          return {
            id: model.id,
            label: entry?.label ?? model.display_name,
            efforts: can?.efforts === false ? [] : [...(entry?.efforts ?? [])],
            default_effort: can?.efforts === false ? null : (entry?.defaultEffort ?? null),
          };
        });
        const reason = !can?.available
          ? 'runner_unreachable'
          : (await accounts.countLeasable(engine)) === 0 && !(await this.credit.ready(engine))
            ? 'no_account'
            : !models.length
              ? 'no_model'
              : null;
        return {
          engine, available: !reason, reason, models,
          images: !!can?.images, documents: !!can?.documents, web_search: !!can?.web_search,
        };
      }),
    );
  }

  /** The user's own default while it still exists, else the first engine's. */
  async preferred(engines: readonly EngineStatus[], wanted: ChatSelection | null): Promise<ChatSelection | null> {
    const usable = engines.filter((engine) => engine.available);
    if (wanted && usable.some((engine) => engine.engine === wanted.engine && engine.models.some((model) => model.id === wanted.model))) return wanted;
    const first = usable[0];
    if (!first) return null;
    const fallback = await this.backends.get(first.engine).models.resolve(undefined).catch(() => first.models[0]!.id);
    // The engine default names a model line; a chat starts with that line's newest model (the catalog is newest first).
    const family = registryEntry(first.engine, fallback)?.family;
    const newest = family ? first.models.find((model) => registryEntry(first.engine, model.id)?.family === family) : undefined;
    return { engine: first.engine, model: newest?.id ?? fallback, effort: null };
  }

  /** The selection as it will run: a known model of a switched-on engine and an effort that model has. */
  async resolve(selection: ChatSelection): Promise<ChatSelection> {
    if (!(await readFleetEngineState(this.ctx.db))[selection.engine])
      throw new ConflictError('This engine is switched off', 'engine_disabled');
    const model = await this.backends.get(selection.engine).models.resolve(selection.model);
    const efforts = registryEntry(selection.engine, model)?.efforts ?? [];
    if (selection.effort && !efforts.includes(selection.effort))
      throw new ValidationError(`This model has no effort "${selection.effort}"`, { param: 'selection.effort' });
    return { engine: selection.engine, model, effort: selection.effort };
  }

  /** Who answers next: the API credit while it is switched on and lasts, then a subscription account. */
  async source(selection: ChatSelection, prefer: number | null, tried: Tried, hold?: string): Promise<AnswerSource> {
    if (!tried.credit && (await this.credit.ready(selection.engine))) return this.credit.open(hold);
    return accountSource(await this.lease(selection, prefer, tried.accounts));
  }

  /** The account that answered last keeps the conversation while it can; `exclude` already refused. */
  async lease(selection: ChatSelection, prefer: number | null, exclude: readonly number[]): Promise<ServerAccountLease> {
    const { db, keyring, env } = this.ctx;
    const { engine, model } = selection;
    requireOwnerRuntime(db).assertOwner();
    const renewal = engine === 'grok' ? createGrokAuthOwner : engine === 'kimi' ? createKimiAuthOwner : undefined;
    const lease = await acquireServerAccount(
      {
        db,
        accounts: new ProviderAccountsService(db, keyring),
        validation: createRunnerValidationService({ db, keyring }),
        ...(renewal ? { owner: renewal({ db, keyring, runner: createRunnerClient({ env }) }) } : {}),
      },
      engine,
      { minValiditySeconds: TURN_SECONDS + 300, kimiExpiresAt: engine === 'kimi', model, exclude, ...(prefer ? { prefer } : {}) },
    );
    if (!lease) throw new ServiceUnavailableError('No provider account is available', 'account_unavailable');
    return lease;
  }

  /** For many turns side by side: a middle model instead of a large one, where the engine has one. */
  async worker(selection: ChatSelection): Promise<ChatSelection> {
    const models = await this.backends.get(selection.engine).models.catalog(), tier = (id: string) => registryEntry(selection.engine, id)?.tier ?? 0;
    const middle = models.map((model) => model.id).find((id) => tier(id) === 3);
    const model = middle && tier(selection.model) > 3 ? middle : selection.model;
    return { engine: selection.engine, model, effort: registryEntry(selection.engine, model)?.efforts?.includes('medium') ? 'medium' : null };
  }

  /** For a spoken answer: the same model with as little thinking as it takes. */
  quick(selection: ChatSelection): ChatSelection {
    const efforts = registryEntry(selection.engine, selection.model)?.efforts ?? [];
    return { ...selection, effort: ['none', 'minimal', 'low'].find((effort) => (efforts as readonly string[]).includes(effort)) ?? selection.effort };
  }

  /** A model for small side jobs: the cheapest one this engine offers. */
  async smallest(engine: Engine): Promise<string | null> {
    const models = await this.backends.get(engine).models.catalog();
    const tier = (id: string) => registryEntry(engine, id)?.tier ?? 9;
    return models.map((model) => model.id).sort((a, b) => tier(a) - tier(b))[0] ?? null;
  }
}
