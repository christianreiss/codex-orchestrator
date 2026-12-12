import { hostPruneDeadlines } from '../../../src/services/host-pruning.js';
import { createHash, randomUUID } from 'node:crypto';
import mysql from 'mysql2/promise';
import { drizzle } from 'drizzle-orm/mysql2';
import { eq, inArray } from 'drizzle-orm';
import { describe, it, expect, vi } from 'vitest';
import * as schema from '../../../src/db/schema.js';
import { createOwnedControlPlane } from '../../../src/control-plane/bootstrap.js';
import { mutateOwnerState } from '../../../src/control-plane/state/runtime.js';
import { purgeCold, coldPreview, coldClock } from '../../../src/services/server-retention/cold.js';
import { canonicalCommand } from '../../../src/control-plane/commands.js';
import { wsPublisher } from '../../../src/ws/publisher.js';
import { DEFAULT_SERVER_RETENTION, RETENTION_POLICY_KEY, RETENTION_RUN_KEY } from '../../../src/services/server-retention/policy.js';
import { retentionStatus, saveRetentionPolicy, requestRetentionRun, MANUAL_RETENTION_FAMILIES } from '../../../src/services/server-retention/admin.js';
import { runOwnerPortalRetention } from '../../../src/services/server-retention/portal-owner.js';
import { hydrateRetentionIndex, runOwnerHistoryRetention } from '../../../src/services/server-retention/owner.js';
import { encrypt } from '../../../src/security/secret-box.js';
import { readDbConfig } from '../../helpers/test-db.js';
import { loadTestEnv, testKeyring } from '../../helpers/test-keyring.js';

