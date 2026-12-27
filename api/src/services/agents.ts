import { isDeepStrictEqual } from 'node:util';
import { versions } from '../db/schema.js';
import { mutateOwnerState, ownerRuntimeFor } from '../control-plane/state/runtime.js';
import type { OwnerStateSnapshot } from '../control-plane/state/store.js';
import { stageDelete } from '../control-plane/state/rows.js';
import {
  newestAgentDocument,
  prunableAgentDocuments,
  servedAgentDocument,
  stageAgentDocumentMode,
  pruneAgentDocuments,
} from '../control-plane/state/agent-documents.js';
import { adminAudit } from '../control-plane/state/admin.js';
import { eq } from 'drizzle-orm';
import type { Database } from '../db/client.js';
import { agentsDocuments } from '../db/schema.js';
import { NotFoundError, ValidationError } from '../http/errors.js';
import { ENGINES, ENGINE_CODEX, type Engine, parseEngine } from '../util/engine.js';
import { nowIso } from '../util/timestamp.js';
import { wsPublisher } from '../ws/publisher.js';
import {
  agentPolicyCatalog,
  renderAgentPolicyBase,
  type AgentPolicyComposition,
} from './agent-policy-composer.js';
import { assertExpectedRevision } from './document-revision.js';
import { sha256Hex } from '../security/hash.js';

export const AGENTS_MODE_LATEST = 'latest';
export const AGENTS_MODE_LOCKED = 'locked';
const MAX_BACKUP_LIMIT = 200;

function stateRowId(engine: Engine): number {
  return { codex: 1, claude: 2, grok: 3, kimi: 4 }[engine];
}


export interface AgentsVersionPayload {
  id: number;
  sha256: string;
  updated_at: string;
  created_at: string;
  size_bytes: number;
  is_latest: boolean;
  is_active: boolean;
  is_served: boolean;
  builder_mode: boolean;
}

export interface AgentsDocumentBody {
  id: number;
  sha256: string;
  updated_at: string;
  size_bytes: number;
  content: string;
  builder_state: AgentPolicyComposition | null;
}

export interface AgentsAdminView {
  status: 'ok' | 'missing';
  mode: string;
  engine: Engine;
  active_id: number | null;
  served_id: number | null;
  latest_id: number | null;
  /** The version the next edit starts from; an editor sends it back as `expected_revision`. */
  revision: string | null;
  backup_limit: number | null;
  /** How many versions the retention limit counts: all but those an engine or a host is held to. */
  prunable_count: number;
  sha256?: string;
  updated_at?: string | null;
  size_bytes?: number;
  content?: string;
  builder_state?: AgentPolicyComposition | null;
  /** The newest version in full, only while hosts are locked to an older one: the fields above are theirs. */
  newest?: AgentsDocumentBody;
  builder_catalog: ReturnType<typeof agentPolicyCatalog>;
  versions: AgentsVersionPayload[];
}

export interface AgentsStoreResult {
  status: 'created' | 'unchanged';
  version_id: number;
  sha256: string;
  updated_at: string;
  size_bytes: number;
  pruned_count: number;
}

/** What the next store replaces, named by its id: versions are never edited in place. */
const rulesRevision = (state: OwnerStateSnapshot, engine: Engine): string | null => {
  const newest = newestAgentDocument(state, engine);
  return newest ? String(newest.id) : null;
};

function assertSha(sha: unknown, allowNull = true): void {
  if (sha === null || sha === undefined) {
    if (allowNull) return;
    throw new ValidationError('sha256 is required', { param: 'sha256' });
  }
  if (typeof sha !== 'string') {
    throw new ValidationError('sha256 must be a string', { param: 'sha256' });
  }
  const v = sha.trim().toLowerCase();
  if (v === '' && allowNull) return;
  if (!/^[a-f0-9]{64}$/.test(v)) {
    throw new ValidationError('sha256 must be 64 hex characters', { param: 'sha256' });
  }
}

export class AgentsService {
  constructor(
    private readonly db: Database,
    private readonly backupLimitGetter: () => Promise<number | null> = async () => null,
  ) {}

