import { randomUUID } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { OwnerStateSnapshot, OwnerStateStore } from '../../../src/control-plane/state/store.js';
import type { StateSeed } from '../../../src/control-plane/state/catalog.js';
import { searchOwnedKnowledge } from '../../../src/services/runtime-knowledge.js';

const doc = (id: number, content: string) => ({
  id, slug: `doc-${id}`, title: `doc ${id}`, summary: '', tags: [], tagsText: '', content,
  contentLength: content.length, chunkCount: 1, revision: 1, updatedAt: '2026-12-01T00:00:00.000Z', deletedAt: null,
});

/**
 * A reader that projects a knowledge search under a read subscription must hear
 * about every later knowledge change, also when its search was answered from the
 * per-epoch index without reading the table again.
 */
describe('owner knowledge search under a read subscription', () => {
  it('registers the knowledge table on a warm (cached) search too', () => {
    const store = new OwnerStateStore(
      new OwnerStateSnapshot({ epoch: randomUUID(), sequence: 0n }, { sharedMemories: [doc(1, 'recovery runbook')] } as unknown as StateSeed),
    );
    const changed = vi.fn();
    const watch = store.subscribeReads(changed);
    const search = () => searchOwnedKnowledge(store.snapshot(), 'recovery', []).map((hit) => hit.memory_id);
    // Cold, then warm: the second read is the one that replaces the first's dependencies.
    expect(watch.read(search)).toEqual([1]);
    expect(watch.read(search)).toEqual([1]);
    const draft = store.begin();
    draft.upsert('sharedMemories', doc(2, 'recovery drill') as never);
    store.publish(draft.seal({ ...store.revision(), sequence: store.revision().sequence + 1n }));
    expect(changed).toHaveBeenCalledTimes(1);
    expect([...watch.read(search)].sort()).toEqual([1, 2]);
    watch.close();
  });
});