const config = readDbConfig();
describe.skipIf(!config)('retention policy on MySQL', () => {
  it('consumes an open host transport once on restart without inventing a host contact', async () => {
    const pool = mysql.createPool({ ...config!, connectionLimit: 4 });
    const db = drizzle(pool, { schema, mode: 'default' });
    const env = { ...loadTestEnv(), DB_DATABASE: String(config!.database) };
    const contact = new Date(Date.now() - 90 * 86_400_000).toISOString();
    const [insert] = await db.insert(schema.hosts).values({
      fqdn: `transport-${randomUUID()}.fixture.test`, apiKey: randomUUID(), engines: 'codex',
      createdAt: contact, updatedAt: contact, lastContactAt: contact, transportPruneGuard: 'open',
    });
    let plane: Awaited<ReturnType<typeof createOwnedControlPlane>> | undefined;
    const boot = () => createOwnedControlPlane({ pool, handle: drizzle(pool, { schema, mode: 'default' }), env, keyring: testKeyring(), error(err) { throw err; } });
    try {
      const oldest = Date.now();
      plane = await boot();
      const host = plane.runtime.state.snapshot().hosts.get(insert.insertId)!;
      const bound = Date.parse(host.transportPruneGuard!);
      expect(bound).toBeGreaterThanOrEqual(oldest);
      expect(bound).toBeLessThanOrEqual(Date.now());
      expect(host.lastContactAt).toBe(contact);
      expect(hostPruneDeadlines(host, 30, null, 0, null).never_provisioned).toBe(bound + 1_800_001);
      expect(hostPruneDeadlines({ ...host, apiCalls: 1 }, 7, null, 0, null).inactive).toBe(bound + 7 * 86_400_000 + 1);
      await plane.close();
      plane = await boot();
      const [reloaded] = await db.select().from(schema.hosts).where(eq(schema.hosts.id, insert.insertId));
      expect(reloaded).toMatchObject({ transportPruneGuard: host.transportPruneGuard, lastContactAt: contact });
    } finally {
      await plane?.close();
      await db.delete(schema.hosts).where(eq(schema.hosts.id, insert.insertId));
      await pool.end();
    }
  });

  it('starts with automatic cleanup on only when nobody has used the installation yet', async () => {
    const pool = mysql.createPool({ ...config!, connectionLimit: 2 });
    const db = drizzle(pool, { schema, mode: 'default' });
    const env = { ...loadTestEnv(), DB_DATABASE: String(config!.database), AGENT_PORTAL_RETENTION_HOURS: 36 }, at = new Date().toISOString();
    const host = (internalRole: string | null) => ({ fqdn: `${randomUUID()}.fixture.test`, apiKey: randomUUID(), engines: 'codex', internalRole, createdAt: at, updatedAt: at });
    const firstBoot = async (existing: (tx: Parameters<Parameters<typeof db.transaction>[0]>[0]) => Promise<unknown>, stored?: object) => {
      let policy: unknown;
      await db.transaction(async tx => {
        await tx.delete(schema.versions).where(eq(schema.versions.name, RETENTION_POLICY_KEY));
        await tx.delete(schema.adminUsers);
        await tx.delete(schema.hosts);
        await existing(tx);
        if (stored) await tx.insert(schema.versions).values({ name: RETENTION_POLICY_KEY, version: JSON.stringify(stored), updatedAt: at });
        await hydrateRetentionIndex(tx as never, env);
        const [row] = await tx.select().from(schema.versions).where(eq(schema.versions.name, RETENTION_POLICY_KEY));
        policy = JSON.parse(row!.version!);
        tx.rollback();
      }).catch(error => { if (!policy) throw error; });
      return policy;
    };
    try {
      // Boot creates the server's own hosts before this runs.
      expect(await firstBoot(tx => tx.insert(schema.hosts).values(host('advisor')))).toEqual({ audit_days: 14, history_hours: 36, quota_days: 7, armed: true });
      expect(await firstBoot(tx => tx.insert(schema.hosts).values(host(null)))).toMatchObject({ armed: false });
      expect(await firstBoot(tx => tx.insert(schema.adminUsers).values({ name: 'Owner', username: randomUUID(), email: `${randomUUID()}@test.invalid`, passwordHash: 'unused', accessLevel: 'owner', createdAt: at, updatedAt: at }))).toMatchObject({ armed: false });
      expect(await firstBoot(async () => undefined, DEFAULT_SERVER_RETENTION)).toEqual(DEFAULT_SERVER_RETENTION);
    } finally {
      await pool.end();
    }
  });

  it('deletes optional quota history while preserving latest provider readings and usable baselines', async () => {
    const pool=mysql.createPool({...config!,connectionLimit:4}),db=drizzle(pool,{schema,mode:'default'}),keyring=testKeyring();
    const old=new Date(946684800000+Math.floor(Math.random()*86400000)).toISOString(),later='2001-01-01T00:00:00.000Z',now=new Date().toISOString();
    const accounts:number[]=[],graphs:number[]=[];
    let plane:Awaited<ReturnType<typeof createOwnedControlPlane>>|undefined;
    try {
      for(const engine of ['codex','claude']){const [row]=await db.insert(schema.providerAccounts).values({engine,label:randomUUID(),createdAt:now,updatedAt:now}).$returningId();accounts.push(row!.id);}
      await db.insert(schema.chatgptUsageSnapshots).values([{accountId:accounts[0],status:'ok',fetchedAt:old,nextEligibleAt:old,createdAt:old},{accountId:accounts[0],status:'ok',fetchedAt:later,nextEligibleAt:later,createdAt:later},{accountId:accounts[0],status:'error',fetchedAt:now,nextEligibleAt:now,createdAt:now}]);
      await db.insert(schema.claudeUsageSnapshots).values([{accountId:accounts[1],fetchedAt:old,createdAt:old},{accountId:accounts[1],fetchedAt:now,createdAt:now}]);
      for(const fetchedAt of [old,now]) {
        const [a]=await db.insert(schema.dashboardGraphQuotaSnapshots).values({fetchedAt,createdAt:fetchedAt}).$returningId();graphs.push(a!.id);
      }
      plane=await createOwnedControlPlane({pool,handle:db,env:{...loadTestEnv(),DB_DATABASE:String(config!.database)},keyring,error(error){throw error;}});
      for(let i=0;i<5;i++) await mutateOwnerState(plane.runtime,{kind:'test.quota.retention',payload:{},prepare(ctx){ctx.write(async tx=>{await purgeCold(ctx,tx,'quota',{...DEFAULT_SERVER_RETENTION,armed:true});});return null;}});
      expect((await db.select().from(schema.chatgptUsageSnapshots).where(eq(schema.chatgptUsageSnapshots.accountId,accounts[0]!))).map(r=>r.fetchedAt).sort()).toEqual([later,now].sort());
      expect((await db.select().from(schema.claudeUsageSnapshots).where(eq(schema.claudeUsageSnapshots.accountId,accounts[1]!))).map(r=>r.fetchedAt)).toEqual([now]);
      expect(await db.select().from(schema.dashboardGraphQuotaSnapshots).where(eq(schema.dashboardGraphQuotaSnapshots.id,graphs[0]!))).toHaveLength(0);
      expect(await db.select().from(schema.dashboardGraphQuotaSnapshots).where(eq(schema.dashboardGraphQuotaSnapshots.id,graphs[1]!))).toHaveLength(1);
    } finally {
      await plane?.close();
      for(const id of accounts) {await db.delete(schema.chatgptUsageSnapshots).where(eq(schema.chatgptUsageSnapshots.accountId,id));await db.delete(schema.claudeUsageSnapshots).where(eq(schema.claudeUsageSnapshots.accountId,id));await db.delete(schema.providerAccounts).where(eq(schema.providerAccounts.id,id));}
      for(const id of graphs) await db.delete(schema.dashboardGraphQuotaSnapshots).where(eq(schema.dashboardGraphQuotaSnapshots.id,id));
      await pool.end();
    }
  });
  it('drains legacy dashboard quota history once per owner and keeps a fresh owner able to discover imports', async () => {
    const pool = mysql.createPool({ ...config!, connectionLimit: 4 });
    let db = drizzle(pool, { schema, mode: 'default' });
    const keyring = testKeyring(), env = { ...loadTestEnv(), DB_DATABASE: String(config!.database) };
    const [previous] = await db.select().from(schema.versions).where(eq(schema.versions.name, RETENTION_POLICY_KEY));
    const at = new Date(946684800000 + Math.floor(Math.random() * 86400000)).toISOString();
    let plane: Awaited<ReturnType<typeof createOwnedControlPlane>> | undefined;
    try {
      const row = { name: RETENTION_POLICY_KEY, version: JSON.stringify({ ...DEFAULT_SERVER_RETENTION, armed: true }), updatedAt: at };
      await db.insert(schema.versions).values(row).onDuplicateKeyUpdate({ set: row });
      const boot = () => createOwnedControlPlane({ pool, handle: db, env, keyring, error(error) { throw error; } });
      plane = await boot();
      const tracked = (conn: ReturnType<NonNullable<typeof plane>['ownership']['heldConnection']>) => {
        const query = vi.spyOn(conn, 'query'), execute = vi.spyOn(conn, 'execute');
        const firstQuery = query.mock.calls.length, firstExecute = execute.mock.calls.length;
        return () => [...query.mock.calls.slice(firstQuery), ...execute.mock.calls.slice(firstExecute)].some(([q]) =>
          /dashboard_graph_quota_snapshots/i.test(typeof q === 'string' ? q : q.sql));
      };
      const emptyCalls = tracked(plane.ownership.heldConnection());
      await runOwnerHistoryRetention(db, plane.runtime, 'quota', env);
      expect(emptyCalls()).toBe(false);
      await plane.close();
      db = drizzle(pool, { schema, mode: 'default' });
      await db.insert(schema.dashboardGraphQuotaSnapshots).values({ fetchedAt: at, createdAt: at, updatedAt: at });
      plane = await boot();
      expect(await runOwnerHistoryRetention(db, plane.runtime, 'quota', env)).toBeGreaterThan(0);
      expect(await db.select().from(schema.dashboardGraphQuotaSnapshots).where(eq(schema.dashboardGraphQuotaSnapshots.fetchedAt, at))).toHaveLength(0);
      const drainedCalls = tracked(plane.ownership.heldConnection());
      await runOwnerHistoryRetention(db, plane.runtime, 'quota', env);
      expect(drainedCalls()).toBe(false);
    } finally {
      await plane?.close();
      await db.delete(schema.dashboardGraphQuotaSnapshots).where(eq(schema.dashboardGraphQuotaSnapshots.fetchedAt, at));
      await db.delete(schema.versions).where(eq(schema.versions.name, RETENTION_POLICY_KEY));
      if (previous) await db.insert(schema.versions).values(previous);
      await pool.end();
    }
  });
  it('resumes a recorded run after restart and refuses to replay an overwritten status slot', async () => {
    const pool=mysql.createPool({...config!,connectionLimit:4}),keyring=testKeyring();
    let db=drizzle(pool,{schema,mode:'default'});
    const env={...loadTestEnv(),DB_DATABASE:String(config!.database)};
    const saved=await db.select().from(schema.versions).where(eq(schema.versions.name,'server_retention_run_v1'));
    let plane:Awaited<ReturnType<typeof createOwnedControlPlane>>|undefined;
    let previous:ReturnType<typeof retentionStatus>['policy']|undefined;
    try {
      plane=await createOwnedControlPlane({pool,handle:db,env,keyring,error(error){throw error;}});
      const before=retentionStatus(db);previous=before.policy;
      await saveRetentionPolicy(db,{policy:{...previous,armed:true},expected_revision:before.revision});
      // A fresh test run replaces any previous lab-maintenance status.
      await mutateOwnerState(plane.runtime,{kind:'test.retention.reset',payload:{},prepare(ctx){const row={name:'server_retention_run_v1',version:'{}',updatedAt:new Date().toISOString()};ctx.draft.upsert('versions',row);ctx.write(tx=>tx.insert(schema.versions).values(row).onDuplicateKeyUpdate({set:{version:row.version}}));return null;}});
      const id=randomUUID(),revision=retentionStatus(db).revision;
      expect(await requestRetentionRun(db,{client_request_id:id,expected_revision:revision})).toMatchObject({id,status:'running'});
      await plane.close();plane=undefined;
      db=drizzle(pool,{schema,mode:'default'});
      plane=await createOwnedControlPlane({pool,handle:db,env,keyring,error(error){throw error;}});
      expect(MANUAL_RETENTION_FAMILIES.every(f=>plane!.retention.obligations().some(o=>o.key===`history:${f}`&&o.dueAt===0))).toBe(true);
      const progress: string[] = [];
      for (const family of MANUAL_RETENTION_FAMILIES) {
        const stop = family === 'receipts' ? wsPublisher.subscribe(event => progress.push(event.type)) : undefined;
        try {
          await runOwnerPortalRetention(db,plane.runtime,env,{key:`history:${family}`,dueAt:0,revision:'test'});
        } finally {
          stop?.();
        }
      }
      expect(new Set(progress)).toEqual(new Set(['server_retention.changed']));
      for(let i=0;i<30&&retentionStatus(db).run?.status==='running';i++) {
        const next=plane.retention.obligations().filter(o=>MANUAL_RETENTION_FAMILIES.some(f=>o.key===`history:${f}`)).sort((a,b)=>a.dueAt-b.dueAt)[0];
        if(!next||next.dueAt>Date.now()+2000) break;
        await new Promise(resolve=>setTimeout(resolve,Math.max(0,next.dueAt-Date.now())));
        await runOwnerPortalRetention(db,plane.runtime,env,next);
      }
      expect(retentionStatus(db).run).toMatchObject({id,status:'completed'});
      const nextId=randomUUID();
      await requestRetentionRun(db,{client_request_id:nextId,expected_revision:revision});
      await expect(requestRetentionRun(db,{client_request_id:id,expected_revision:revision})).rejects.toMatchObject({code:'retention_run_not_found'});
      expect(retentionStatus(db).run?.id).toBe(nextId);
      await saveRetentionPolicy(db,{policy:previous,expected_revision:retentionStatus(db).revision});
    } finally {
      await plane?.close();
      await db.delete(schema.versions).where(eq(schema.versions.name,'server_retention_run_v1'));
      if(saved.length) await db.insert(schema.versions).values(saved);
      await pool.end();
    }
  });
  it('keeps connection-owned grants, queued work and uncertain daemons despite old history', async () => {
    const pool=mysql.createPool({...config!,connectionLimit:4}),db=drizzle(pool,{schema,mode:'default'}),keyring=testKeyring();
    const ids=[randomUUID(),randomUUID()],old='2000-01-01T00:00:00.000Z',run=randomUUID(),daemon=randomUUID();
    let plane:Awaited<ReturnType<typeof createOwnedControlPlane>>|undefined;
    let userId=0,hostId=0;
    try {
      const [host]=await db.insert(schema.hosts).values({fqdn:randomUUID()+'.test',apiKey:randomUUID(),secure:1,status:'active',engines:'codex,claude,grok,kimi',createdAt:old,updatedAt:old}).$returningId();
      hostId=host!.id;
      const [user]=await db.insert(schema.adminUsers).values({name:'retention fixture',username:randomUUID(),email:randomUUID()+'@test.invalid',passwordHash:'unused',accessLevel:'owner',createdAt:old,updatedAt:old}).$returningId();
      userId=user!.id;
      await db.insert(schema.providerAccountSessions).values(ids.map((id,i)=>({id,hostId:999999,engine:'grok',scopeId:randomUUID(),accountId:999999,ownershipMode:i===0?'connection' as const:'timed' as const,expiresAt:old,createdAt:old})));
      await db.insert(schema.chattySessions).values({userId,generation:1,selection:{engine:'grok',model:null},updatedAt:old});
      await db.insert(schema.chattyRuns).values({id:run,userId,adminSessionId:999999,generation:1,clientMessageId:randomUUID(),requestHash:'0'.repeat(64),status:'queued',inputEnc:'unused',stateEnc:'unused',createdAt:old,updatedAt:old});
      await db.insert(schema.hostDaemonSessions).values({id:daemon,hostId,owner:'test',engine:'grok',username:'test',cwd:'/fixture',title:'unknown',status:'unknown',lastActivityAt:old,createdAt:old});
      const env={...loadTestEnv(),DB_DATABASE:String(config!.database)};
      plane=await createOwnedControlPlane({pool,handle:db,env,keyring,error(error){throw error;}});
      await runOwnerHistoryRetention(db,plane.runtime,'credentials',env);
      await runOwnerHistoryRetention(db,plane.runtime,'chatty',env);
      await runOwnerHistoryRetention(db,plane.runtime,'daemons',env);
      expect(await db.select().from(schema.providerAccountSessions).where(eq(schema.providerAccountSessions.id,ids[0]!))).toHaveLength(1);
      expect(await db.select().from(schema.providerAccountSessions).where(eq(schema.providerAccountSessions.id,ids[1]!))).toHaveLength(0);
      expect((await db.select().from(schema.chattyRuns).where(eq(schema.chattyRuns.id,run)))[0]?.status).toBe('queued');
      expect((await db.select().from(schema.hostDaemonSessions).where(eq(schema.hostDaemonSessions.id,daemon)))[0]?.status).toBe('unknown');
    } finally {
      await plane?.close();
      for(const id of ids) await db.delete(schema.providerAccountSessions).where(eq(schema.providerAccountSessions.id,id));
      await db.delete(schema.chattyRuns).where(eq(schema.chattyRuns.id,run));
      await db.delete(schema.chattySessions).where(eq(schema.chattySessions.userId,userId));
      await db.delete(schema.adminUsers).where(eq(schema.adminUsers.id,userId));
      await db.delete(schema.hostDaemonSessions).where(eq(schema.hostDaemonSessions.id,daemon));
      await db.delete(schema.hosts).where(eq(schema.hosts.id,hostId));
      await pool.end();
    }
  });
  it('deletes aged audit, compacts external results, keeps open effects and parks protected receipts', async () => {
    const pool = mysql.createPool({ ...config!, connectionLimit:4 }), db = drizzle(pool,{schema,mode:'default'});
    const principal = 'test:'+randomUUID(), keyring=testKeyring(), old='2000-01-01T00:00:00.000Z', now=new Date().toISOString();
    const ids = [randomUUID(),randomUUID(),randomUUID()], effect=randomUUID(), action='test.retention.'+randomUUID();
    const policy = { ...DEFAULT_SERVER_RETENTION, armed:true };
    let plane: Awaited<ReturnType<typeof createOwnedControlPlane>> | undefined;
    try {
      await db.insert(schema.logs).values([{action,createdAt:old},{action,createdAt:now},{action,createdAt:'not-a-date'}]);
      await db.insert(schema.controlPlaneCommandReceipts).values(ids.map((id,i)=>({principal,requestId:id,kind:'fixture',requestDigest:'a'.repeat(64),ownerEpoch:randomUUID(),sequence:0n,resultEnc:encrypt(JSON.stringify({value:i}),keyring),createdAt:new Date(Date.now()-100*86400000).toISOString(),replayClass:i===1?'internal':'legacy',resultState:'available'})));
      await db.insert(schema.controlPlaneOutbox).values({id:effect,principal,requestId:ids[2]!,kind:'fixture',target:'fixture',payloadEnc:encrypt('{}',keyring),availableAt:'2099-01-01T00:00:00Z',createdAt:now});
      plane = await createOwnedControlPlane({pool,handle:db,env:{...loadTestEnv(),DB_DATABASE:String(config!.database)},keyring,error(error){throw error;}});
      const sweep=async(family:'auditlogs'|'receipts')=>{
        let n=0;
        await mutateOwnerState(plane!.runtime,{kind:'test.retention',payload:{family},prepare(context){context.write(async tx=>{n=await purgeCold(context,tx,family,policy);});return()=>n;}});
        return n;
      };
      // Preview is read-only and uses exactly the same cold eligibility guards.
      expect((await coldPreview(db,policy)).receipts!.eligible).toBeGreaterThanOrEqual(2);
      await sweep('auditlogs');
      expect((await db.select().from(schema.logs).where(eq(schema.logs.action,action))).map(row=>row.createdAt).sort()).toEqual([now,'not-a-date'].sort());
      await sweep('receipts'); await sweep('receipts');
      const retained=await db.select().from(schema.controlPlaneCommandReceipts).where(eq(schema.controlPlaneCommandReceipts.principal,principal));
      expect(retained.find(r=>r.requestId===ids[0])).toMatchObject({resultState:'expired',resultEnc:null});
      expect(retained.some(r=>r.requestId===ids[1])).toBe(false);
      expect(retained.find(r=>r.requestId===ids[2])).toMatchObject({resultState:'available'});
      await expect(plane.runtime.execute({principal,id:ids[0]!,kind:'fixture',payload:{},authorize(){throw new Error('revoked');},prepare(){throw new Error('must not execute');}})).rejects.toThrow('revoked');
      const clock=await coldClock(db,'receipts',Date.now(),policy);
      expect(clock.past).toBe(true); // Pending effect stays protected rather than repeatedly deleted.
      expect(await sweep('receipts')).toBe(0);
    } finally {
      await plane?.close();
      await db.delete(schema.controlPlaneOutbox).where(eq(schema.controlPlaneOutbox.id,effect));
      await db.delete(schema.controlPlaneCommandReceipts).where(eq(schema.controlPlaneCommandReceipts.principal,principal));
      await db.delete(schema.logs).where(eq(schema.logs.action,action));
      await pool.end();
    }
  });
  it('uses warm receipt pages, preserves protected work, and only notifies the retention view', async () => {
    const pool = mysql.createPool({ ...config!, connectionLimit: 4 }), db = drizzle(pool, { schema, mode: 'default' });
    const keyring = testKeyring(), env = { ...loadTestEnv(), DB_DATABASE: String(config!.database) };
    const principal = 'receipt-test:' + randomUUID(), other = principal + '-other';
    const protectedId = randomUUID(), effect = randomUUID(), expired = randomUUID(), fresh = randomUUID(), invalid = randomUUID();
    const settings = [RETENTION_POLICY_KEY, RETENTION_RUN_KEY];
    const previous = await db.select().from(schema.versions).where(inArray(schema.versions.name, settings));
    const base = Date.now(), day = 86400000, old = new Date(base - 100 * day).toISOString(), payload = { count: 1 };
    const digest = createHash('sha256').update(canonicalCommand({ kind: 'fixture.receipt', payload })).digest('hex');
    const receipt = (id: string, replayClass: string, at: string, who = principal) => ({
      principal: who, requestId: id, kind: 'fixture.receipt', requestDigest: digest, ownerEpoch: randomUUID(),
      sequence: 0n, resultEnc: encrypt('42', keyring), createdAt: at, replayClass, resultState: 'available',
    });
    let plane: Awaited<ReturnType<typeof createOwnedControlPlane>> | undefined;
    let unsubscribe: (() => void) | undefined;
    try {
      await db.delete(schema.versions).where(inArray(schema.versions.name, settings));
      await db.insert(schema.versions).values({ name: RETENTION_POLICY_KEY, version: JSON.stringify({ ...DEFAULT_SERVER_RETENTION, armed: true }), updatedAt: old });
      const legacy = Array.from({ length: 155 }, () => receipt(randomUUID(), 'internal', old));
      const future = Array.from({ length: 6 }, (_, index) => receipt(randomUUID(), 'internal',
        new Date(base - 7 * day + (index + 10) * 1000).toISOString()));
      await db.insert(schema.controlPlaneCommandReceipts).values([...legacy, ...future, receipt(protectedId, 'external', old),
        receipt(protectedId, 'external', old, other), receipt(expired, 'legacy', old.replace(/[.]\d+Z$/, '+00:00')),
        receipt(fresh, 'external', new Date(base).toISOString()), receipt(invalid, 'internal', 'not-a-date')]);
      await db.insert(schema.controlPlaneOutbox).values({ id: effect, principal, requestId: protectedId, kind: 'fixture',
        target: 'fixture', payloadEnc: encrypt('{}', keyring), availableAt: new Date(base + day).toISOString(), createdAt: old });
      plane = await createOwnedControlPlane({ pool, handle: db, env, keyring, error(error) { throw error; } });
      const owner = plane.runtime, connection = plane.ownership.heldConnection();
      const query = vi.spyOn(connection, 'query'), execute = vi.spyOn(connection, 'execute');
      const sql = () => [...query.mock.calls, ...execute.mock.calls].map(([q]) => typeof q === 'string' ? q : q.sql);
      const selects = () => sql().filter(q => /select.+from control_plane_command_receipts force index/is.test(q)).length;
      const events: string[] = [];
      unsubscribe = wsPublisher.subscribe(event => events.push(event.type));
      vi.useFakeTimers({ toFake: ['Date'] });
      const sweep = () => runOwnerHistoryRetention(db, owner, 'receipts', env);
      vi.setSystemTime(base);
      expect(await sweep()).toBe(100);
      vi.setSystemTime(base + 2000);
      // The other class's older page may finish first. The global budget holds.
      const following = [await sweep()];
      vi.setSystemTime(base + 4000);
      following.push(await sweep());
      expect(following.reduce((a,b) => a+b, 0)).toBe(57);
      const warmSelects = selects();
      expect(warmSelects).toBeGreaterThan(0);
      for (let second = 10; second < 16; second++) {
        vi.setSystemTime(base + second * 1000);
        expect(await sweep()).toBe(1);
      }
      expect(selects()).toBe(warmSelects);
      expect(sql().some(q => /(?:insert into|update) .?versions/i.test(q))).toBe(false);
      expect(new Set(events)).toEqual(new Set(['server_retention.changed']));
      const command = (id: string, who = principal) => ({ principal: who, id, kind: 'fixture.receipt',
        payload, authorize() {}, prepare() { throw new Error('Already executed'); } });
      expect(await owner.execute(command(fresh))).toBe(42);
      expect(await owner.execute(command(protectedId))).toBe(42);
      await expect(owner.execute(command(protectedId, other))).rejects.toMatchObject({ code: 'command_result_expired' });
      await expect(owner.execute(command(expired))).rejects.toMatchObject({ code: 'command_result_expired' });
      await expect(owner.execute({ ...command(fresh), payload: { count: 2 } })).rejects.toThrow(/different payload/);
      await expect(owner.execute({ ...command(fresh), authorize() { throw new Error('revoked'); } })).rejects.toThrow('revoked');
      // Release a parked key after its clock went quiet; no unrelated request ID authorizes another principal.
      await mutateOwnerState(owner, { kind: 'fixture.outbox.complete', payload: {}, prepare(ctx) {
        ctx.draft.remove('controlPlaneOutbox', effect);
        ctx.write(tx => tx.update(schema.controlPlaneOutbox).set({ status: 'done', completedAt: new Date().toISOString() }).where(eq(schema.controlPlaneOutbox.id, effect)));
        return null;
      } });
      expect(await sweep()).toBe(1);
      await expect(owner.execute(command(protectedId))).rejects.toMatchObject({ code: 'command_result_expired' });
      const remaining = await db.select().from(schema.controlPlaneCommandReceipts).where(eq(schema.controlPlaneCommandReceipts.principal, principal));
      expect(remaining.filter(row => row.replayClass === 'internal').map(row => row.requestId)).toEqual([invalid]);
      const appendedId = randomUUID(), appendedAt = Date.now();
      await mutateOwnerState(owner, { kind:'fixture.append',payload:{},principal,id:appendedId,prepare() { return 73; } });
      expect(plane.retention.obligations().find(item => item.key === 'history:receipts')?.dueAt).toBeLessThanOrEqual(appendedAt + 14 * day);
      vi.setSystemTime(appendedAt + 14 * day + 1000);
      await sweep();
      // One bounded refill may follow an older queued preview when timestamps cross.
      vi.setSystemTime(appendedAt + 14 * day + 2500);
      await sweep();
      await expect(mutateOwnerState(owner, { kind:'fixture.append',payload:{},principal,id:appendedId,prepare() { return 73; } }))
        .rejects.toMatchObject({ code: 'command_result_expired' });
    } finally {
      vi.useRealTimers();
      unsubscribe?.();
      await plane?.close();
      await db.delete(schema.controlPlaneOutbox).where(eq(schema.controlPlaneOutbox.id, effect));
      await db.delete(schema.controlPlaneCommandReceipts).where(inArray(schema.controlPlaneCommandReceipts.principal, [principal, other]));
      await db.delete(schema.versions).where(inArray(schema.versions.name, settings));
      if (previous.length) await db.insert(schema.versions).values(previous);
      await pool.end();
    }
  });
  it.each(['rolled_back','committed'] as const)('recovers the receipt cursor and manual progress after an ambiguous %s sweep', async outcome => {
    const pool = mysql.createPool({ ...config!, connectionLimit: 4 });
    let db = drizzle(pool, { schema, mode: 'default' });
    const keyring = testKeyring(), env = { ...loadTestEnv(), DB_DATABASE: String(config!.database) };
    const principal = 'receipt-fault:' + randomUUID(), id = randomUUID(), runId = randomUUID(), at = new Date(Date.now() - 100 * 86400000).toISOString();
    const settings = [RETENTION_POLICY_KEY, RETENTION_RUN_KEY];
    const previous = await db.select().from(schema.versions).where(inArray(schema.versions.name, settings));
    let plane: Awaited<ReturnType<typeof createOwnedControlPlane>> | undefined;
    try {
      await db.delete(schema.versions).where(inArray(schema.versions.name, settings));
      await db.insert(schema.versions).values([
        { name: RETENTION_POLICY_KEY, version: JSON.stringify({ ...DEFAULT_SERVER_RETENTION, armed: true }), updatedAt: at },
        { name: RETENTION_RUN_KEY, version: JSON.stringify({ id: runId, status: 'running', started_at: at, families: {}, counts: {} }), updatedAt: at },
      ]);
      await db.insert(schema.controlPlaneCommandReceipts).values({ principal,requestId:id,kind:'fixture',requestDigest:'0'.repeat(64),
        ownerEpoch:randomUUID(),sequence:0n,resultEnc:encrypt('42',keyring),createdAt:at,replayClass:'external',resultState:'available' });
      const boot = () => createOwnedControlPlane({ pool, handle: db, env, keyring, error(error) { throw error; } });
      plane = await boot();
      const connection = plane.ownership.heldConnection(), commit = connection.commit.bind(connection);
      vi.spyOn(connection, 'commit').mockImplementationOnce(async () => {
        if (outcome === 'committed') await commit(); else await connection.rollback();
        throw new Error('test: no COMMIT acknowledgement');
      });
      await expect(runOwnerHistoryRetention(db, plane.runtime, 'receipts', env)).rejects.toThrow();
      expect(plane.ownership.status()).toBe('lost');
      await plane.close();
      db = drizzle(pool, { schema, mode: 'default' });
      plane = await boot();
      const before = await db.select().from(schema.controlPlaneCommandReceipts).where(eq(schema.controlPlaneCommandReceipts.principal, principal));
      expect(before[0]?.resultState).toBe(outcome === 'committed' ? 'expired' : 'available');
      await runOwnerHistoryRetention(db, plane.runtime, 'receipts', env);
      const [after] = await db.select().from(schema.controlPlaneCommandReceipts).where(eq(schema.controlPlaneCommandReceipts.principal, principal));
      expect(after).toMatchObject({ resultEnc: null, resultState: 'expired' });
      expect(retentionStatus(db).run).toMatchObject({ id: runId, counts: { receipts: 1 } });
    } finally {
      await plane?.close();
      await db.delete(schema.controlPlaneCommandReceipts).where(eq(schema.controlPlaneCommandReceipts.principal, principal));
      await db.delete(schema.versions).where(inArray(schema.versions.name, settings));
      if (previous.length) await db.insert(schema.versions).values(previous);
      await pool.end();
    }
  });
  it.skipIf(process.env.TEST_RECEIPT_BENCH !== '1')('measures operator queue latency during a real receipt backlog', async () => {
    const pool = mysql.createPool({ ...config!, connectionLimit: 4 }), db = drizzle(pool, { schema, mode: 'default' });
    const keyring = testKeyring(), env = { ...loadTestEnv(), DB_DATABASE: String(config!.database) };
    const principal = 'receipt-benchmark:' + randomUUID(), at = '2000-01-01T00:00:00.000Z';
    const [previous] = await db.select().from(schema.versions).where(eq(schema.versions.name, RETENTION_POLICY_KEY));
    let plane: Awaited<ReturnType<typeof createOwnedControlPlane>> | undefined;
    try {
      const row = { name: RETENTION_POLICY_KEY, version: JSON.stringify({ ...DEFAULT_SERVER_RETENTION, armed: true }), updatedAt: at };
      await db.insert(schema.versions).values(row).onDuplicateKeyUpdate({ set: row });
      const enc = encrypt('null', keyring), epoch = randomUUID();
      for (let batch = 0; batch < 4; batch++) await db.insert(schema.controlPlaneCommandReceipts).values(
        Array.from({ length: 500 }, () => ({ principal,requestId:randomUUID(),kind:'fixture',requestDigest:'0'.repeat(64),
          ownerEpoch:epoch,sequence:0n,resultEnc:enc,createdAt:at,replayClass:'internal',resultState:'available' })));
      plane = await createOwnedControlPlane({ pool, handle: db, env, keyring, error(error) { throw error; } });
      const latency: number[] = [];
      let removed = 0;
      for (let round = 0; round < 20; round++) {
        const start = performance.now();
        const sweep = runOwnerHistoryRetention(db, plane.runtime, 'receipts', env);
        await mutateOwnerState(plane.runtime, { kind:'fixture.operator.read',payload:{},prepare(ctx) { return ctx.snapshot.revision.epoch; } });
        latency.push(performance.now()-start);
        const changed = await sweep;
        expect(changed).toBeLessThanOrEqual(100);
        removed += changed;
        // The worker yields for one second between real backlog batches.
        if (round !== 19) await new Promise(resolve => setTimeout(resolve, 1010));
      }
      expect(removed).toBe(2000);
      latency.sort((a,b) => a-b);
      console.info('Receipt benchmark', { batches: latency.length, rows: removed, p95OperatorWaitMs: latency[18], maxOperatorWaitMs: latency.at(-1) });
    } finally {
      await plane?.close();
      await db.delete(schema.controlPlaneCommandReceipts).where(eq(schema.controlPlaneCommandReceipts.principal, principal));
      await db.delete(schema.versions).where(eq(schema.versions.name, RETENTION_POLICY_KEY));
      if (previous) await db.insert(schema.versions).values(previous);
      await pool.end();
    }
  }, 60000);
  it('applies a shorter history policy to ended sessions while preserving live and pending sessions', async () => {
    const pool=mysql.createPool({...config!,connectionLimit:4}),db=drizzle(pool,{schema,mode:'default'}),keyring=testKeyring();
    const ids=[randomUUID(),randomUUID(),randomUUID()],old=new Date(Date.now()-3*3600000).toISOString(),future=new Date(Date.now()+86400000).toISOString(),now=new Date().toISOString();
    let hostId=0,plane:Awaited<ReturnType<typeof createOwnedControlPlane>>|undefined;
    try {
      const [host]=await db.insert(schema.hosts).values({fqdn:randomUUID()+'.test',apiKey:randomUUID(),secure:1,status:'active',engines:'codex,claude,grok,kimi',createdAt:now,updatedAt:now}).$returningId();hostId=host!.id;
      await db.insert(schema.agentSessions).values(ids.map((id,i)=>({id,hostId,engine:'codex',username:'root',cwd:'/fixture',invocationKind:'native',status:i===0?'active':'ended',hostAuthFingerprint:'0'.repeat(64),bridgeTokenHash:'0'.repeat(64),bridgeExpiresAt:future,startedAt:old,heartbeatAt:old,endedAt:i===0?null:old,expiresAt:future,createdAt:old,updatedAt:old})));
      await db.insert(schema.agentMessages).values({sessionId:ids[2]!,messageId:randomUUID(),clientMessageId:randomUUID(),contentEnc:encrypt('{}',keyring),status:'queued',nextAttemptAt:future,createdAt:old,updatedAt:old});
      const env={...loadTestEnv(),DB_DATABASE:String(config!.database)};
      plane=await createOwnedControlPlane({pool,handle:db,env,keyring,error(error){throw error;}});
      const previous=retentionStatus(db);
      await saveRetentionPolicy(db,{policy:{...previous.policy,history_hours:1},expected_revision:previous.revision});
      expect(plane.runtime.state.snapshot().sessions.get(ids[0]!)?.expiresAt).toBe(future);
      await runOwnerPortalRetention(db,plane.runtime,env,{key:'history:portal',revision:'test',dueAt:0});
      const retained=await db.select().from(schema.agentSessions).where(eq(schema.agentSessions.hostId,hostId));
      expect(retained.map(r=>r.id).sort()).toEqual([ids[0],ids[2]].sort());
      expect(env.AGENT_PORTAL_RETENTION_HOURS).toBe(24);
      await expect(saveRetentionPolicy(db,{policy:previous.policy,expected_revision:previous.revision})).rejects.toMatchObject({code:'retention_policy_changed'});
      await saveRetentionPolicy(db,{policy:previous.policy,expected_revision:retentionStatus(db).revision});
    } finally {
      await plane?.close();
      await db.delete(schema.agentMessages).where(eq(schema.agentMessages.sessionId,ids[2]!));
      await db.delete(schema.agentSessions).where(eq(schema.agentSessions.hostId,hostId));
      await db.delete(schema.hosts).where(eq(schema.hosts.id,hostId));
      await pool.end();
    }
  });
});