  /**
   * Locate the row currently served for the given engine, honoring the
   * locked mode and falling back to latest-by-engine, then latest-any.
   */
  private async resolveServed(
    engine: Engine = ENGINE_CODEX,
  ): Promise<typeof agentsDocuments.$inferSelect | null> {
    const owner = ownerRuntimeFor(this.db);
    owner.assertOwner();
    const metadata = servedAgentDocument(owner.state.snapshot(), engine);
    if (!metadata) return null;
    const body = owner.state.snapshot().content('agentsDocuments', metadata.id, 'body');
    if (typeof body !== 'string') throw new Error('Current agent document missing from owner state');
    return { ...metadata, body };
  }

  /** The newest version in full when hosts are locked to an older one, which is what `served` holds then. */
  private newerThan(servedId: number, engine: Engine): AgentsDocumentBody | undefined {
    const state = ownerRuntimeFor(this.db).state.snapshot(),
      newest = newestAgentDocument(state, engine);
    if (!newest || newest.id === servedId) return undefined;
    const body = state.content('agentsDocuments', newest.id, 'body');
    if (typeof body !== 'string') throw new Error('Newest agent document missing from owner state');
    return {
      id: newest.id,
      sha256: newest.sha256 ?? sha256Hex(body),
      updated_at: newest.updatedAt,
      size_bytes: Buffer.byteLength(body, 'utf8'),
      content: body,
      builder_state: (newest.builderState as AgentPolicyComposition | null) ?? null,
    };
  }

  private async readState(engine: Engine = ENGINE_CODEX): Promise<{
    id: number;
    mode: string;
    activeDocumentId: number | null;
    engine: string;
  }> {
    const id = stateRowId(engine);
    const owner = ownerRuntimeFor(this.db);
    owner.assertOwner();
    const row = owner.state.snapshot().table('agentsDocumentState').get(id);
    return row ?? { id, mode: AGENTS_MODE_LATEST, activeDocumentId: null, engine };
  }

  private async writeState(
    mode: string,
    activeId: number | null,
    engine: Engine = ENGINE_CODEX,
  ): Promise<void> {
    const owner = ownerRuntimeFor(this.db);
    await mutateOwnerState(owner, {
      kind: 'agents.mode',
      payload: { mode, activeId, engine },
      prepare: (ctx) => {
        stageAgentDocumentMode(ctx, engine, mode, activeId);
        adminAudit(ctx, 'agents.mode', { engine, mode, active_id: activeId });
        return null;
      },
    });
    return;
  }

  private async listVersions(limit = 50): Promise<(typeof agentsDocuments.$inferSelect)[]> {
    const owner = ownerRuntimeFor(this.db);
    owner.assertOwner();
    const state = owner.state.snapshot();
    return state
      .table('agentsDocuments')
      .all()
      .slice()
      .sort((a, b) => b.id - a.id)
      .slice(0, Math.max(1, Math.min(limit, 200)))
      .map((row) => {
        const body = state.content('agentsDocuments', row.id, 'body');
        if (typeof body !== 'string') throw new Error('Agent version missing from owner state');
        return { ...row, body };
      });
  }

  async adminFetch(engine: Engine = ENGINE_CODEX): Promise<AgentsAdminView> {
    const state = await this.readState(engine);
    const latestRows = await this.listVersions(1);
    const latest = latestRows[0] ?? null;
    const served = await this.resolveServed(engine);
    const versions = await this.listVersions(50);
    const backupLimit = await this.backupLimitGetter();
    const snapshot = ownerRuntimeFor(this.db).state.snapshot();
    const revision = rulesRevision(snapshot, engine);
    const prunableCount = prunableAgentDocuments(snapshot).length;

    const versionPayloads = versions.map(
      (v): AgentsVersionPayload => ({
        id: v.id,
        sha256: v.sha256 ?? sha256Hex(v.body),
        updated_at: v.updatedAt,
        created_at: v.createdAt,
        size_bytes: Buffer.byteLength(v.body, 'utf8'),
        is_latest: latest !== null && latest.id === v.id,
        is_active: state.activeDocumentId !== null && state.activeDocumentId === v.id,
        is_served: served !== null && served.id === v.id,
        builder_mode: v.builderState !== null,
      }),
    );

    if (served === null) {
      return {
        status: 'missing',
        mode: state.mode,
        engine,
        active_id: state.activeDocumentId,
        served_id: null,
        latest_id: latest ? latest.id : null,
        revision,
        backup_limit: backupLimit,
        prunable_count: prunableCount,
        builder_state: null,
        builder_catalog: agentPolicyCatalog(),
        versions: versionPayloads,
      };
    }

    const newest = this.newerThan(served.id, engine);
    return {
      status: 'ok',
      mode: state.mode,
      engine,
      active_id: state.activeDocumentId,
      served_id: served.id,
      latest_id: latest ? latest.id : null,
      revision,
      backup_limit: backupLimit,
      prunable_count: prunableCount,
      sha256: served.sha256 ?? sha256Hex(served.body),
      updated_at: served.updatedAt,
      size_bytes: Buffer.byteLength(served.body, 'utf8'),
      content: served.body,
      builder_state: (served.builderState as AgentPolicyComposition | null) ?? null,
      ...(newest ? { newest } : {}),
      builder_catalog: agentPolicyCatalog(),
      versions: versionPayloads,
    };
  }

