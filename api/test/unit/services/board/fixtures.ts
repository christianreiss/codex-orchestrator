/** Owner state for board unit tests, without a database. */
import { randomUUID } from 'node:crypto';
import { OwnerStateSnapshot } from '../../../../src/control-plane/state/store.js';
import type { StateSeed } from '../../../../src/control-plane/state/catalog.js';
import type { BoardActor } from '../../../../src/services/board/principal.js';
import { freeTemplate } from '../../../../src/services/board/templates/free.js';

const now = '2026-12-15T10:00:00.000Z';

export function card(boardId: string, columnId: string, number: number, extra: Record<string, unknown> = {}): Record<string, unknown> & { id: string; columnId: string } {
  return {
    id: randomUUID(), projectId: 1, boardId, number, columnId, position: number * 1024, prio: 'normal', cardType: null,
    title: `Card ${number}`, description: null, problem: null, goal: null, solution: null, solutionCycle: null,
    reproSteps: null, acceptanceCriteria: null, affectedVersion: null, fixedIn: null, refs: [], labels: [], area: null,
    manualAffected: 'unknown', manualTopics: [], manualNote: null, dueAt: null, blockedReason: null, revision: 1, cycle: 1,
    leaseGeneration: 0, createdById: 'agent:a', updatedById: 'agent:a', createdAt: now, updatedAt: now, enteredColumnAt: now,
    archivedAt: null, archivedById: null, archiveKind: null, archiveReason: null, archivedFromColumnId: null, sourceKind: null,
    sourceId: null, sourceNumber: null, importedRevision: null, importedHash: null, ...extra,
  };
}

/** A free software board with its seeded lanes; lanes keyed by column key. */
export function freeBoard(overrides: { wip?: Record<string, number> } = {}) {
  const boardId = randomUUID();
  const board = {
    id: boardId, projectId: 1, slug: 'default', title: 'Board', template: 'free', preset: 'software', nextCardNumber: 1,
    leaseTtlSeconds: null, disconnectGraceSeconds: null, revision: 1, sourceKind: null, sourceId: null, archivedAt: null,
    createdAt: now, updatedAt: now,
  };
  const lanes = freeTemplate.seedColumns('software');
  const ids = new Map(lanes.map((lane) => [lane.key, randomUUID()]));
  const columns = lanes.map((lane, index) => ({
    id: ids.get(lane.key)!, boardId, projectId: 1, columnKey: lane.key, title: lane.title, meaning: null, position: index,
    kind: lane.kind, wipLimit: overrides.wip?.[lane.key] ?? null, allowedRoles: lane.allowedRoles,
    defaultNextColumnId: lane.next ? ids.get(lane.next)! : null, color: null, userWritable: lane.userWritable ? 1 : 0,
    templateLocked: 0, createdAt: now, updatedAt: now,
  }));
  return { board, columns, lane: (key: string) => columns.find((column) => column.columnKey === key)! };
}

export function snapshot(seed: Record<string, unknown[]>): OwnerStateSnapshot {
  return new OwnerStateSnapshot({ epoch: randomUUID(), sequence: 0n }, seed as StateSeed);
}

export const actors = {
  manager: { principalId: 'admin:1', kind: 'admin', role: 'manage', channel: 'console', display: 'M' },
  agent: { principalId: 'agent:a', kind: 'agent', role: 'agent', channel: 'mcp', display: 'A' },
  participant: { principalId: 'admin:2', kind: 'admin', role: 'participate', channel: 'console', display: 'P' },
  reader: { principalId: 'admin:3', kind: 'admin', role: 'read', channel: 'console', display: 'R' },
} satisfies Record<string, BoardActor>;
