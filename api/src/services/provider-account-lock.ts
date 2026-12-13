import { ownerRuntimeFor, type OwnerRuntime } from '../control-plane/state/runtime.js';
import type { PoolConnection } from 'mysql2/promise';
import type { Database } from '../db/client.js';
import { ServiceUnavailableError } from '../http/errors.js';

export interface AccountOwner {
  accountId: number;
  db: Database;
  connection?: PoolConnection;
}

export interface AccountLockSpec {
  /** Names the MySQL lock (`cxx:<engine>:<schemaHash>:<accountId>`) and the 503 code. */
  engine: string;
  /** Human-facing engine name for the pending-refresh message. */
  label: string;
}

/**
 * One per-account lock implementation for the subscription engines whose
 * canonical login is refreshed centrally (Grok, Kimi). Each call keeps its own
 * owner-mode queue, so engines never contend on a shared account id.
 */
export function makeAccountLock(spec: AccountLockSpec) {
  const pending = () =>
    new ServiceUnavailableError(`${spec.label} account refresh is still pending`, `${spec.engine}_refresh_pending`);
  const ownerLocks = new WeakMap<OwnerRuntime, Map<number, Promise<void>>>();

  /** The durable state is the spend fence; this connection lock serializes live owners. */
  return async function withAccountLock<T>(
    db: Database,
    accountId: number,
    operation: (owner: AccountOwner) => Promise<T>,
    deadline = Date.now() + 6000,
  ): Promise<T> {
    const runtime=ownerRuntimeFor(db);
    runtime.assertOwner();
    const locks=ownerLocks.get(runtime)??new Map<number,Promise<void>>();ownerLocks.set(runtime,locks);
    const previous=locks.get(accountId)??Promise.resolve();
    let release!:()=>void;const gate=new Promise<void>(resolve=>{release=resolve;});
    const tail=previous.catch(()=>{}).then(()=>gate);locks.set(accountId,tail);
    let timer:ReturnType<typeof setTimeout>|undefined;
    try {await Promise.race([previous.catch(()=>{}),new Promise<never>((_,reject)=>{timer=setTimeout(()=>reject(pending()),Math.max(1,deadline-Date.now()));})]);clearTimeout(timer);runtime.assertOwner();return await operation({accountId,db});}
    finally {clearTimeout(timer);release();void tail.then(()=>{if(locks.get(accountId)===tail)locks.delete(accountId);});}
  };
}