  async adminFetchVersion(
    versionId: number,
    engine: Engine = ENGINE_CODEX,
  ): Promise<AgentsVersionPayload & { content: string; builder_state: AgentPolicyComposition | null }> {
    if (!versionId || versionId <= 0) {
      throw new ValidationError('version_id is required', { param: 'version_id' });
    }
    const rows = await this.db
      .select()
      .from(agentsDocuments)
      .where(eq(agentsDocuments.id, versionId))
      .limit(1);
    const row = rows[0];
    if (!row) throw new ValidationError('version_id not found', { param: 'version_id' });

    const state = await this.readState(engine);
    const latestRows = await this.listVersions(1);
    const latest = latestRows[0] ?? null;
    const served = await this.resolveServed(engine);

    return {
      id: row.id,
      sha256: row.sha256 ?? sha256Hex(row.body),
      updated_at: row.updatedAt,
      created_at: row.createdAt,
      size_bytes: Buffer.byteLength(row.body, 'utf8'),
      is_latest: latest !== null && latest.id === row.id,
      is_active: state.activeDocumentId !== null && state.activeDocumentId === row.id,
      is_served: served !== null && served.id === row.id,
      content: row.body,
      builder_mode: row.builderState !== null,
      builder_state: (row.builderState as AgentPolicyComposition | null) ?? null,
    };
  }

  compose(composition: unknown): ReturnType<typeof renderAgentPolicyBase> {
    return renderAgentPolicyBase(composition);
  }

  async storeComposition(
    composition: unknown,
    sourceHostId: number | null = null,
    rawEngine: unknown = ENGINE_CODEX,
    expectedRevision?: unknown,
  ): Promise<AgentsStoreResult> {
    const rendered = renderAgentPolicyBase(composition);
    const engine: Engine = parseEngine(rawEngine, ENGINE_CODEX);
    return await this.storeDocument(
      rendered.content,
      rendered.sha256,
      sourceHostId,
      engine,
      rendered.composition,
      expectedRevision,
    );
  }

  async store(
    content: unknown,
    providedSha: unknown,
    sourceHostId: number | null = null,
    rawEngine: unknown = ENGINE_CODEX,
    /** See document-revision.ts. */
    expectedRevision?: unknown,
  ): Promise<AgentsStoreResult> {
    if (typeof content !== 'string') {
      throw new ValidationError('content is required', { param: 'content' });
    }
    assertSha(providedSha, true);
    const engine: Engine = parseEngine(rawEngine, ENGINE_CODEX);
    const body = content;
    const sha = sha256Hex(body);
    if (
      typeof providedSha === 'string' &&
      providedSha.trim() !== '' &&
      providedSha.trim().toLowerCase() !== sha
    ) {
      throw new ValidationError('sha256 does not match AGENTS.md contents', { param: 'sha256' });
    }
    return await this.storeDocument(body, sha, sourceHostId, engine, null, expectedRevision);
  }

