import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it } from 'vitest';
import { ownedNameLeaseState, stageLaunchName } from '../../../src/control-plane/state/names.js';
import { mutateOwnerState } from '../../../src/control-plane/state/runtime.js';
import { confusableNames } from '../../../src/services/agent-messaging/name-distinctness.js';
import { agentNameKey } from '../../../src/services/agent-messaging/names.js';
import { memoryOwner } from '../../helpers/memory-owner.js';

describe('connection-owned launch names', () => {
  it('keeps a disconnected or credential-expired lifecycle reserved until explicitly ended', () => {
    const session = { endedAt: null, bridgeExpiresAt: '2026-01-01T00:00:00.000Z' };
    expect(
      ownedNameLeaseState({ endedAt: null, cooldownUntil: null }, session, '2026-10-24T00:00:00.000Z'),
    ).toEqual({ endedAt: null, cooldownUntil: null, reserved: true });
  });
  it('starts cooldown at the actual lifecycle end and releases only after the deadline', () => {
    const endedAt = '2026-10-24T00:00:00.000Z';
    const lease = { endedAt: null, cooldownUntil: null };
    const ended = ownedNameLeaseState(lease, { endedAt }, endedAt);
    expect(ended.reserved).toBe(true);
    expect(ended.endedAt).toBe(endedAt);
    expect(ownedNameLeaseState(lease, { endedAt }, ended.cooldownUntil!).reserved).toBe(false);
  });
});

describe('confusable launch names', () => {
  it.each([
    ['Rosalie', 'Rosalia'],
    ['Anna-Maria', 'Anna-Marie'],
    ['Katrin', 'Kathrin'],
    ['Christina', 'Christine'],
    ['Hanna', 'Hannah'],
    ['Elfriede', 'Elfrida'],
    ['Marlies', 'Marlis'],
    ['Claudia', 'Klaudia'],
    ['Sofie', 'Sophia'],
    ['Anna', 'Anna-Maria'],
    ['Marie', 'Anna-Marie'],
    ['Bärbel', 'Barbel'],
    ['Annemarie', 'Anne-Marie'],
  ])('%s and %s', (a, b) => {
    expect(confusableNames(a, b)).toBe(true);
    expect(confusableNames(b, a)).toBe(true);
  });

  it.each([
    ['Ulla', 'Erna'],
    ['Heidi', 'Desiree'],
    ['Konstanze', 'Rosalie'],
    ['Margarete', 'Melanie'],
    ['Corinna', 'Vivienne'],
    ['Ada', 'Anna-Maria'],
  ])('keeps %s and %s apart', (a, b) => {
    expect(confusableNames(a, b)).toBe(false);
    expect(confusableNames(b, a)).toBe(false);
  });

  it('keeps the clusters of the real pool small', () => {
    const sql = readFileSync(new URL('../../../src/db/migrations/0045_agent_launch_names.sql', import.meta.url), 'utf8');
    const names = [...sql.matchAll(/^\('[^']+', '([^']+)'\)/gm)].map((match) => match[1]!);
    expect(names).toHaveLength(664);
    const sizes = names
      .map((name) => names.filter((other) => other !== name && confusableNames(name, other)).length)
      .sort((a, b) => a - b);
    expect(sizes[332]).toBeLessThanOrEqual(3);
    expect(sizes[598]).toBeLessThanOrEqual(12);
    // The largest are the Anna compounds, which all share a part.
    expect(sizes.at(-1)).toBeLessThanOrEqual(40);
  });
});

describe('choosing a free launch name', () => {
  const open: Array<() => void> = [];
  afterEach(() => open.splice(0).forEach((close) => close()));
  const now = '2026-12-27T12:00:00.000Z';

  /** Holders are active, in quarantine (`ended`), or past it (`expired`). */
  function launch(free: string[], holders: [string, 'active' | 'ended' | 'expired'][], resume?: string) {
    const sessionId = randomUUID(),
      addressId = randomUUID();
    const held = holders.map(([name, state], i) => ({ name, state, session: randomUUID(), address: randomUUID(), id: i + 1 }));
    const slot = (name: string, currentSessionId: string | null) => ({ nameKey: agentNameKey(name), name, currentSessionId });
    const h = memoryOwner({
      agentSessions: [
        { id: sessionId, endedAt: null, launchName: null },
        ...held.map((row) => ({ id: row.session, endedAt: null, launchName: row.name })),
      ],
      agentNamePool: [...free.map((name) => slot(name, null)), ...held.map((row) => slot(row.name, row.session))],
      agentNameLeases: [
        ...held.map((row) => ({
          id: row.id,
          sessionId: row.session,
          nameKey: agentNameKey(row.name),
          name: row.name,
          addressId: row.address,
          startedAt: '2026-12-01T00:00:00.000Z',
          endedAt: row.state === 'active' ? null : '2026-12-20T00:00:00.000Z',
          cooldownUntil: row.state === 'active' ? null : row.state === 'ended' ? '2026-12-28T00:00:00.000Z' : '2026-12-21T00:00:00.000Z',
        })),
        ...(resume
          ? [{ id: 99, sessionId: randomUUID(), nameKey: agentNameKey(resume), name: resume, addressId, startedAt: '2026-12-01T00:00:00.000Z', endedAt: '2026-12-02T00:00:00.000Z', cooldownUntil: '2026-12-03T00:00:00.000Z' }]
          : []),
      ],
    });
    open.push(h.close);
    return mutateOwnerState(h.owner, {
      kind: 'test.launch',
      payload: {},
      prepare: (context) => stageLaunchName(context, sessionId, addressId, now),
    }) as Promise<string | null>;
  }
  /** The choice is random: every run has to satisfy the preference. */
  async function picks(...args: Parameters<typeof launch>) {
    const seen = new Set<string | null>();
    for (let i = 0; i < 40; i++) seen.add(await launch(...args));
    return [...seen].sort();
  }

  it('prefers a name unlike every held or quarantined one and stays random', async () => {
    await expect(
      picks(['Rosalia', 'Kathrin', 'Ulla', 'Vivienne'], [['Rosalie', 'active'], ['Katrin', 'ended']]),
    ).resolves.toEqual(['Ulla', 'Vivienne']);
  });
  it('ignores a name whose quarantine is over', async () => {
    await expect(picks(['Rosalia'], [['Rosalie', 'expired'], ['Ulla', 'active']])).resolves.toEqual(['Rosalia', 'Rosalie']);
  });
  it('then avoids only the names in use now', async () => {
    await expect(
      picks(['Rosalia', 'Kathrin'], [['Rosalie', 'active'], ['Katrin', 'ended']]),
    ).resolves.toEqual(['Kathrin']);
  });
  it('then takes any free name rather than failing', async () => {
    await expect(
      picks(['Rosalia', 'Kathrin'], [['Rosalie', 'active'], ['Katrin', 'active']]),
    ).resolves.toEqual(['Kathrin', 'Rosalia']);
  });
  it('reports exhaustion only when no name is free', async () => {
    await expect(launch([], [['Rosalie', 'active'], ['Ulla', 'ended']])).resolves.toBeNull();
  });
  it('gives a resumed agent its own name back however similar it is', async () => {
    await expect(picks(['Rosalia', 'Ulla'], [['Rosalie', 'active']], 'Rosalia')).resolves.toEqual(['Rosalia']);
  });
});
