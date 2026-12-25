/**
 * Renewal probe for refused monthly API credits.
 *
 * A key whose credit the provider refused sits in the last tier of the request
 * order, so while other keys answer nothing would ever try it again before the
 * configured reset day, and the configured day may be wrong (plans renew on
 * their own date). This worker owns one obligation per active, not-invalid
 * key of a probed provider (OpenAI, Anthropic) with a refusal in its current cycle: the first probe
 * `CREDIT_PROBE_FIRST_DELAY_MS` after the refusal, then every
 * `CREDIT_PROBE_INTERVAL_MS`. A probe that succeeds records the renewal
 * (`ProviderApiKeyService.recordCreditRenewal`), which starts a new cycle and
 * learns the reset day; the obligation then disappears with the refusal. The
 * provider's engine master switch suspends the probes.
 */
import type { FastifyInstance } from 'fastify';
import type { Dispatcher } from 'undici';
import { requireOwnerRuntime } from '../control-plane/state/runtime.js';
import type { OwnerStateSnapshot } from '../control-plane/state/store.js';
import type { Database } from '../db/client.js';
import type { Env } from '../env.js';
import type { Keyring } from '../security/keyring.js';
import { ENGINE_DISABLED_FLAGS } from '../services/engine-switch.js';
import { createUpstreamAgent, upstreamConfigFromEnv } from '../services/gateway-upstream/client.js';
import { isProbeProvider, probeCreditRenewal } from '../services/gateway-upstream/credit-probe.js';
import { PROVIDERS, isProviderId } from '../services/gateway-upstream/providers.js';
import { ProviderApiKeyService } from '../services/provider-api-keys.js';
import { creditView } from '../services/provider-credit/state.js';
import { isTruthyFlagValue } from '../services/settings.js';
import { createOwnerWorker, type OwnerWorkObligation, type OwnerWorkResult } from './owner-worker.js';

/** After the refusal's own cooldown (300 s) has long passed. */
export const CREDIT_PROBE_FIRST_DELAY_MS = 10 * 60_000;
export const CREDIT_PROBE_INTERVAL_MS = 30 * 60_000;

const OBLIGATION_PREFIX = 'credit-probe:';

/** One obligation per refused credit that a probe can check. */
export function creditProbeObligations(snapshot: OwnerStateSnapshot, now: number): OwnerWorkObligation[] {
  const at = new Date(now);
  const work: OwnerWorkObligation[] = [];
  for (const row of snapshot.table('providerApiKeys').all()) {
    if (!isProviderId(row.provider) || !isProbeProvider(row.provider)) continue;
    if (row.state !== 'active' || row.verificationState === 'invalid') continue;
    if (isTruthyFlagValue(snapshot.setting(ENGINE_DISABLED_FLAGS[PROVIDERS[row.provider].engine]))) continue;
    const refusedAt = creditView(row, null, at)?.exhaustedAt;
    if (!refusedAt) continue;
    work.push({
      key: `${OBLIGATION_PREFIX}${row.id}`,
      dueAt: Date.parse(refusedAt) + CREDIT_PROBE_FIRST_DELAY_MS,
      revision: `${refusedAt}|${row.creditAdjustedAt ?? ''}`,
    });
  }
  return work;
}

export interface CreditProbeRunner {
  run(obligation: OwnerWorkObligation): Promise<OwnerWorkResult>;
  close(): Promise<void>;
}

export function createCreditProbeRunner(
  db: Database,
  keyring: Keyring,
  env: Partial<Env>,
  log: { info?: (obj: unknown, msg: string) => void },
  options: { dispatcher?: Dispatcher } = {},
): CreditProbeRunner {
  const config = upstreamConfigFromEnv(env);
  const keys = new ProviderApiKeyService({ db, keyring, policy: config.policy });
  let agent: Dispatcher | null = options.dispatcher ?? null;
  const dispatcher = () => (agent ??= createUpstreamAgent(config));
  return {
    async run(obligation) {
      const id = Number(obligation.key.slice(OBLIGATION_PREFIX.length));
      // Still due? The refusal may have ended (reset day, correction) since the selection.
      const still = creditProbeObligations(requireOwnerRuntime(db).state.snapshot(), Date.now()).some((work) => work.key === obligation.key);
      if (!still) return { observed: true };
      const candidate = await keys.secret(id);
      if (!candidate) return { observed: true };
      const result = await probeCreditRenewal(dispatcher(), candidate.provider, candidate.baseUrl, candidate.key);
      log.info?.({ provider_key_id: id, outcome: result.outcome, reason: result.reason }, 'provider key credit probe');
      if (result.outcome === 'renewed' && (await keys.recordCreditRenewal(id, { source: 'probe' }))) return;
      return { retryAfterMs: CREDIT_PROBE_INTERVAL_MS };
    },
    async close() {
      if (agent && !options.dispatcher) await (agent as { close?: () => Promise<void> }).close?.();
      agent = null;
    },
  };
}

export function startProviderCreditProbeWorker(app: FastifyInstance, db: Database, env: Env, keyring: Keyring): void {
  const runner = createCreditProbeRunner(db, keyring, env, app.log);
  const worker = createOwnerWorker(requireOwnerRuntime(db), {
    name: 'provider-credit-probe',
    tables: ['providerApiKeys', 'versions'],
    select: creditProbeObligations,
    run: (obligation) => runner.run(obligation),
    error: (error) => app.log.warn({ err: error }, 'provider key credit probe failed'),
  });
  app.addHook('onClose', async () => {
    await worker.close();
    await runner.close();
  });
}
