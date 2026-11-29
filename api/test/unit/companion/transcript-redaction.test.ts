import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as schema from '../../../src/db/schema.js';
import { encrypt } from '../../../src/security/secret-box.js';
import { CompanionRemote } from '../../../src/services/companion/remote.js';
import { withoutTranscript } from '../../../src/services/companion/transcript-redaction.js';
import type { RouteContext } from '../../../src/routes/index.js';
import { createDbFake } from '../../helpers/db-fake.js';
import { cleanupOwnedPortalFixtures, fixture, token } from '../../helpers/owned-portal-fixture.js';

afterEach(cleanupOwnedPortalFixtures);

const SECRET = 'SECRET-';
type Fixture = ReturnType<typeof fixture>;
const event = (f: Fixture, type: string, payload: Record<string, unknown>) =>
  f.portal.addEvent(f.id, { clientEventId: randomUUID(), type: type as never, source: 'engine', payload }, { bridge: { token, hostId: 1 } });

/** An owned snapshot whose every text-bearing field carries a sentinel. */
async function secretSessions() {
  const f = fixture({ receiverAttached: true });
  await event(f, 'session_named', { name: `${SECRET}name` });
  await f.send(`${SECRET}operator message`);
  await event(f, 'attention', { summary: `${SECRET}attention` });
  const createdAt = new Date().toISOString(),
    noticeId = randomUUID(),
    payloadEnc = encrypt(JSON.stringify({ summary: `${SECRET}notice` }), f.keyring);
  f.db.tables.set(schema.agentChatNotices, [{ id: noticeId, sessionId: f.id, severity: 'blocker', payloadEnc, createdAt, resolvedAt: null }]);
  f.upsert('agentChatNotices', { id: noticeId, sessionId: f.id, severity: 'blocker', createdAt, resolvedAt: null });
  await event(f, 'waiting_input', {
    prompt_id: randomUUID(),
    question: `${SECRET}question`,
    answer_mode: 'both',
    choices: [{ label: `${SECRET}choice`, value: 'v' }],
  });
  return { f, sessions: (await f.portal.list()).sessions as Array<Record<string, unknown>> };
}

describe('agent snapshot without agent_portal.reveal_transcript', () => {
  it('withholds question, choice, notice, attention, name and message text, also in the new S5 fields', async () => {
    const { f, sessions } = await secretSessions();
    const own = sessions.find((s) => s.id === f.id)!;
    // Control: the unredacted snapshot really carries the text, also through needs_operator.
    expect(own.needs_operator).toMatchObject({ kind: 'question', summary: `${SECRET}question`, choices: [`${SECRET}choice`] });
    expect(JSON.stringify(own)).toContain(`${SECRET}notice`);
    const hidden = withoutTranscript(own);
    expect(JSON.stringify(hidden)).not.toContain(SECRET);
    expect(hidden.needs_operator).toEqual({ kind: 'question', since: expect.any(String) });
    // Delivery metadata of the operator's last message stays; its body never was there.
    expect(hidden.last_operator_message).toMatchObject({ message_id: expect.any(String), delivery: { state: expect.any(String) } });
    expect(hidden).toMatchObject({ liveness: 'live', pending_prompt: null, notices: [], session_name: null, task_title: null });
  });

  it('keeps a notice severity and nothing else of a blocker', () => {
    const since = '2026-11-29T10:00:00.000Z';
    expect(withoutTranscript({ id: 'x', needs_operator: { kind: 'blocker', since, summary: `${SECRET}x`, severity: 'blocker' } }).needs_operator)
      .toEqual({ kind: 'blocker', since, severity: 'blocker' });
    expect(withoutTranscript({ id: 'x', needs_operator: null }).needs_operator).toBeNull();
    // The legacy path has no S5 fields; none are invented.
    expect(withoutTranscript({ id: 'x' })).not.toHaveProperty('needs_operator');
  });

  it('withholds the same text from a daemon conversation projected from the session', async () => {
    const { f, sessions } = await secretSessions();
    const row = {
      id: 'logical', owner: 'admin:1', hostId: 1, engine: 'codex', status: 'idle', sessionId: f.id,
      title: `${SECRET}daemon title`, cwd: '/srv', createdAt: new Date().toISOString(), addressId: 'address',
    };
    const db = createDbFake(new Map<unknown, Record<string, unknown>[]>([
      [schema.hostDaemonSessions, [row]],
      [schema.hostDaemonPortalBindings, [{ daemonSessionId: 'logical', portalSessionId: f.id }]],
    ]));
    const remote = new CompanionRemote({ db } as unknown as RouteContext);
    vi.spyOn(remote, 'hosts').mockResolvedValue([
      { host_id: 1, fqdn: 'fixture', engines: ['codex'], startable: true, health: { state: 'green', reasons: [] } },
    ] as never);
    const projected = (await remote.project(1, sessions)).sessions.find((s) => s.id === 'logical')!;
    expect(projected.needs_operator).toMatchObject({ kind: 'question', summary: `${SECRET}question` });
    expect(JSON.stringify(projected)).toContain(SECRET);
    const hidden = withoutTranscript(projected);
    expect(JSON.stringify(hidden)).not.toContain(SECRET);
    expect(hidden.needs_operator).toEqual({ kind: 'question', since: expect.any(String) });
  });
});
