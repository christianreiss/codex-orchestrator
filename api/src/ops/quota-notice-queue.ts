import {
  addOwnerResponseProof,
  withOwnerBackgroundScope,
  type OwnerRuntime,
} from '../control-plane/state/runtime.js';
import type { StateRow } from '../control-plane/state/catalog.js';
import type { OwnerStateChanges, OwnerStateSnapshot } from '../control-plane/state/store.js';
import { ENGINES, isEngine } from '../util/engine.js';
import { OWNER_WORK_RETRY_MS, type OwnerWorkObligation } from './owner-worker.js';
import type { OwnerMaintenanceCommands } from './owner-maintenance.js';

type Session = Readonly<StateRow<'agentSessions'>>;
type Binding = { id: string; account: number; address: string; engine: string; generation: number };
const usageTables = [
  'chatgptUsageSnapshots',
  'claudeUsageSnapshots',
  'grokUsageSnapshots',
  'kimiUsageSnapshots',
  'quotaEmulationStates',
] as const;

function binding(row?: Session): Binding | undefined {
  if (
    row?.status === 'active' &&
    !row.endedAt &&
    row.providerAccountId &&
    row.agentBusAddressId &&
    isEngine(row.engine)
  )
    return {
      id: row.id,
      account: row.providerAccountId,
      address: row.agentBusAddressId,
      engine: row.engine,
      generation: row.bindingGeneration,
    };
}
function membership<K>(index: Map<K, Set<string>>, key: K, id: string, add: boolean) {
  let ids = index.get(key);
  if (add) {
    if (!ids) index.set(key, (ids = new Set()));
    ids.add(id);
  } else {
    ids?.delete(id);
    if (!ids?.size) index.delete(key);
  }
}

/** One active-session index, one serial drain. A new input replaces only that session's pending
 * generation; successful results never cause candidate rediscovery or cancel a newer retry. */
