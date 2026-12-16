import { windowNow } from '../account-view.js';
import { readQuotaExhaustion } from '../quota-exhaustion.js';
import { quotaSnapshot } from '../quota-observation.js';
import { ownerRuntimeFor } from '../../control-plane/state/runtime.js';
import { ProviderAccountsService } from '../provider-accounts.js';
import { readFleetEngineState } from '../engine-switch.js';
import { ENGINES, ENGINE_LABELS } from '../../util/engine.js';
import type { RouteContext } from '../../routes/index.js';

/**
 * Snapshot-only projection: no credentials, sessions, provider calls or account maintenance.
 * Engines switched off fleet-wide are omitted entirely: a suspended engine is
 * not part of the fleet for the companion or the plasmoid, whatever accounts
 * the server keeps for a later re-enable.
 */
export async function companionQuotas(ctx: RouteContext) {
  const owner = ownerRuntimeFor(ctx.db);
  owner.assertOwner();
  const accounts = owner.state.snapshot().accounts.all();
  const enabled = await readFleetEngineState(ctx.db);
  const service = new ProviderAccountsService(ctx.db, ctx.keyring);
  return {
    engines: await Promise.all(
      ENGINES.filter((engine) => enabled[engine]).map(async (engine) => ({
        engine,
        label: ENGINE_LABELS[engine],
        enabled: enabled[engine],
        accounts: await Promise.all(
          accounts
            .filter((a) => a.engine === engine && a.state !== 'removed')
            .sort((a, b) => a.id - b.id)
            .map(async (a) => {
              const usage = await service.usage(a.id, engine);
              const windows =
                engine === 'kimi' && 'windows' in usage ? usage.windows.map(w => ({ ...w, limit_seconds: w.kind === 'five_hour' ? 18000 : w.kind === 'weekly' ? 604800 : null })) : engine === 'grok' && 'current_window' in usage
                  ? usage.current_window
                    ? [
                        {
                          kind: usage.current_window.period ?? 'current',
                          used_percent: usage.current_window.used_percent,
                          resets_at: usage.current_window.resets_at,
                          limit_seconds: null,
                        },
                      ]
                    : []
                  : [
                      {
                        kind: 'short',
                        used_percent: usage.short_used_percent,
                        resets_at: usage.short_resets_at,
                        limit_seconds: 'short_limit_seconds' in usage ? usage.short_limit_seconds : null,
                      },
                      {
                        kind: 'weekly',
                        used_percent: usage.weekly_used_percent,
                        resets_at: usage.weekly_resets_at,
                        limit_seconds: 'weekly_limit_seconds' in usage ? usage.weekly_limit_seconds : null,
                      },
                    ];
              const q = await quotaSnapshot(ctx.db, a.id, engine);
              const marker = { quota_exhausted: await readQuotaExhaustion(ctx.db, a.id) };
              // A refused window reads full (`windowNow`); Kimi's month totals are neither window.
              const shown = windows
                .map((w) => {
                  const slot = engine === 'grok' || w.kind === 'weekly' ? 'long' : w.kind === 'short' || w.kind === 'five_hour' ? 'short' : null;
                  if (!slot) return w;
                  const { used, reset, refused } = windowNow(marker, slot, w.used_percent, w.resets_at, Date.now());
                  return refused ? { ...w, used_percent: used, resets_at: reset } : w;
                })
                .filter((w) => w.used_percent !== null);
              if (q?.short?.source === 'emulated') shown.unshift({ kind: 'emulated_short', used_percent: q.short.used_percent, resets_at: q.short.resets_at, limit_seconds: q.short.limit_seconds });
              return {
                id: a.id,
                label: a.label,
                state: a.state,
                fetched_at: usage.fetched_at,
                stale: usage.stale,
                windows: shown,
              };
            }),
        ),
      })),
    ),
  };
}
