import { searchOwnedMemories } from './runtime-knowledge.js';
import { persistAuditLog } from './audit-log.js';
import { mutateOwnerState, ownerRuntimeFor } from '../control-plane/state/runtime.js';
import { stageUpdate } from '../control-plane/state/rows.js';
import type { Json } from '../control-plane/commands.js';
import { randomUUID } from 'node:crypto';
import type { Database } from '../db/client.js';
import { mcpMemories } from '../db/schema.js';
import type { Host } from '../db/schema.js';
import type { Engine } from '../util/engine.js';
import { ValidationError } from '../http/errors.js';
import { nowIso } from '../util/timestamp.js';
import { wsPublisher } from '../ws/publisher.js';
import { parseTags, sortedLowercase, sortedAssoc } from './memory-tags.js';
import { checkMemoryContent, checkMemoryKey, checkMemoryMetadata, checkMemoryTags, type Checked } from './memory-validation.js';

function collect<T>(checked: Checked<T>, field: string, errors: Record<string, string[]>): T {
  if (checked.problems.length) errors[field] = (errors[field] ?? []).concat(checked.problems);
  return checked.value;
}

export class McpMemoriesService {
  constructor(private readonly db: Database) {}

  async store(
    payload: Record<string, unknown>,
    host: Host,
    engine: Engine | null = null,
  ): Promise<Record<string, unknown>> {
    const errors: Record<string, string[]> = {};
    let memoryKey = this.normalizeKey(payload['id'] ?? payload['memory_id'] ?? payload['key'], true, errors);

    const content = this.normalizeContent(payload['content'] ?? payload['text'], errors);

    const metadata = this.normalizeMetadata(payload['metadata'], errors);
    const tags = this.normalizeTags(payload['tags'], errors);
    if (Object.keys(errors).length) throw new ValidationError('Validation failed', { extra: { errors } });

    memoryKey = memoryKey ?? this.generateKey();
    const hostId = host.id;
    const owner = ownerRuntimeFor(this.db);
    const result = (await mutateOwnerState(owner, {
      kind: 'memory.host.store',
      payload: { hostId, memoryKey },
      prepare: async (ctx) => {
        const existing = ctx.snapshot
            .table('mcpMemories')
            .by('hostId', hostId)
            .find((row) => row.memoryKey === memoryKey),
          now = nowIso();
        const cold =
          existing && !existing.deletedAt
            ? { content: ctx.snapshot.content('mcpMemories', existing.id, 'content') }
            : undefined;
        const same =
          existing &&
          !existing.deletedAt &&
          cold?.content === content &&
          JSON.stringify(this.normalizedArray(parseTags(existing.tags))) ===
            JSON.stringify(this.normalizedArray(tags)) &&
          JSON.stringify(this.normalizedAssoc(existing.metadata as Record<string, unknown> | null)) ===
            JSON.stringify(this.normalizedAssoc(metadata));
        const status = !existing || existing.deletedAt ? 'created' : same ? 'unchanged' : 'updated';
        let row = {
          id: existing?.id ?? 0,
          hostId,
          memoryKey: memoryKey!,
          content,
          metadata: metadata ?? null,
          tags: tags.length ? tags : null,
          tagsText: tags.length ? tags.join(' ') : null,
          summary: existing?.summary ?? null,
          engine,
          createdAt: existing?.createdAt ?? now,
          updatedAt: now,
          deletedAt: null,
        };
        if (same)
          return { status, id: memoryKey, memory: this.formatMemory({ ...existing, content }) } as Json;
        if (existing) stageUpdate(ctx, 'mcpMemories', existing.id, row);
        else
          ctx.write(async (tx) => {
            const { id: _id, ...values } = row;
            const result = await tx.insert(mcpMemories).values(values);
            row = { ...row, id: Number(result[0].insertId) };
            ctx.draft.upsert('mcpMemories', row);
          });
        ctx.write(async (tx) =>
          persistAuditLog(tx, {
            hostId,
            action: 'memory.store',
            details: JSON.stringify({
              id: memoryKey,
              status,
              content_length: content.length,
              tags: tags.length,
            }),
            createdAt: now,
            engine: null,
          }),
        );
        return () => ({ status, id: memoryKey, memory: this.formatMemory(row) }) as Json;
      },
    })) as Record<string, unknown>;
    if (result.status !== 'unchanged')
      wsPublisher.publish(result.status === 'created' ? 'memory.created' : 'memory.changed', {
        id: memoryKey,
        host_id: hostId,
      });
    return result;
  }

  async retrieve(payload: Record<string, unknown>, host: Host): Promise<Record<string, unknown>> {
    const errors: Record<string, string[]> = {};
    const memoryKey = this.normalizeKey(
      payload['id'] ?? payload['memory_id'] ?? payload['key'],
      false,
      errors,
    );
    if (Object.keys(errors).length) throw new ValidationError('Validation failed', { extra: { errors } });
    if (!memoryKey)
      throw new ValidationError('Validation failed', { extra: { errors: { id: ['id is required'] } } });

    const state = ownerRuntimeFor(this.db).state.snapshot();
    const row = state
      .table('mcpMemories')
      .by('hostId', host.id)
      .find((r) => r.memoryKey === memoryKey && !r.deletedAt);
    const body = row ? state.content('mcpMemories', row.id, 'content') : undefined;
    if (row && typeof body !== 'string') throw new Error('Current host memory missing from owner state');
    return {
      status: row ? 'found' : 'missing',
      id: memoryKey,
      memory: row ? this.formatMemory({ ...row, content: body }) : null,
    };
  }