export function createQuotaNoticeQueue(
  runtime: OwnerRuntime,
  commands: OwnerMaintenanceCommands,
  onError: (error: unknown) => void,
) {
  const members = new Map<string, Binding>();
  const accounts = new Map<number, Set<string>>(),
    engines = new Map<string, Set<string>>(),
    addresses = new Map<string, Set<string>>();
  const ready = new Set<string>(),
    current = new Map<string, OwnerWorkObligation>(),
    retries = new Set<string>();
  const queueKey = 'worker:quota-notices';
  const retryKey = (id: string) => queueKey + ':retry:' + id;
  let revision = 0,
    armed = false,
    closed = false,
    active: Promise<void> | undefined;

  function index(member: Binding, add: boolean) {
    membership(accounts, member.account, member.id, add);
    membership(engines, member.engine, member.id, add);
    membership(addresses, member.address, member.id, add);
    if (add) members.set(member.id, member);
    else members.delete(member.id);
  }
  function queue(id: string) {
    if (retries.delete(id)) runtime.deadlines.cancel(retryKey(id));
    if (!members.has(id)) {
      ready.delete(id);
      current.delete(id);
      return;
    }
    current.set(id, { key: id, dueAt: 0, revision: String(++revision) });
    ready.add(id);
  }
  function retry(work: OwnerWorkObligation, at: number) {
    retries.add(work.key);
    runtime.deadlines.schedule(retryKey(work.key), at, () => {
      if (closed || current.get(work.key) !== work) return;
      retries.delete(work.key);
      ready.add(work.key);
      if (!armed && !active) return dispatch();
    });
  }
  async function drain() {
    // Bound a synchronous all-RAM burst so other sockets and deadlines still get a turn.
    for (let n = 0; !closed && ready.size && n < 32; n++) {
      const id = ready.values().next().value!;
      ready.delete(id);
      const work = current.get(id)!;
      try {
        runtime.assertOwner();
        const result = await withOwnerBackgroundScope(() => {
          // The mutation executor rechecks this before committing a notice after any awaited I/O.
          addOwnerResponseProof(queueKey, () => {
            if (closed || current.get(id) !== work) throw new Error('Quota notice inputs changed');
          });
          return commands.run('quota-notices', work);
        });
        if (closed || current.get(id) !== work) continue;
        if (result && 'observed' in result) current.delete(id);
        else {
          const now = Date.now();
          const at = result && ('retryAt' in result ? result.retryAt : now + result.retryAfterMs);
          if (!at || !Number.isFinite(at) || at <= now)
            throw new Error('Quota notice did not retire or defer its obligation');
          retry(work, at);
        }
      } catch (error) {
        if (closed || current.get(id) !== work) continue;
        retry(work, Date.now() + OWNER_WORK_RETRY_MS);
        onError(error);
      }
    }
  }
  function dispatch() {
    armed = false;
    if (closed || active) return;
    active = Promise.resolve()
      .then(drain)
      .finally(() => {
        active = undefined;
        arm();
      });
    return active;
  }
  function arm() {
    if (closed || armed || active || !ready.size) return;
    armed = true;
    runtime.deadlines.schedule(queueKey, 0, dispatch);
  }
  function published(_snapshot: OwnerStateSnapshot, _persistence: string, changes: OwnerStateChanges) {
    const touched = new Set<string>(),
      changedAccounts = new Set<number>(),
      changedEngines = new Set<string>();
    const touch = (ids?: Iterable<string>) => {
      if (ids) for (const id of ids) touched.add(id);
    };
    let all = false;
    changes.forEach('agentSessions', (before, after) => {
      const id = (after ?? before)?.id;
      if (!id) return;
      const prev = members.get(id),
        next = binding(after);
      if (
        prev?.account === next?.account &&
        prev?.address === next?.address &&
        prev?.engine === next?.engine &&
        prev?.generation === next?.generation
      )
        return;
      if (prev) index(prev, false);
      if (next) index(next, true);
      touched.add(id);
    });
    changes.forEach('agentBusAddresses', (before, after) => {
      if (
        before &&
        after &&
        before.currentSessionId === after.currentSessionId &&
        before.bindingGeneration === after.bindingGeneration &&
        before.archivedAt === after.archivedAt &&
        before.enabled === after.enabled &&
        before.engine === after.engine
      )
        return;
      const id = (after ?? before)?.id;
      if (id) touch(addresses.get(id));
    });
    changes.forEach('providerAccounts', (before, after) => {
      if (
        before &&
        after &&
        before.engine === after.engine &&
        before.label === after.label &&
        before.state === after.state &&
        before.mergedIntoAccountId === after.mergedIntoAccountId
      )
        return;
      const id = (after ?? before)?.id;
      if (id) changedAccounts.add(id);
    });
    for (const table of usageTables)
      changes.forEach(table, (before, after) => {
        if (before?.accountId) changedAccounts.add(before.accountId);
        if (after?.accountId) changedAccounts.add(after.accountId);
      });
    changes.forEach('versions', (before, after) => {
      if (before?.version === after?.version) return;
      const name = (after ?? before)!.name;
      if (name === 'agent_messaging_enabled') all = true;
      else if (name.startsWith('quota_policy_account_'))
        changedAccounts.add(Number(name.slice('quota_policy_account_'.length)));
      else
        for (const engine of ENGINES)
          if (
            name === `quota_policy_${engine}` ||
            name === `quota_emulation_${engine}` ||
            name === `${engine}_engine_disabled`
          )
            changedEngines.add(engine);
    });
    if (all) touch(members.keys());
    for (const engine of changedEngines) touch(engines.get(engine));
    for (const id of changedAccounts) touch(accounts.get(id));
    for (const id of touched) queue(id);
    arm();
  }

  for (const row of runtime.state.snapshot().sessions.by('status', 'active')) {
    const member = binding(row);
    if (member) {
      index(member, true);
      queue(member.id);
    }
  }
  const offState = runtime.state.subscribe(published);
  const offPresence = commands.subscribeSessionPresence((id, generation) => {
    if (members.get(id)?.generation === generation) {
      queue(id);
      arm();
    }
  });
  arm();
  return {
    async close() {
      closed = true;
      offState();
      offPresence();
      runtime.deadlines.cancel(queueKey);
      for (const id of retries) runtime.deadlines.cancel(retryKey(id));
      await active;
    },
  };
}