  private async storeDocument(
    body: string,
    sha: string,
    sourceHostId: number | null,
    engine: Engine,
    builderState: AgentPolicyComposition | null,
    expectedRevision: unknown,
  ): Promise<AgentsStoreResult> {
    const owner = ownerRuntimeFor(this.db);
    const limit = await this.backupLimitGetter();
    let id = 0,
      pruned = 0;
    const result = (await mutateOwnerState(owner, {
      kind: 'agents.store',
      payload: { sha, engine, sourceHostId },
      prepare: (ctx) => {
        assertExpectedRevision(expectedRevision, rulesRevision(ctx.snapshot, engine));
        const existing = [...ctx.snapshot.table('agentsDocuments').by('engine', engine)].sort(
          (a, b) => b.id - a.id,
        )[0];
        if (
          existing &&
          existing.sha256 === sha &&
          isDeepStrictEqual(existing.builderState ?? null, builderState)
        )
          return {
            status: 'unchanged',
            version_id: existing.id,
            sha256: sha,
            updated_at: existing.updatedAt,
            size_bytes: Buffer.byteLength(body),
            pruned_count: 0,
          };
        const now = nowIso(),
          row = {
            sha256: sha,
            body,
            builderState: builderState as Record<string, unknown> | null,
            sourceHostId,
            engine,
            createdAt: now,
            updatedAt: now,
          };
        ctx.write(async (tx) => {
          const inserted = await tx.insert(agentsDocuments).values(row);
          id = Number(inserted[0].insertId);
          ctx.draft.upsert('agentsDocuments', { id, ...row });
          if (limit && limit > 0) pruned = pruneAgentDocuments(ctx, limit, id);
        });
        adminAudit(ctx, 'agents.stored', () => ({ engine, version_id: id, sha256: sha }));
        return () => ({
          status: 'created',
          version_id: id,
          sha256: sha,
          updated_at: now,
          size_bytes: Buffer.byteLength(body),
          pruned_count: pruned,
        });
      },
    })) as unknown as AgentsStoreResult;
    if (result.status !== 'unchanged')
      wsPublisher.publish('agents.stored', { engine, version_id: result.version_id, sha256: sha });
    return result;
  }

  async setServeMode(
    rawMode: unknown,
    versionId: number | null,
    rawEngine: unknown = ENGINE_CODEX,
  ): Promise<AgentsAdminView> {
    const mode = typeof rawMode === 'string' ? rawMode.trim().toLowerCase() : '';
    if (mode !== AGENTS_MODE_LATEST && mode !== AGENTS_MODE_LOCKED) {
      throw new ValidationError('mode must be latest or locked', { param: 'mode' });
    }
    const engine: Engine = parseEngine(rawEngine, ENGINE_CODEX);
    if (mode === AGENTS_MODE_LATEST) {
      await this.writeState(AGENTS_MODE_LATEST, null, engine);
      // Unlocking changes what every host is served when the lock pinned an
      // older version; communicator owners must resynchronize like on a lock.
      wsPublisher.publish('agents.stored', { engine, mode: AGENTS_MODE_LATEST });
      return await this.adminFetch(engine);
    }
    if (versionId === null || versionId <= 0) {
      throw new ValidationError('version_id is required to lock', { param: 'version_id' });
    }
    const target = await this.db
      .select()
      .from(agentsDocuments)
      .where(eq(agentsDocuments.id, versionId))
      .limit(1);
    if (!target[0]) {
      throw new ValidationError('version_id not found', { param: 'version_id' });
    }
    if (target[0].engine !== engine) {
      throw new ValidationError('version_id belongs to another engine', { param: 'version_id' });
    }
    await this.writeState(AGENTS_MODE_LOCKED, versionId, engine);
    wsPublisher.publish('agents.stored', { engine, version_id: versionId, mode: 'locked' });
    return await this.adminFetch(engine);
  }