  async search(payload: Record<string, unknown>, host: Host): Promise<Record<string, unknown>> {
    const errors: Record<string, string[]> = {};
    const queryRaw = payload['query'] ?? payload['q'] ?? '';
    const query = String(queryRaw ?? '').trim();
    let limit =
      typeof payload['limit'] === 'number'
        ? Math.trunc(payload['limit'] as number)
        : typeof payload['limit'] === 'string' && /^\d+$/.test(payload['limit'] as string)
          ? Number.parseInt(payload['limit'] as string, 10)
          : 20;
    if (limit < 1) limit = 1;
    if (limit > 100) limit = 100;

    const tags = this.normalizeTags(payload['tags'], errors);
    const searchTags = this.normalizedArray(tags);
    if (Object.keys(errors).length) throw new ValidationError('Validation failed', { extra: { errors } });

    const state = ownerRuntimeFor(this.db).state.snapshot();
    const matches = searchOwnedMemories(state, 'mcpMemories', host.id, query, searchTags)
      .slice(0, limit)
      .map((row) => this.formatMemory(row, query ? row.score : null));
    return { status: 'ok', query, limit, count: matches.length, matches };
  }

  async delete(payload: Record<string, unknown>, host: Host): Promise<Record<string, unknown>> {
    const errors: Record<string, string[]> = {};
    const memoryKey = this.normalizeKey(
      payload['id'] ?? payload['memory_id'] ?? payload['key'],
      false,
      errors,
    );
    if (Object.keys(errors).length) throw new ValidationError('Validation failed', { extra: { errors } });
    if (!memoryKey)
      throw new ValidationError('Validation failed', { extra: { errors: { id: ['id is required'] } } });

    const owner = ownerRuntimeFor(this.db);
    const result = (await mutateOwnerState(owner, {
      kind: 'memory.host.delete',
      payload: { hostId: host.id, memoryKey },
      prepare: (ctx) => {
        const row = ctx.snapshot
            .table('mcpMemories')
            .by('hostId', host.id)
            .find((row) => row.memoryKey === memoryKey && !row.deletedAt),
          status = row ? 'deleted' : 'missing',
          now = nowIso();
        if (row) stageUpdate(ctx, 'mcpMemories', row.id, { deletedAt: now });
        ctx.write(async (tx) =>
          persistAuditLog(tx, {
            hostId: host.id,
            action: 'memory.delete',
            details: JSON.stringify({ id: memoryKey, status }),
            createdAt: now,
            engine: null,
          }),
        );
        return { status, id: memoryKey };
      },
    })) as Record<string, unknown>;
    if (result.status === 'deleted')
      wsPublisher.publish('memory.deleted', { id: memoryKey, host_id: host.id });
    return result;
  }

  formatMemory(row: Record<string, unknown>, score: number | null = null): Record<string, unknown> {
    return {
      id: row['memory_key'] ?? row['memoryKey'] ?? null,
      record_id: row['id'] !== undefined ? Number(row['id']) : null,
      host_id: row['host_id'] ?? row['hostId'] ?? null,
      host: row['host_fqdn'] ?? null,
      content: row['content'] ?? '',
      metadata: (row['metadata'] as Record<string, unknown> | null) ?? null,
      tags: parseTags(row['tags'] ?? null),
      summary: row['summary'] ?? null,
      created_at: row['created_at'] ?? row['createdAt'] ?? null,
      updated_at: row['updated_at'] ?? row['updatedAt'] ?? null,
      score: score ?? (typeof row['score'] === 'number' ? (row['score'] as number) : null),
    };
  }

  // The rules live in memory-validation.ts, shared with project memory and
  // the admin console; these adapters collect their problems by field.
  normalizeKey(value: unknown, allowNull: boolean, errors: Record<string, string[]>): string | null {
    return collect(checkMemoryKey(value, 'id', 'host', allowNull), 'id', errors);
  }

  normalizeContent(value: unknown, errors: Record<string, string[]>): string {
    return collect(checkMemoryContent(value), 'content', errors);
  }

  normalizeMetadata(value: unknown, errors: Record<string, string[]>): Record<string, unknown> | null {
    return collect(checkMemoryMetadata(value), 'metadata', errors);
  }

  normalizeTags(value: unknown, errors: Record<string, string[]>): string[] {
    return collect(checkMemoryTags(value), 'tags', errors);
  }

  private normalizedArray(items: string[]): string[] {
    return sortedLowercase(items);
  }

  private normalizedAssoc(value: Record<string, unknown> | null): Record<string, unknown> | null {
    return sortedAssoc(value);
  }

  private generateKey(): string {
    return randomUUID();
  }
}
