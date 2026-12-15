import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { and, eq } from 'drizzle-orm';
import * as schema from '../../../src/db/schema.js';
import { getTestDb } from '../../helpers/test-db.js';
import {
  agentActor,
  boardOwner,
  dropProject,
  managerActor,
  participantActor,
  rid,
  seedProject,
  type BoardOwner,
} from '../../helpers/board-owner.js';
import { BoardError } from '../../../src/services/board/errors.js';
import type { BoardActor } from '../../../src/services/board/principal.js';
import { trackBoardLeases } from '../../../src/control-plane/state/board-leases.js';

const handle = await getTestDb();
type Proof = { lease_id: string; generation: number };

/** Fenced leases: generations, expiry by deadline, the presence keep-alive, takeover and the console's short lease (D5). */
describe.skipIf(!handle)('board leases', () => {
  let owner: BoardOwner;
  let project: { id: number; slug: string };
  let stop: () => void;
  const otherManager: BoardActor = { ...managerActor, principalId: 'admin:3', display: 'Second manager' };

  const write = async (name: string, actor: BoardActor, input: Record<string, unknown>) =>
    (await owner.service.write(name, actor, { request_id: rid(), slug: project.slug, ...input })).result as Record<string, unknown>;
  const refusal = async (name: string, actor: BoardActor, input: Record<string, unknown>) => {
    try {
      await write(name, actor, input);
    } catch (error) {
      if (error instanceof BoardError) return error;
      throw error;
    }
    throw new Error(`expected ${name} to be refused`);
  };
  const newCard = async (title: string) => (await write('board_card_create', managerActor, { title })) as { id: string; number: number };
  const state = () => owner.runtime.state.snapshot();
  const seq = () => state().table('coordProjects').get(project.id)!.latestEventSeq;
  const until = async (condition: () => boolean) => {
    for (let i = 0; i < 200 && !condition(); i++) await new Promise((resolve) => setTimeout(resolve, 10));
    expect(condition()).toBe(true);
  };
  const activeLeases = (cardId: string) => state().table('boardLeases').by('cardId', cardId);

  beforeAll(async () => {
    project = await seedProject(handle!.db);
    owner = await boardOwner(handle!.db);
    await write('board_create', managerActor, {});
    stop = trackBoardLeases(owner.runtime, { now: () => owner.clock.now() });
  });
  afterAll(async () => {
    stop?.();
    owner?.close();
    if (project) await dropProject(handle!.db, project.id);
  });

  it('fences stale proofs by generation', async () => {
    const card = await newCard('Fenced');
    const agent = agentActor(owner, { attach: true });
    const first = (await write('board_claim_acquire', agent.actor, { card: card.number })) as Proof;
    expect(first.generation).toBe(1);
    await write('board_claim_release', agent.actor, { card: card.number, lease: first });
    const second = (await write('board_claim_acquire', agent.actor, { card: card.number })) as Proof;
    expect(second.generation).toBe(2);
    const patch = { patch: { goal: 'x' }, expected_revision: 1, card: card.number };
    expect((await refusal('board_card_update', agent.actor, { ...patch, lease: first })).boardCode).toBe('claim_expired');
    expect((await refusal('board_card_update', agent.actor, { ...patch, lease: { ...second, generation: 9 } })).boardCode).toBe('claim_invalid');
    expect((await refusal('board_card_update', agentActor(owner).actor, { ...patch, lease: second })).boardCode).toBe('claim_invalid');
    expect((await refusal('board_card_update', agent.actor, { ...patch })).boardCode).toBe('claim_required');
    await write('board_card_update', agent.actor, { ...patch, lease: second });
  });

  it('expires a lease at its deadline, and the old proof then answers claim_expired', async () => {
    const card = await newCard('Expires');
    const proof = (await write('board_claim_acquire', managerActor, { card: card.number, ttl_seconds: 60 })) as Proof;
    expect((await refusal('board_claim_acquire', otherManager, { card: card.number })).retryAfter).toBe(60);
    owner.clock.advance(59_000);
    expect(activeLeases(card.id)).toHaveLength(1);
    owner.clock.advance(2_000);
    await until(() => activeLeases(card.id).length === 0);
    const [stored] = await handle!.db.select().from(schema.boardLeases).where(eq(schema.boardLeases.id, proof.lease_id));
    expect(stored!.releaseReason).toBe('expired');
    const events = await handle!.db
      .select({ action: schema.coordProjectEvents.action })
      .from(schema.coordProjectEvents)
      .where(and(eq(schema.coordProjectEvents.cardId, card.id), eq(schema.coordProjectEvents.action, 'claim.expired')));
    expect(events).toHaveLength(1);
    expect((await refusal('board_claim_renew', managerActor, { card: card.number, lease: proof })).boardCode).toBe('claim_expired');
    await write('board_claim_acquire', otherManager, { card: card.number });
  });

  it('keeps an attached agent lease alive, starts the grace on detach and cancels it on reattach', async () => {
    const card = await newCard('Kept alive');
    const agent = agentActor(owner, { attach: true });
    const proof = (await write('board_claim_acquire', agent.actor, { card: card.number })) as Proof;
    owner.clock.advance(3 * 3600_000); // Far past the 900 s TTL: the attachment keeps it.
    const busy = await refusal('board_claim_acquire', agentActor(owner).actor, { card: card.number });
    expect(busy.boardCode).toBe('claim_busy');
    expect(busy.retryAfter).toBeUndefined();
    agent.detach();
    await until(() => Boolean(activeLeases(card.id)[0]?.disconnectedAt));
    const detached = activeLeases(card.id)[0]!;
    expect(Date.parse(detached.expiresAt)).toBe(owner.clock.now() + 3600_000);
    owner.clock.advance(1800_000);
    agent.attach();
    await until(() => activeLeases(card.id)[0]?.disconnectedAt === null);
    owner.clock.advance(5 * 3600_000);
    expect(activeLeases(card.id)).toHaveLength(1);
    await write('board_card_update', agent.actor, { card: card.number, expected_revision: 1, lease: proof, patch: { goal: 'still mine' } });
    agent.detach();
    await until(() => Boolean(activeLeases(card.id)[0]?.disconnectedAt));
    owner.clock.advance(3600_000 + 1000);
    await until(() => activeLeases(card.id).length === 0);
    expect((await refusal('board_card_update', agent.actor, { card: card.number, expected_revision: 2, lease: proof, patch: { goal: 'late' } })).boardCode).toBe('claim_expired');
  });

  it('binds the lease to a resumed session of the same address when it renews', async () => {
    const card = await newCard('Resumed');
    const first = agentActor(owner, { attach: true });
    const proof = (await write('board_claim_acquire', first.actor, { card: card.number })) as Proof;
    first.detach();
    await until(() => Boolean(activeLeases(card.id)[0]?.disconnectedAt));
    // The same address comes back in a new session with a new native instance.
    const resumed = agentActor(owner, { attach: true });
    const actor: BoardActor = { ...resumed.actor, principalId: first.actor.principalId };
    const renewed = (await write('board_claim_renew', actor, { card: card.number, lease: proof })) as { connection_bound: boolean; connected: boolean; disconnected_at: string | null };
    expect([renewed.connection_bound, renewed.connected, renewed.disconnected_at]).toEqual([true, true, null]);
    expect(activeLeases(card.id)[0]!.sessionId).toBe(resumed.actor.binding!.sessionId);
    owner.clock.advance(5 * 3600_000);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(activeLeases(card.id)).toHaveLength(1);
  });

  it('lets a manager take any lease and an agent only a detached holder\'s', async () => {
    const card = await newCard('Taken over');
    const holder = agentActor(owner, { attach: true });
    const proof = (await write('board_claim_acquire', holder.actor, { card: card.number })) as Proof;
    const takeover = { card: card.number, observed_generation: proof.generation, mode: 'take', reason: 'Needed' };
    const rival = agentActor(owner, { attach: true });
    expect((await refusal('board_claim_takeover', rival.actor, takeover)).boardCode).toBe('claim_busy');
    expect((await refusal('board_claim_takeover', participantActor, takeover)).boardCode).toBe('forbidden');
    expect((await refusal('board_claim_takeover', managerActor, { ...takeover, observed_generation: 7 })).boardCode).toBe('claim_invalid');
    const taken = (await write('board_claim_takeover', managerActor, takeover)) as { broken: { holder_id: string }; claim: Proof & { holder_id: string } };
    expect(taken.broken.holder_id).toBe(holder.actor.principalId);
    expect([taken.claim.holder_id, taken.claim.generation]).toEqual([managerActor.principalId, 2]);
    expect((await refusal('board_claim_release', holder.actor, { card: card.number, lease: proof })).boardCode).toBe('claim_expired');
    await write('board_claim_release', managerActor, { card: card.number, lease: taken.claim });
    // A detached holder's lease is open to another agent.
    const second = agentActor(owner, { attach: true });
    const held = (await write('board_claim_acquire', second.actor, { card: card.number })) as Proof;
    second.detach();
    await until(() => Boolean(activeLeases(card.id)[0]?.disconnectedAt));
    const broken = (await write('board_claim_takeover', rival.actor, { card: card.number, observed_generation: held.generation, mode: 'break', reason: 'Holder gone' })) as { claim: null };
    expect(broken.claim).toBeNull();
    expect(state().table('boardCards').get(card.id)!.leaseGeneration).toBe(held.generation + 1);
  });

  it('uses a short console lease, refused with claim_busy while someone else holds the card', async () => {
    const card = await newCard('Console edit');
    const generation = state().table('boardCards').get(card.id)!.leaseGeneration;
    await write('board_card_update', managerActor, { card: card.number, expected_revision: 1, patch: { goal: 'from the console' } });
    expect(activeLeases(card.id)).toHaveLength(0);
    expect(state().table('boardCards').get(card.id)!.leaseGeneration).toBe(generation + 1);
    const short = await handle!.db.select().from(schema.boardLeases).where(eq(schema.boardLeases.cardId, card.id));
    expect(short.map((row) => row.releaseReason)).toEqual(['console_short']);
    await write('board_claim_acquire', otherManager, { card: card.number, ttl_seconds: 120 });
    const busy = await refusal('board_card_update', managerActor, { card: card.number, expected_revision: 2, patch: { goal: 'blocked' } });
    expect([busy.boardCode, busy.retryAfter, busy.retryable]).toEqual(['claim_busy', 120, true]);
    // The holder's own console edits use its lease.
    await write('board_card_update', otherManager, { card: card.number, expected_revision: 2, patch: { goal: 'mine' } });
  });

  it('renews without an event or a card revision', async () => {
    const card = await newCard('Renewed');
    const proof = (await write('board_claim_acquire', managerActor, { card: card.number, ttl_seconds: 60 })) as Proof;
    const before = { seq: seq(), revision: state().table('boardCards').get(card.id)!.revision };
    owner.clock.advance(30_000);
    const renewed = (await write('board_claim_renew', managerActor, { card: card.number, lease: proof, ttl_seconds: 600 })) as { expires_at: string };
    expect(Date.parse(renewed.expires_at)).toBe(owner.clock.now() + 600_000);
    expect({ seq: seq(), revision: state().table('boardCards').get(card.id)!.revision }).toEqual(before);
    owner.clock.advance(60_000);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(activeLeases(card.id)).toHaveLength(1);
  });
});