  async revertVersion(versionId: number, rawEngine: unknown = ENGINE_CODEX): Promise<AgentsAdminView> {
    if (!versionId || versionId <= 0) {
      throw new ValidationError('version_id is required', { param: 'version_id' });
    }
    const engine: Engine = parseEngine(rawEngine, ENGINE_CODEX);
    const rows = await this.db
      .select()
      .from(agentsDocuments)
      .where(eq(agentsDocuments.id, versionId))
      .limit(1);
    const source = rows[0];
    if (!source) throw new ValidationError('version_id not found', { param: 'version_id' });

    const body = source.body;
    const sha = source.sha256 ?? sha256Hex(body);
    const nowTs = nowIso();
    const owner = ownerRuntimeFor(this.db);
    let newId = 0;
    await mutateOwnerState(owner, {
      kind: 'agents.revert',
      payload: { versionId, engine },
      prepare: (ctx) => {
        if (!ctx.snapshot.table('agentsDocuments').get(source.id))
          throw new ValidationError('version_id not found', { param: 'version_id' });
        const row = {
          sha256: sha,
          body,
          builderState: source.builderState ?? null,
          sourceHostId: null,
          engine,
          createdAt: nowTs,
          updatedAt: nowTs,
        };
        ctx.write(async (tx) => {
          const inserted = await tx.insert(agentsDocuments).values(row);
          newId = Number(inserted[0].insertId);
          ctx.draft.upsert('agentsDocuments', { id: newId, ...row });
        });
        stageAgentDocumentMode(ctx, engine, AGENTS_MODE_LATEST, null);
        adminAudit(ctx, 'agents.reverted', () => ({ engine, version_id: newId, reverted_from: versionId }));
        return () => ({ id: newId });
      },
    });
    wsPublisher.publish('agents.stored', {
      engine,
      version_id: newId,
      sha256: sha,
      reverted_from: versionId,
    });
    return this.adminFetch(engine);
  }

  async updateBackupRetention(
    rawLimit: unknown,
  ): Promise<{ backup_limit: number | null; pruned_count: number }> {
    const limit = this.normalizeBackupLimitInput(rawLimit);
    const owner = ownerRuntimeFor(this.db);
    return (await mutateOwnerState(owner, {
        kind: 'agents.retention',
        payload: { limit },
        prepare(ctx) {
          const name = 'agents_backup_limit',
            at = nowIso();
          if (limit === null) stageDelete(ctx, 'versions', name);
          else {
            const value = { name, version: String(limit), updatedAt: at };
            ctx.draft.upsert('versions', value);
            ctx.write((tx) =>
              tx
                .insert(versions)
                .values(value)
                .onDuplicateKeyUpdate({ set: { version: value.version, updatedAt: at } }),
            );
          }
          const pruned = limit !== null && limit > 0 ? pruneAgentDocuments(ctx, limit, null) : 0;
          adminAudit(ctx, 'agents.retention', { backup_limit: limit, pruned_count: pruned }, at);
          return { backup_limit: limit, pruned_count: pruned };
        },
      })) as { backup_limit: number | null; pruned_count: number };
  }

  private normalizeBackupLimitInput(raw: unknown): number | null {
    if (raw === null || raw === undefined || raw === '') return null;
    const asNum = typeof raw === 'number' ? raw : Number(raw);
    if (!Number.isFinite(asNum) || !Number.isInteger(asNum)) {
      throw new ValidationError('backup_limit must be an integer between 0 and 200', {
        param: 'backup_limit',
      });
    }
    if (asNum < 0 || asNum > MAX_BACKUP_LIMIT) {
      throw new ValidationError('backup_limit must be between 0 and 200', { param: 'backup_limit' });
    }
    return asNum === 0 ? null : asNum;
  }

  async deleteVersion(versionId: number, rawEngine: unknown = ENGINE_CODEX): Promise<AgentsAdminView> {
    if (!versionId || versionId <= 0) {
      throw new ValidationError('version_id is required', { param: 'version_id' });
    }
    const engine: Engine = parseEngine(rawEngine, ENGINE_CODEX);
    const owner = ownerRuntimeFor(this.db);
    await mutateOwnerState(owner, {
      kind: 'agents.delete',
      payload: { versionId, engine },
      prepare: (ctx) => {
        // The history is shared, so a version any engine serves must stay.
        if (ENGINES.some((each) => servedAgentDocument(ctx.snapshot, each)?.id === versionId))
          throw new ValidationError('cannot delete the served version', { param: 'version_id' });
        if (!stageDelete(ctx, 'agentsDocuments', versionId))
          throw new NotFoundError('version_id not found', 'version_not_found');
        adminAudit(ctx, 'agents.deleted', { engine, version_id: versionId });
        return null;
      },
    });
    wsPublisher.publish('agents.stored', { engine, deleted_version_id: versionId });
    return this.adminFetch(engine);
  }

}
