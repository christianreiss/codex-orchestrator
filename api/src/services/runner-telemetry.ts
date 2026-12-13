import { ownerRuntimeFor, mutateOwnerState } from '../control-plane/state/runtime.js';
import { versions } from '../db/schema.js';
import type { Database } from '../db/client.js';
import { ENGINE_CODEX, type Engine } from '../util/engine.js';

export type RunnerTelemetryState = 'ok' | 'fail';

export async function writeRunnerTelemetry(
  db: Database,
  engine: Engine,
  state: RunnerTelemetryState,
  checkedAt: string,
): Promise<void> {
  const suffix = engine === ENGINE_CODEX ? '' : `_${engine}`;
  const owner = ownerRuntimeFor(db);
  owner.assertOwner();
  const snapshot = owner.state.snapshot();
  const observed = [
    { name: `runner_state${suffix}`, value: state },
    { name: `runner_last_check${suffix}`, value: checkedAt },
    { name: state === 'ok' ? `runner_last_ok${suffix}` : `runner_last_fail${suffix}`, value: checkedAt },
  ];
  if (
    observed.every(({ name, value }) => {
      const prior = snapshot.settings.get(name);
      return (
        prior && (prior.updatedAt > checkedAt || (prior.version === value && prior.updatedAt === checkedAt))
      );
    })
  )
    return;
  await mutateOwnerState(owner, {
    kind: 'auth.runner.telemetry',
    persistence: owner.state.snapshot().setting(`runner_state${suffix}`) === state ? 'volatile' : 'durable',
    payload: { engine, state, checkedAt },
    prepare(c) {
      const values = [
        { name: `runner_state${suffix}`, version: state, updatedAt: checkedAt },
        { name: `runner_last_check${suffix}`, version: checkedAt, updatedAt: checkedAt },
        {
          name: state === 'ok' ? `runner_last_ok${suffix}` : `runner_last_fail${suffix}`,
          version: checkedAt,
          updatedAt: checkedAt,
        },
      ];
      for (const row of values) {
        const prior = c.snapshot.table('versions').get(row.name);
        if (prior && prior.updatedAt > checkedAt) continue;
        c.draft.upsert('versions', row);
        if (c.persistence !== 'volatile')
          c.write((tx) =>
            tx
              .insert(versions)
              .values(row)
              .onDuplicateKeyUpdate({ set: { version: row.version, updatedAt: row.updatedAt } }),
          );
      }
      return null;
    },
  });
  return;
}

