import { AdminMemoryOwned } from './admin-memory-owned.js';
import type { Database } from '../db/client.js';
import { ValidationError } from '../http/errors.js';
import { wsPublisher } from '../ws/publisher.js';
import { MAX_CONTENT_CHARS } from './shared-memories.js';
import {
  hasOwn,
  memoryNodeId,
  normalizeContent,
  normalizePositiveInt,
  toMemoryDetail,
  type MemoryDetail,
  type MemoryScope,
  type UnifiedMemoryRow,
} from './admin-memory-model.js';

export class AdminMemoryLifecycle {
  constructor(private readonly db: Database) {}

  async create(
    scope: MemoryScope,
    input: Record<string, unknown>,
    actorId: number,
  ): Promise<{ status: 'created'; memory: MemoryDetail }> {
    this.assertCreateInput(scope,input);
    const row=await new AdminMemoryOwned(this.db).create(scope,input,actorId);this.publishMutation('created',row);return {status:'created',memory:toMemoryDetail(row,true)};
  }

  async update(
    scope: MemoryScope,
    recordId: number,
    input: Record<string, unknown>,
    actorId: number,
  ): Promise<{ status: 'updated' | 'unchanged'; memory: MemoryDetail }> {
    this.assertMutablePatch(scope,input);
    const result=await new AdminMemoryOwned(this.db).change(scope,recordId,input,actorId);if(result.changed)this.publishMutation('updated',result.row);return {status:result.changed?'updated':'unchanged',memory:toMemoryDetail(result.row,true)};
  }

  async remove(
    scope: MemoryScope,
    recordId: number,
    expectedEtag: unknown,
    actorId: number,
  ): Promise<{ status: 'deleted'; node_id: string; scope: MemoryScope; record_id: number }> {
    const result=await new AdminMemoryOwned(this.db).change(scope,recordId,{expected_etag:expectedEtag},actorId,'deleted');this.publishMutation('deleted',result.row);return {status:'deleted',node_id:memoryNodeId(scope,recordId),scope,record_id:recordId};
  }

  async appendShared(
    recordId: number,
    contentValue: unknown,
    actorId: number,
  ): Promise<{ status: 'appended'; memory: MemoryDetail }> {
    const addition = normalizeContent(contentValue, MAX_CONTENT_CHARS);
    const result=await new AdminMemoryOwned(this.db).change('shared',recordId,{content:addition},actorId,'appended');this.publishMutation('appended',result.row);return {status:'appended',memory:toMemoryDetail(result.row,true)};
  }

  /**
   * Undo one shared-memory replace: write back the body revision `revision`
   * overwrote, as a new revision (the ledger stays append-only, so the restore
   * is itself undoable). Labels are kept. Requires the ETag of the state the
   * operator is looking at, so it never discards a later write.
   */
  async restoreShared(
    recordId: number,
    input: Record<string, unknown>,
    actorId: number,
  ): Promise<{ status: 'restored'; memory: MemoryDetail; restored_from_revision: number }> {
    const revision = normalizePositiveInt(input['revision'], 'revision');
    const result=await new AdminMemoryOwned(this.db).change('shared',recordId,input,actorId,'restored');this.publishMutation('restored',result.row);return {status:'restored',memory:toMemoryDetail(result.row,true),restored_from_revision:revision};
  }

  private assertMutablePatch(scope: MemoryScope, input: Record<string, unknown>): void {
    for (const field of [
      'id',
      'key',
      'slug',
      'node_id',
      'record_id',
      'scope',
      'host_id',
      'project_id',
      'project_slug',
    ]) {
      if (hasOwn(input, field)) throw new ValidationError(`${field} is immutable`, { param: field });
    }
    const allowed =
      scope === 'host'
        ? ['content', 'metadata', 'tags', 'summary', 'engine']
        : scope === 'project'
          ? ['content', 'metadata', 'tags']
          : ['content', 'metadata', 'tags', 'summary', 'title', 'engine'];
    const supplied = allowed.some((field) => hasOwn(input, field));
    if (!supplied) throw new ValidationError('At least one mutable field is required', { param: 'body' });
    for (const key of Object.keys(input)) {
      if (key !== 'expected_etag' && !allowed.includes(key))
        throw new ValidationError(`Unknown or immutable field: ${key}`, { param: key });
    }
  }

  private assertCreateInput(scope: MemoryScope, input: Record<string, unknown>): void {
    const allowed =
      scope === 'host'
        ? ['id', 'key', 'host_id', 'content', 'metadata', 'tags', 'summary', 'engine']
        : scope === 'project'
          ? ['id', 'key', 'project_slug', 'content', 'metadata', 'tags']
          : ['id', 'key', 'slug', 'content', 'title', 'summary', 'metadata', 'tags', 'engine'];
    for (const key of Object.keys(input)) {
      if (!allowed.includes(key))
        throw new ValidationError(`Unknown field for ${scope} memory: ${key}`, { param: key });
    }
    const identityFields = scope === 'shared' ? ['id', 'key', 'slug'] : ['id', 'key'];
    const identities = identityFields
      .filter(
        (field) =>
          hasOwn(input, field) && typeof input[field] === 'string' && String(input[field]).trim() !== '',
      )
      .map((field) =>
        scope === 'shared' ? String(input[field]).trim().toLowerCase() : String(input[field]).trim(),
      );
    if (new Set(identities).size > 1) {
      throw new ValidationError('Memory identity aliases must match', { param: 'id' });
    }
  }

  private publishMutation(
    action: 'created' | 'updated' | 'deleted' | 'appended' | 'restored',
    row: UnifiedMemoryRow,
  ): void {
    const payload = {
      node_id: memoryNodeId(row.scope, row.recordId),
      scope: row.scope,
      record_id: row.recordId,
      id: row.key,
      host_id: row.ownerHostId,
      project_slug: row.projectSlug,
    };
    if (row.scope === 'shared') {
      wsPublisher.publish(
        action === 'created'
          ? 'shared_memory.created'
          : action === 'deleted'
            ? 'shared_memory.deleted'
            : 'shared_memory.changed',
        payload,
      );
    }
    if (row.scope === 'project') {
      wsPublisher.publish(
        action === 'created'
          ? 'project.memory.created'
          : action === 'deleted'
            ? 'project.memory.deleted'
            : 'project.memory.updated',
        payload,
      );
      wsPublisher.publish('project.changed', payload);
    }
    wsPublisher.publish(
      action === 'created' ? 'memory.created' : action === 'deleted' ? 'memory.deleted' : 'memory.changed',
      payload,
    );
  }
}
