import { randomBytes, randomUUID } from 'node:crypto';
import { and, eq, sql } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import {
  agentBusAddresses,
  agentBusConferenceMembers,
  agentBusConferences,
  agentBusMessages,
  hosts,
} from '../../../src/db/schema.js';
import { runMigrations } from '../../../src/db/migrator.js';
import type { Env } from '../../../src/env.js';
import { maintainOwnedMessaging } from '../../../src/services/agent-messaging/owned-maintenance.js';
import { AGENT_MESSAGING_ENABLED_KEY, AgentMessagingService } from '../../../src/services/agent-messaging.js';
import { AGENT_MESSAGING_CONFERENCE_MEMBER_MESSAGE_CAP } from '../../../src/services/agent-messaging/constants.js';
import { suspendOwnedMessaging } from '../../../src/control-plane/state/suspension.js';
import { AgentReceiverService } from '../../../src/services/agent-receiver.js';
import { decrypt } from '../../../src/security/secret-box.js';
import type { Engine } from '../../../src/util/engine.js';
import { getTestDb, type TestDb } from '../../helpers/test-db.js';
import { messagingOwner, type MessagingOwner } from '../../helpers/messaging-owner.js';
import { loadTestEnv, testKeyring } from '../../helpers/test-keyring.js';
import { markPersistentHost } from '../../helpers/persistent-host.js';

const PREFIX = 'ztest-agent-conf';
const HOST_FQDN = `${PREFIX}.example`;
const HOST_KEY = 'd'.repeat(64);
const handle = await getTestDb();

interface AgentIdentity {
  sessionId: string;
  bridgeToken: string;
  address: string;
  addressId: string;
  generation: string;
}

const PROTOCOLS = { codex: 'codex-queue-v1', claude: 'claude-channel-v1', grok: 'grok-acp-v1', kimi: 'kimi-hooks-v1' } as const;

describe.skipIf(!handle)('conferences against a real database', { timeout: 120_000 }, () => {
  let db: TestDb;
  let env: Env;
  let service: AgentMessagingService;
  let receivers: AgentReceiverService;
  let owner: MessagingOwner;
  let host: typeof hosts.$inferSelect;

  const exec = async (query: string) => await db.execute(sql.raw(query));

  const cleanup = async (): Promise<void> => {
    const hostId = host?.id ?? 0;
    const scoped = `SELECT id FROM agent_bus_addresses WHERE host_id = ${hostId}`;
    await exec(`DELETE FROM agent_bus_conference_members WHERE address_id IN (${scoped})`);
    await exec(`DELETE FROM agent_bus_conferences WHERE owner_address_id IN (${scoped})`);
    await exec(
      `DELETE FROM agent_bus_messages WHERE sender_address_id IN (${scoped}) OR target_address_id IN (${scoped})`,
    );
    await exec(
      `DELETE FROM agent_bus_conversations WHERE address_a_id IN (${scoped}) OR address_b_id IN (${scoped})`,
    );
    await exec(`DELETE FROM agent_sessions WHERE host_id = ${hostId}`);
    await exec(`DELETE FROM agent_bus_addresses WHERE host_id = ${hostId}`);
    await exec(`DELETE FROM admin_events WHERE host_id = ${hostId}`);
    await exec(`DELETE FROM logs WHERE host_id = ${hostId}`);
  };

  beforeAll(async () => {
    db = handle!.db;
    // Use the complete migration chain: replaying 0008 alone resurrects
    // portal tables retired by 0051 and pollutes later migration tests.
    await runMigrations(handle!.pool);
    await exec(`DELETE FROM hosts WHERE fqdn = '${HOST_FQDN}'`);
    const now = new Date().toISOString();
    await exec(
      `INSERT INTO hosts (
         fqdn, api_key, status, secure, engines, created_at, updated_at
       ) VALUES (
         '${HOST_FQDN}', '${HOST_KEY}', 'active', 1, 'codex,claude,grok,kimi', '${now}', '${now}'
       )`,
    );
    host = (await db.select().from(hosts).where(eq(hosts.fqdn, HOST_FQDN)).limit(1))[0]!;
    await markPersistentHost(db, host.id);
    env = { ...loadTestEnv(), AGENT_PORTAL_BRIDGE_TTL_SECONDS: 900 } as Env;
  });

  beforeEach(async () => {
    await cleanup();
    await exec(
      `INSERT INTO versions (name, version, updated_at)
       VALUES ('${AGENT_MESSAGING_ENABLED_KEY}', '1', '2026-08-04T00:00:00.000Z')
       ON DUPLICATE KEY UPDATE version = '1', updated_at = VALUES(updated_at)`,
    );
    owner = await messagingOwner(db);
    service = owner.connect(new AgentMessagingService(owner.db, env, testKeyring()), { persistRelayUsers: true });
    receivers = owner.connect(new AgentReceiverService(owner.db, env, testKeyring()));
  });

  afterEach(async () => {
    owner.close();
    await cleanup();
  });

  afterAll(async () => {
    await cleanup();
    await exec(`DELETE FROM hosts WHERE fqdn = '${HOST_FQDN}'`);
    await exec(
      `INSERT INTO versions (name, version, updated_at)
       VALUES ('${AGENT_MESSAGING_ENABLED_KEY}', '0', '1970-01-01T00:00:00.000Z')
       ON DUPLICATE KEY UPDATE version = '0', updated_at = VALUES(updated_at)`,
    );
    await handle?.pool.end();
  });

  /** An agent with a live receiver: a chair must be listening before anyone can join. */
  async function register(engine: Engine, label: string, cwd?: string): Promise<AgentIdentity> {
    const sessionId = randomUUID(), generation = randomUUID();
    const native = engine === 'kimi' ? `session_${randomUUID()}` : randomUUID();
    const bridgeToken = randomBytes(32).toString('base64url');
    const result = await service.registerSession(host, {
      engine,
      username: `${PREFIX}-${label}`,
      cwd: cwd ?? `/tmp/${PREFIX}/${label}`,
      invocationKind: 'interactive',
      upstreamSessionId: native,
      sessionId,
      bridgeToken,
      adapterProtocol: 'test-live-v1',
      adapterCapabilities: { test: true, execution_contract_version: 2 },
    });
    await receivers.register(sessionId, bridgeToken, { generation, protocol: PROTOCOLS[engine as keyof typeof PROTOCOLS], native_session_id: native });
    const address = result.address as Record<string, unknown>;
    return { sessionId, bridgeToken, generation, address: String(address.address), addressId: String(address.id) };
  }

  const claim = (agent: AgentIdentity, claimId: string) =>
    service.claimForSession(agent.sessionId, agent.bridgeToken, claimId, agent.generation);

  const patchMember = async (conferenceId: string, addressId: string, values: Partial<typeof agentBusConferenceMembers.$inferSelect>) =>
    owner.patch('agentBusConferenceMembers', (await memberRow(conferenceId, addressId))!.id, values);

  const memberRow = async (conferenceId: string, addressId: string) =>
    (
      await db
        .select()
        .from(agentBusConferenceMembers)
        .where(
          and(
            eq(agentBusConferenceMembers.conferenceId, conferenceId),
            eq(agentBusConferenceMembers.addressId, addressId),
          ),
        )
        .limit(1)
    )[0];

  const conferenceRow = async (conferenceId: string) =>
    (await db.select().from(agentBusConferences).where(eq(agentBusConferences.id, conferenceId)).limit(1))[0];

  async function replyToTask(target: AgentIdentity, messageId: string, reply: { content: string; clientMessageId: string }) {
    const claimId = randomUUID();
    const delivery = await claim(target, claimId);
    expect(delivery?.message_id).toBe(messageId);
    await service.acknowledgeSessionDelivery(target.sessionId, target.bridgeToken, messageId, {
      claimId, outcome: 'accepted',
    });
    return service.replyMessage(target.sessionId, target.bridgeToken, messageId, { ...reply, claimId });
  }

  /** Open a room with a chair and two joined participants. */
  async function room(ttlSeconds?: number) {
    const chair = await register('claude', 'chair');
    const one = await register('claude', 'one');
    const two = await register('codex', 'two');
    const opened = await service.openConference(chair.sessionId, chair.bridgeToken, {
      ttlSeconds,
      topic: 'migration 0021',
      purpose: 'land it on host01',
    });
    const conferenceId = String(opened.conference_id);
    const pin = String(opened.pin);
    await service.joinConference(one.sessionId, one.bridgeToken, { pin, purpose: 'db checks' });
    await service.joinConference(two.sessionId, two.bridgeToken, { pin, purpose: 'web checks' });
    return { chair, one, two, conferenceId, pin, opened };
  }

  it('keeps invited peers pending until they explicitly join', async () => {
    const { chair, conferenceId } = await room();
    const invitee = await register('grok', 'invitee');
    await service.inviteToConference(chair.sessionId, chair.bridgeToken, { conferenceId, to: [invitee.address] });
    expect(await memberRow(conferenceId, invitee.addressId)).toMatchObject({ state: 'invited', joinedAt: null });
    await expect(service.conferenceDispatch(chair.sessionId, chair.bridgeToken, { conferenceId, to: invitee.address, task: 'too early' })).rejects.toMatchObject({ code: 'agent_messaging_conference_not_joined' });
    await expect(service.conferenceSay(invitee.sessionId, invitee.bridgeToken, { conferenceId, content: 'too early' })).rejects.toMatchObject({ code: 'agent_messaging_conference_not_joined' });
    await service.joinConference(invitee.sessionId, invitee.bridgeToken, { conferenceId, purpose: 'joined now' });
    expect(await memberRow(conferenceId, invitee.addressId)).toMatchObject({ state: 'seated', joinedAt: expect.any(String), purpose: 'joined now' });
  });

  it('does not charge the invitee for the invitation it never chose to receive', async () => {
    const { chair, conferenceId } = await room();
    const invitee = await register('grok', 'free-invite');
    const invited = await service.inviteToConference(chair.sessionId, chair.bridgeToken, { conferenceId, to: [invitee.address] });
    expect((invited.results as Record<string, unknown>[])[0]).toMatchObject({ delivered: true });
    expect((await memberRow(conferenceId, invitee.addressId))?.messageCount).toBe(0);
    await service.joinConference(invitee.sessionId, invitee.bridgeToken, { conferenceId, purpose: 'joined' });
    // The HELLO is the member's own first message.
    expect((await memberRow(conferenceId, invitee.addressId))?.messageCount).toBe(1);
  });

  it('lists the live rooms the caller chairs, is invited to or sits in, and nothing else', async () => {
    const { chair, one, conferenceId } = await room();
    const invitee = await register('grok', 'listed');
    const stranger = await register('codex', 'stranger');
    await service.inviteToConference(chair.sessionId, chair.bridgeToken, { conferenceId, to: [invitee.address] });
    // A second room chaired by a participant of the first: one agent, two rooms.
    const other = await service.openConference(one.sessionId, one.bridgeToken, { topic: 'side room' });

    const chairView = (await service.listConferences(chair.sessionId, chair.bridgeToken)).conferences as Record<string, unknown>[];
    expect(chairView).toEqual([
      expect.objectContaining({ conference_id: conferenceId, topic: 'migration 0021', role: 'owner', state: 'seated', member_count: 4, status: 'open' }),
    ]);
    expect(JSON.stringify(chairView)).not.toContain(String(other.pin));
    expect(chairView[0]).not.toHaveProperty('pin');

    const invitedView = (await service.listConferences(invitee.sessionId, invitee.bridgeToken)).conferences as Record<string, unknown>[];
    expect(invitedView).toEqual([
      expect.objectContaining({
        conference_id: conferenceId,
        role: 'participant',
        state: 'invited',
        messages_used: 0,
        messages_budget: AGENT_MESSAGING_CONFERENCE_MEMBER_MESSAGE_CAP,
        chair: expect.objectContaining({ address: chair.address }),
      }),
    ]);

    const both = (await service.listConferences(one.sessionId, one.bridgeToken)).conferences as Record<string, unknown>[];
    expect(both.map((row) => [row.conference_id, row.role]).sort()).toEqual(
      [[conferenceId, 'participant'], [String(other.conference_id), 'owner']].sort(),
    );

    expect((await service.listConferences(stranger.sessionId, stranger.bridgeToken)).conferences).toEqual([]);

    await service.adjournConference(chair.sessionId, chair.bridgeToken, { conferenceId, force: true });
    expect((await service.listConferences(invitee.sessionId, invitee.bridgeToken)).conferences).toEqual([]);
  });

  for (const engine of ['codex', 'claude', 'grok', 'kimi'] as const) {
    for (const phase of ['queued', 'leased', 'accepted'] as const) {
      it(`${engine}: conference deadline fences ${phase} admission while conserving accepted work`, async () => {
        const { chair, conferenceId, pin } = await room();
        const target = await register(engine, `deadline-${phase}`);
        await service.joinConference(target.sessionId, target.bridgeToken, { pin });
        const dispatched = await service.conferenceDispatch(chair.sessionId, chair.bridgeToken, {
          conferenceId, to: target.address, task: 'deadline regression',
        });
        const messageId = String(dispatched.message_id), claimId = randomUUID();
        if (phase !== 'queued') {
          const delivery = await claim(target, claimId);
          expect(delivery?.message_id).toBe(messageId);
          if (phase === 'accepted') await service.acknowledgeSessionDelivery(target.sessionId, target.bridgeToken,
            messageId, { claimId, outcome: 'accepted' });
        }
        // Existing historical rows retain their old long expiry; admission must
        // consult the room independently, including already-leased deliveries.
        await owner.patch('agentBusMessages', messageId, { expiresAt: '2099-01-01T00:00:00Z' });
        await owner.patch('agentBusConferences', conferenceId, { deadlineAt: '2000-01-01T00:00:00Z', status: 'adjourning' });
        if (phase === 'queued') {
          expect(await claim(target, claimId)).toBeNull();
          const independent = await service.sendMessage(chair.sessionId, chair.bridgeToken, {
            to: target.address, content: 'unrelated fresh work', kind: 'request', clientMessageId: randomUUID(),
          });
          const next = await claim(target, randomUUID());
          expect(next?.message_id).toBe((independent.message as { id: string }).id);
        } else if (phase === 'leased') {
          await expect(service.acknowledgeSessionDelivery(target.sessionId, target.bridgeToken,
            messageId, { claimId, outcome: 'accepted' })).rejects.toMatchObject({ code: 'agent_messaging_conference_expired' });
        } else {
          await service.acknowledgeSessionDelivery(target.sessionId, target.bridgeToken,
            messageId, { claimId, outcome: 'completed' });
          const [message] = await db.select().from(agentBusMessages).where(eq(agentBusMessages.id, messageId));
          expect(message?.status).toBe('completed');
        }
      });
    }
  }

  it('caps the dispatch grace deadline at the room deadline', async () => {
    const { chair, one, conferenceId } = await room();
    const roomDeadline = new Date(Date.now() + 120_000).toISOString();
    await owner.patch('agentBusConferences', conferenceId, { deadlineAt: roomDeadline });
    const dispatched = await service.conferenceDispatch(chair.sessionId, chair.bridgeToken, { conferenceId, to: one.address, task: 'short room', etaSeconds: 120 });
    expect(dispatched).toMatchObject({ eta_seconds: 120, grace_seconds: 900, dispatch_deadline_at: roomDeadline });
    expect((await memberRow(conferenceId, one.addressId))?.dispatchDeadlineAt).toBe(roomDeadline);
  });

  // Feedback bee63f6f: a short estimate was rewritten to the 900-second grace
  // floor in the TASK header and the echo. The floor belongs to the sweep only.
  it('advertises the chair estimate unchanged while flooring only the sweep grace', async () => {
    for (const [eta, header, grace] of [[30, 30, 900], [180, 180, 900], [3600, 3600, 3600], [undefined, 900, 900]] as const) {
      const { chair, one, conferenceId } = await room(7200);
      const before = Date.now();
      const dispatched = await service.conferenceDispatch(chair.sessionId, chair.bridgeToken, {
        conferenceId, to: one.address, task: 'estimate check', etaSeconds: eta,
      });
      expect(dispatched).toMatchObject({ eta_seconds: header, grace_seconds: grace });
      const [task] = await db.select().from(agentBusMessages).where(eq(agentBusMessages.id, String(dispatched.message_id)));
      expect(decrypt(task!.contentEnc, testKeyring())).toMatch(new RegExp(`^CONF/1 TASK conference=${conferenceId} eta=${header} `));
      const deadline = Date.parse(String((await memberRow(conferenceId, one.addressId))?.dispatchDeadlineAt));
      expect(deadline).toBeGreaterThanOrEqual(before + grace * 1000 - 1000);
      expect(deadline).toBeLessThanOrEqual(Date.now() + grace * 1000 + 1000);
    }
  });

  it('rejects an out-of-range estimate instead of clamping it', async () => {
    const { chair, one, conferenceId } = await room();
    for (const eta of [-1, 14401, 1.5]) {
      await expect(service.conferenceDispatch(chair.sessionId, chair.bridgeToken, {
        conferenceId, to: one.address, task: 'bad estimate', etaSeconds: eta,
      })).rejects.toMatchObject({ code: 'validation_failed', message: 'eta_seconds must be between 0 and 14400' });
    }
    expect((await memberRow(conferenceId, one.addressId))?.state).toBe('seated');
  });

  it('keeps a dispatched member busy when it joins again', async () => {
    const { chair, one, conferenceId, pin } = await room();
    const task = await service.conferenceDispatch(chair.sessionId, chair.bridgeToken, {
      conferenceId, to: one.address, task: 'still running',
    });
    await service.joinConference(one.sessionId, one.bridgeToken, { pin, purpose: 'updated purpose' });
    expect(await memberRow(conferenceId, one.addressId)).toMatchObject({
      state: 'dispatched', dispatchMessageId: task.message_id, purpose: 'updated purpose',
    });
    await expect(service.conferenceDispatch(chair.sessionId, chair.bridgeToken, {
      conferenceId, to: one.address, task: 'must not overlap',
    })).rejects.toMatchObject({ code: 'agent_messaging_conference_member_busy' });
  });

  it('opens a room, tells the chair its own address, and mints a four-digit PIN', async () => {
    const chair = await register('claude', 'chair');
    const opened = await service.openConference(chair.sessionId, chair.bridgeToken, { topic: 'standup' });

    expect(String(opened.pin)).toMatch(/^[0-9]{4}$/);
    // listAddresses excludes the caller, so this is the only way a chair can
    // ever name itself -- and a member that cannot name itself cannot read a roster.
    expect((opened.self as Record<string, unknown>).address).toBe(chair.address);
    expect(opened.reused).toBe(false);

    const reopened = await service.openConference(chair.sessionId, chair.bridgeToken, {});
    expect(reopened.conference_id).toBe(opened.conference_id);
    expect(reopened.reused).toBe(true);
    expect(reopened.pin).toBe(opened.pin);
  });

  it('admits many members on one PIN — the room PIN is not consumed by a join', async () => {
    const { conferenceId, pin, one, two } = await room();

    // Four agents can join through the same conference PIN.
    expect((await conferenceRow(conferenceId))?.pin).toBe(pin);

    const roster = await service.conferenceRoster(one.sessionId, one.bridgeToken, conferenceId);
    const members = roster.members as Record<string, unknown>[];
    expect(members).toHaveLength(3);
    expect(members.filter((m) => m.role === 'owner')).toHaveLength(1);
    expect(members.map((m) => m.address)).toContain(two.address);
  });

  it('records host and engine from the fleet, and only purpose from the member', async () => {
    const { conferenceId, one, two } = await room();
    const roster = await service.conferenceRoster(one.sessionId, one.bridgeToken, conferenceId);
    const members = roster.members as Record<string, unknown>[];

    const codexMember = members.find((m) => m.address === two.address)!;
    // Declared by the agent.
    expect(codexMember.purpose).toBe('web checks');
    // Not declared by the agent: joined from hosts/agent_bus_addresses, so a
    // member cannot misreport which box or engine it is on.
    expect(codexMember.engine).toBe('codex');
    expect(codexMember.fqdn).toBe(HOST_FQDN);
    expect(codexMember.role).toBe('participant');
  });

  it('refuses a conference_id from an agent that was never invited', async () => {
    const { conferenceId } = await room();
    const stranger = await register('claude', 'stranger');

    // Knowing a UUID is not an entry ticket; only the PIN admits a newcomer.
    await expect(
      service.joinConference(stranger.sessionId, stranger.bridgeToken, {
        conferenceId,
        purpose: 'uninvited',
      }),
    ).rejects.toMatchObject({ code: 'agent_messaging_conference_not_member' });
  });

  it('mints distinct PINs for concurrent conferences', async () => {
    const chair = await register('claude', 'chair');
    const otherChair = await register('claude', 'other-chair');

    const opened = await service.openConference(chair.sessionId, chair.bridgeToken, {});
    const other = await service.openConference(otherChair.sessionId, otherChair.bridgeToken, {});

    // Every active room owns a distinct PIN.
    expect(String(other.pin)).not.toBe(String(opened.pin));
  });

  it('lets only the chair dispatch and adjourn', async () => {
    const { conferenceId, one, two } = await room();

    await expect(
      service.conferenceDispatch(one.sessionId, one.bridgeToken, {
        conferenceId,
        to: two.address,
        task: 'not yours to give',
      }),
    ).rejects.toMatchObject({ code: 'agent_messaging_conference_not_owner' });

    await expect(
      service.adjournConference(one.sessionId, one.bridgeToken, { conferenceId }),
    ).rejects.toMatchObject({ code: 'agent_messaging_conference_not_owner' });
  });

  it('takes a dispatched member off the floor and puts it back when it reports', async () => {
    const { chair, one, two, conferenceId } = await room();

    const dispatched = await service.conferenceDispatch(chair.sessionId, chair.bridgeToken, {
      conferenceId,
      to: one.address,
      task: 'check migration 0021 on host01',
      etaSeconds: 60,
    });
    expect((await memberRow(conferenceId, one.addressId))?.state).toBe('dispatched');

    // A broadcast skips it: it is holding a delivery it has not finished.
    const said = await service.conferenceSay(chair.sessionId, chair.bridgeToken, {
      conferenceId,
      content: 'status check',
    });
    const reached = (said.results as Record<string, unknown>[]).map((r) => r.address);
    expect(reached).toContain(two.address);
    expect(reached).not.toContain(one.address);

    // Reporting is an ordinary reply to the task, which is what a headless
    // member's relay-correlated output also lands as.
    await replyToTask(one, String(dispatched.message_id), {
      content: 'applied 09:12Z',
      clientMessageId: randomUUID(),
    });
    const settled = await memberRow(conferenceId, one.addressId);
    expect(settled?.state).toBe('seated');
    expect(settled?.lastReportAt).not.toBeNull();
  });

  it('settles a headless dispatch through the relay, which is the only path it has', async () => {
    const { chair, one, conferenceId } = await room();

    // Make the member genuinely headless: no attached wrapper, so the relay is
    // allowed to claim for it and it will never call a tool of its own.
    await service.finishSession(one.sessionId, one.bridgeToken, 'completed');
    const relay = await service.registerRelay(host, {
      username: `${PREFIX}-one`,
      instanceId: randomUUID(),
      wrapperVersion: 'test',
        capabilities: { execution_contract_version: 2 },
    });

    const dispatched = await service.conferenceDispatch(chair.sessionId, chair.bridgeToken, {
      conferenceId,
      to: one.address,
      task: 'run the migration',
    });
    expect((await memberRow(conferenceId, one.addressId))?.state).toBe('dispatched');

    const claimId = randomUUID();
    const claimed = await service.claimForRelay(String(relay.relay_id), String(relay.relay_token), claimId);
    expect(claimed).not.toBeNull();
    expect(String((claimed as unknown as Record<string, unknown>).message_id)).toBe(String(dispatched.message_id));

    // A headless member never calls agent_reply: the relay correlates its final
    // output and posts it here. Hooking only the tool path would leave every
    // headless member stuck in `dispatched` forever.
    await service.acknowledgeRelayDelivery(String(relay.relay_id),String(relay.relay_token),String(dispatched.message_id),{claimId,outcome:'accepted'});
    await service.replyFromRelayDelivery(
      String(relay.relay_id),
      String(relay.relay_token),
      String(dispatched.message_id),
      { claimId, content: 'applied 09:12Z', clientMessageId: randomUUID() },
    );

    // Deliberately no maintenance() call. The sweep would return this member to
    // `seated` at its dispatch deadline anyway, so running it here would make a
    // broken relay hook look exactly like a working one.
    const settled = await memberRow(conferenceId, one.addressId);
    expect(settled?.state).toBe('seated');
    expect(settled?.lastReportAt).not.toBeNull();
    expect(settled?.mode).toBe('headless');
  });

  /** An invitee only its relay can reach: no attached wrapper, so the relay claims for it. */
  async function headlessInvitee(label: string) {
    const invitee = await register('codex', label);
    await service.finishSession(invitee.sessionId, invitee.bridgeToken, 'completed');
    const relay = await service.registerRelay(host, {
      username: `${PREFIX}-${label}`,
      instanceId: randomUUID(),
      wrapperVersion: 'test',
      capabilities: { execution_contract_version: 2 },
    });
    return { invitee, relayId: String(relay.relay_id), relayToken: String(relay.relay_token) };
  }
  const inviteState = async (chair: AgentIdentity, conferenceId: string, address: string) =>
    ((await service.conferenceRoster(chair.sessionId, chair.bridgeToken, conferenceId)).members as Array<
      Record<string, unknown>
    >).find((m) => m.address === address);

  it('marks a headless invitee declined when its relay turn answers without joining', async () => {
    const { chair, conferenceId } = await room();
    const { invitee, relayId, relayToken } = await headlessInvitee('declines');
    const invited = await service.inviteToConference(chair.sessionId, chair.bridgeToken, { conferenceId, to: [invitee.address] });
    const inviteId = String((invited.results as Record<string, unknown>[])[0]!.message_id);
    const claimId = randomUUID();
    const claimed = await service.claimForRelay(relayId, relayToken, claimId);
    expect(String((claimed as unknown as Record<string, unknown>).message_id)).toBe(inviteId);
    await service.acknowledgeRelayDelivery(relayId, relayToken, inviteId, { claimId, outcome: 'accepted' });
    // The run could not call agent_conf_join (no MCP approval in exec mode) and said so.
    await service.replyFromRelayDelivery(relayId, relayToken, inviteId, {
      claimId,
      content: 'Cannot join: interactive MCP approval is unavailable here.',
      clientMessageId: randomUUID(),
    });
    await service.acknowledgeRelayDelivery(relayId, relayToken, inviteId, { claimId, outcome: 'completed' });
    expect(await memberRow(conferenceId, invitee.addressId)).toMatchObject({ state: 'declined', joinedAt: null });
    expect(await inviteState(chair, conferenceId, invitee.address)).toMatchObject({
      state: 'declined',
      joined_at: null,
      invite: { message_id: inviteId, status: 'completed', error_code: null },
    });
    await expect(
      service.conferenceDispatch(chair.sessionId, chair.bridgeToken, { conferenceId, to: invitee.address, task: 'x' }),
    ).rejects.toMatchObject({ code: 'agent_messaging_conference_not_joined' });
  });

  it('marks an invitee unavailable when its INVITE dies, and lets the chair invite again', async () => {
    const { chair, conferenceId } = await room();
    const { invitee, relayId, relayToken } = await headlessInvitee('dies');
    const invited = await service.inviteToConference(chair.sessionId, chair.bridgeToken, { conferenceId, to: [invitee.address] });
    const inviteId = String((invited.results as Record<string, unknown>[])[0]!.message_id);
    const claimId = randomUUID();
    await service.claimForRelay(relayId, relayToken, claimId);
    await service.acknowledgeRelayDelivery(relayId, relayToken, inviteId, {
      claimId,
      outcome: 'dead',
      errorCode: 'native_transcript_missing',
    });
    expect(await inviteState(chair, conferenceId, invitee.address)).toMatchObject({
      state: 'unavailable',
      invite: { message_id: inviteId, status: 'dead', error_code: 'native_transcript_missing' },
    });
    const again = await service.inviteToConference(chair.sessionId, chair.bridgeToken, { conferenceId, to: [invitee.address] });
    expect((again.results as Record<string, unknown>[])[0]).toMatchObject({ delivered: true });
    expect(await memberRow(conferenceId, invitee.addressId)).toMatchObject({ state: 'invited' });
    const rows = await db
      .select()
      .from(agentBusConferenceMembers)
      .where(eq(agentBusConferenceMembers.conferenceId, conferenceId));
    expect(rows.filter((row) => row.addressId === invitee.addressId)).toHaveLength(1);
  });

  it('marks an invitee unavailable when its relay finds no transcript to wake', async () => {
    const { chair, conferenceId } = await room();
    const { invitee, relayId, relayToken } = await headlessInvitee('no-transcript');
    await owner.patch('agentBusAddresses', invitee.addressId, { continuity: 'reset' });
    const invited = await service.inviteToConference(chair.sessionId, chair.bridgeToken, { conferenceId, to: [invitee.address] });
    const inviteId = String((invited.results as Record<string, unknown>[])[0]!.message_id);
    expect(await service.claimForRelay(relayId, relayToken, randomUUID())).toBeNull();
    expect(await inviteState(chair, conferenceId, invitee.address)).toMatchObject({
      state: 'unavailable',
      invite: { message_id: inviteId, status: 'dead', error_code: 'native_transcript_missing' },
    });
  });

  it('keeps an attached invitee invited after it answers, since it may still join', async () => {
    const { chair, conferenceId } = await room();
    const invitee = await register('grok', 'answers');
    const invited = await service.inviteToConference(chair.sessionId, chair.bridgeToken, { conferenceId, to: [invitee.address] });
    await replyToTask(invitee, String((invited.results as Record<string, unknown>[])[0]!.message_id), {
      content: 'joining in a minute',
      clientMessageId: randomUUID(),
    });
    expect((await memberRow(conferenceId, invitee.addressId))?.state).toBe('invited');
    // A declined invitation is still an invitation: joining by conference_id seats it.
    await patchMember(conferenceId, invitee.addressId, { state: 'declined' });
    await service.joinConference(invitee.sessionId, invitee.bridgeToken, { conferenceId, purpose: 'approved now' });
    expect(await memberRow(conferenceId, invitee.addressId)).toMatchObject({ state: 'seated', joinedAt: expect.any(String) });
    expect(await inviteState(chair, conferenceId, invitee.address)).not.toHaveProperty('invite');
  });

  it('un-strands a dispatched member whose run never came back', async () => {
    const { chair, one, conferenceId } = await room();
    await service.conferenceDispatch(chair.sessionId, chair.bridgeToken, {
      conferenceId,
      to: one.address,
      task: 'a task whose engine is about to die',
    });

    // A headless run that dies burns its delivery attempts without ever
    // touching the member row, so only the sweep can free the floor.
    await patchMember(conferenceId, one.addressId, { dispatchDeadlineAt: '2000-01-01T00:00:00.000Z' });
    const swept = await maintainOwnedMessaging(owner.runtime);

    expect(swept.dispatches_expired).toBeGreaterThanOrEqual(1);
    const member = await memberRow(conferenceId, one.addressId);
    expect(member?.state).toBe('seated');
    // The miss stays visible: the chair can see it never reported.
    expect(member?.lastReportAt).toBeNull();
  });

  it('reports a broadcast per member instead of pretending it is atomic', async () => {
    const { chair, one, two, conferenceId } = await room();

    // Take one member out from under the fan-out mid-flight.
    await owner.patch('agentBusAddresses', two.addressId, { enabled: 0 });
    const said = await service.conferenceSay(chair.sessionId, chair.bridgeToken, {
      conferenceId,
      content: 'agenda',
    });
    const results = said.results as Record<string, unknown>[];

    expect(results).toHaveLength(2);
    expect(results.find((r) => r.address === one.address)?.delivered).toBe(true);
    const failed = results.find((r) => r.delivered === false);
    expect(failed).toBeDefined();
    expect(String(failed?.error)).toMatch(/agent_messaging/);
  });

  it('adjourns gracefully around work in flight, and cuts it off only under force', async () => {
    const { chair, one, conferenceId } = await room();
    await service.conferenceDispatch(chair.sessionId, chair.bridgeToken, {
      conferenceId,
      to: one.address,
      task: 'long job',
    });

    const graceful = await service.adjournConference(chair.sessionId, chair.bridgeToken, {
      conferenceId,
      reason: 'done',
    });
    // Cancelling a conversation revokes the lease, which kills a headless
    // member's engine mid-task. That must never be the default.
    expect(graceful.status).toBe('adjourning');
    expect(graceful.waiting_on_tasks).toBe(1);
    expect(graceful.interrupted_tasks).toBe(0);
    expect((await memberRow(conferenceId, one.addressId))?.state).toBe('dispatched');
  });

  it('force-adjourns through a running task and says how much it interrupted', async () => {
    const { chair, one, conferenceId } = await room();
    await service.conferenceDispatch(chair.sessionId, chair.bridgeToken, {
      conferenceId,
      to: one.address,
      task: 'long job',
    });

    const forced = await service.adjournConference(chair.sessionId, chair.bridgeToken, {
      conferenceId,
      reason: 'abandoned',
      force: true,
    });
    expect(forced.status).toBe('adjourned');
    expect(forced.interrupted_tasks).toBe(1);
    expect((await conferenceRow(conferenceId))?.pin).toBeNull();
  });

  it('tells the member working on a task that a forced adjourn canceled it (feedback ee3a871d)', async () => {
    const { chair, one, conferenceId } = await room();
    const task = await service.conferenceDispatch(chair.sessionId, chair.bridgeToken, { conferenceId, to: one.address, task: 'long job' });
    const claimId = randomUUID();
    expect((await claim(one, claimId))?.message_id).toBe(task.message_id);
    await service.acknowledgeSessionDelivery(one.sessionId, one.bridgeToken, String(task.message_id), { claimId, outcome: 'accepted' });
    await service.adjournConference(chair.sessionId, chair.bridgeToken, { conferenceId, reason: 'abandoned', force: true });
    const notice = await claim(one, randomUUID());
    expect(notice?.content).toMatch(/^WORK-CANCELED\/1\n/);
    expect(notice?.content).toContain('Do not continue it');
    expect(notice?.content).toContain('"cancel_reason":"abandoned"');
  });

  it('closes a draining room once its last task reports', async () => {
    const { chair, one, conferenceId } = await room();
    const dispatched = await service.conferenceDispatch(chair.sessionId, chair.bridgeToken, {
      conferenceId,
      to: one.address,
      task: 'last job',
    });
    await service.adjournConference(chair.sessionId, chair.bridgeToken, { conferenceId });

    await replyToTask(one, String(dispatched.message_id), {
      content: 'finished',
      clientMessageId: randomUUID(),
    });
    await maintainOwnedMessaging(owner.runtime);

    expect((await conferenceRow(conferenceId))?.status).toBe('adjourned');
  });

  it('adjourns overdue rooms and releases their PINs', async () => {
    const { conferenceId } = await room();
    await owner.patch('agentBusConferences', conferenceId, { deadlineAt: '2000-01-01T00:00:00.000Z' });

    const swept = await maintainOwnedMessaging(owner.runtime);
    expect(swept.conferences_adjourned).toBeGreaterThanOrEqual(1);
    const row = await conferenceRow(conferenceId);
    expect(row?.status).toBe('adjourned');
    expect(row?.pin).toBeNull();
  });

  it('spends a per-member budget rather than the call protocol s turn count', async () => {
    const { chair, one, conferenceId } = await room();

    // The join already spent one. Sixteen turns means nothing across five
    // members, so the budget is per member and the server holds it.
    let delivered = 1;
    for (let i = 0; i < AGENT_MESSAGING_CONFERENCE_MEMBER_MESSAGE_CAP * 2; i += 1) {
      const said = await service.conferenceSay(chair.sessionId, chair.bridgeToken, {
        conferenceId,
        content: `round ${i}`,
        to: one.address,
      });
      const result = (said.results as Record<string, unknown>[])[0];
      // Once the budget is gone the member has left the room, so the chair's
      // broadcast simply has nobody to reach — a closed room, not an error loop.
      if (!result || result.delivered !== true) break;
      delivered += 1;
    }

    expect(delivered).toBe(AGENT_MESSAGING_CONFERENCE_MEMBER_MESSAGE_CAP);
    const member = await memberRow(conferenceId, one.addressId);
    expect(member?.messageCount).toBe(AGENT_MESSAGING_CONFERENCE_MEMBER_MESSAGE_CAP);
    expect(member?.state).toBe('left');
  });

  /**
   * The bound has to hold against the traffic a running room actually produces.
   * Once members are talking, every exchange is an ordinary `agent_reply` — not an
   * `agent_conf_*` send — and replies used to reach no counter at all. A live
   * two-host run measured the member row at 2 while 21 messages had flown, with
   * nothing server-side able to end it before the wall-clock deadline.
   */
  it('charges ordinary replies against the budget, not just conference sends', async () => {
    const { chair, one, conferenceId } = await room();
    const before = await memberRow(conferenceId, one.addressId);
    expect(before?.messageCount).toBe(1); // the join HELLO

    const dispatched = await service.conferenceDispatch(chair.sessionId, chair.bridgeToken, {
      conferenceId,
      to: one.address,
      task: 'first task',
    });
    await replyToTask(one, String(dispatched.message_id), {
      content: 'done',
      clientMessageId: randomUUID(),
    });

    // The reply is the thing that used to be free.
    const after = await memberRow(conferenceId, one.addressId);
    expect(after?.messageCount).toBe(3); // HELLO + TASK + the reply
  });

  it('closes the spoke when a member spends its budget, instead of letting it run', async () => {
    const { chair, one, conferenceId } = await room();
    await patchMember(conferenceId, one.addressId, { messageCount: AGENT_MESSAGING_CONFERENCE_MEMBER_MESSAGE_CAP - 2 });
    const dispatched = await service.conferenceDispatch(chair.sessionId, chair.bridgeToken, {
      conferenceId,
      to: one.address,
      task: 'the last task this member can afford',
    });

    // The final reply still lands — refusing it would strand the peer, and on the
    // relay path a throw here becomes an `ambiguous` delivery.
    await replyToTask(one, String(dispatched.message_id), {
      content: 'done',
      clientMessageId: randomUUID(),
    });

    const member = await memberRow(conferenceId, one.addressId);
    expect(member?.messageCount).toBe(AGENT_MESSAGING_CONFERENCE_MEMBER_MESSAGE_CAP);
    expect(member?.state).toBe('left');

    // And the next exchange cannot happen: the conversation is closed, which both
    // skills already define as "the room closed under you — report and stop".
    await expect(
      service.conferenceSay(chair.sessionId, chair.bridgeToken, {
        conferenceId,
        content: 'anyone still there?',
        to: one.address,
      }),
    ).resolves.toMatchObject({ results: [] });
  });

  /**
   * Whichever path spends the last message must be the one that closes. The send
   * path used to increment without checking, so a send landing exactly on the cap
   * left the spoke open for one more reply and a room advertised as twelve
   * stopped at thirteen — measured on a live two-host run.
   */
  it('stops on the number it advertises, whichever path spends the last message', async () => {
    const { chair, one, conferenceId } = await room();
    await patchMember(conferenceId, one.addressId, { messageCount: AGENT_MESSAGING_CONFERENCE_MEMBER_MESSAGE_CAP - 1 });

    // A conference send is what spends the final message here, not a reply.
    const said = await service.conferenceSay(chair.sessionId, chair.bridgeToken, {
      conferenceId,
      content: 'the last message this member can afford',
      to: one.address,
    });
    expect((said.results as Record<string, unknown>[])[0]?.delivered).toBe(true);

    const member = await memberRow(conferenceId, one.addressId);
    expect(member?.messageCount).toBe(AGENT_MESSAGING_CONFERENCE_MEMBER_MESSAGE_CAP);
    expect(member?.state).toBe('left');
  });

  it('carries the conference id in the envelope so a booted member can answer', async () => {
    const { conferenceId, chair, one } = await room();
    const queued = (
      await db
        .select({ id: agentBusMessages.id })
        .from(agentBusMessages)
        .where(eq(agentBusMessages.senderAddressId, one.addressId))
        .limit(1)
    )[0]!;

    const message = await service.getMessage(chair.sessionId, chair.bridgeToken, queued.id);
    const content = String((message.message as Record<string, unknown>).content);
    // A relay-woken member's whole context is the prompt it was booted with, so
    // the id has to be inside the message body or it can never call
    // agent_conf_join to answer.
    expect(content.split('\n')[0]).toBe(`CONF/1 HELLO conference=${conferenceId} purpose=db checks`);
  });

  it('adjourns open rooms when the host stops being eligible', async () => {
    const { conferenceId } = await room();

    await owner.change((context) => void suspendOwnedMessaging(context, host.id, 'host_inactive'));

    const row = await conferenceRow(conferenceId);
    // Left open, a room whose chair is gone still holds a PIN and still admits
    // joiners to a meeting nobody can run.
    expect(row?.status).toBe('adjourned');
    expect(row?.pin).toBeNull();
  });

  it.each(['codex', 'claude', 'grok', 'kimi'] as const)('refuses a %s chair without a live receiver and permits retry after recovery', async (engine) => {
    const chair = await register(engine, 'chair');
    const member = await register('claude', 'new-member');
    const opened = await service.openConference(chair.sessionId, chair.bridgeToken, {});
    const pin = String(opened.pin);
    const conferenceId = String(opened.conference_id);
    owner.detach(chair.sessionId, 'receiver');
    await expect(service.joinConference(member.sessionId, member.bridgeToken, { pin })).rejects.toMatchObject({
      code: 'agent_messaging_conference_chair_not_listening',
    });
    expect(await memberRow(conferenceId, member.addressId)).toBeUndefined();
    expect((await conferenceRow(conferenceId))!.pin).toBe(pin);
    // A wrapper that reconnects its session has not started to listen yet.
    owner.detach(chair.sessionId);
    await owner.attachSession(chair.sessionId);
    await expect(service.joinConference(member.sessionId, member.bridgeToken, { pin })).rejects.toMatchObject({
      code: 'agent_messaging_conference_chair_not_listening',
    });
    owner.attachReceiver(chair.sessionId);
    await service.joinConference(member.sessionId, member.bridgeToken, { pin });
    expect((await memberRow(conferenceId, member.addressId))!.state).toBe('seated');
    await service.finishSession(chair.sessionId, chair.bridgeToken, 'completed');
    // An already seated invitee cannot bypass liveness through the UUID path.
    await expect(service.joinConference(member.sessionId, member.bridgeToken, { conferenceId })).rejects.toMatchObject({
      code: 'agent_messaging_conference_chair_not_listening',
    });
  });


  describe('open-or-join (join_existing)', () => {
    const SHARED = `/tmp/${PREFIX}/shared-checkout`;
    const openOrJoin = (agent: AgentIdentity, topic = 'Discuss together and agree') =>
      service.openConference(agent.sessionId, agent.bridgeToken, { topic, joinExisting: true });
    const rooms = async () =>
      await db
        .select()
        .from(agentBusConferences)
        .innerJoin(agentBusAddresses, eq(agentBusAddresses.id, agentBusConferences.ownerAddressId))
        .where(eq(agentBusAddresses.hostId, host.id));
    const openRooms = async () => (await rooms()).filter((row) => row.agent_bus_conferences.status === 'open');

    it('puts seven simultaneous callers in one room, one chair and six participants', async () => {
      const agents = await Promise.all(
        Array.from({ length: 7 }, (_, n) => register(n % 2 ? 'claude' : 'codex', `racer-${n}`, SHARED)),
      );
      const topics = ['Discuss together and agree', '  discuss TOGETHER   and agree ', 'Discuss together and agree'];
      const answers = await Promise.all(agents.map((agent, n) => openOrJoin(agent, topics[n % topics.length])));

      expect(new Set(answers.map((answer) => answer.conference_id)).size).toBe(1);
      expect(answers.filter((answer) => answer.role === 'owner')).toHaveLength(1);
      const joined = answers.filter((answer) => answer.joined === true);
      expect(joined).toHaveLength(6);
      for (const answer of joined) {
        expect(answer).toMatchObject({ role: 'participant', reused: true, pin: null });
        // A participant is told who chairs and is never handed the PIN.
        expect((answer.chair as Record<string, unknown>).address).toBeTruthy();
      }
      const chairAnswer = answers.find((answer) => answer.role === 'owner')!;
      expect(String(chairAnswer.pin)).toMatch(/^[0-9]{4}$/);

      expect(await openRooms()).toHaveLength(1);
      const roster = await service.conferenceRoster(agents[0]!.sessionId, agents[0]!.bridgeToken, String(chairAnswer.conference_id));
      expect(roster.members as unknown[]).toHaveLength(7);
    });

    it('joins the room of a caller that was queued just ahead, not a second one', async () => {
      const winner = await register('claude', 'race-winner', SHARED);
      const loser = await register('codex', 'race-loser', SHARED);
      const release = await owner.hold();
      const answers = [openOrJoin(winner, 'race'), openOrJoin(loser, 'race')];
      await release();
      const [first, second] = await Promise.all(answers);
      expect(first).toMatchObject({ joined: false, role: 'owner' });
      expect(second).toMatchObject({ conference_id: first!.conference_id, joined: true, role: 'participant', pin: null });
      expect(await openRooms()).toHaveLength(1);
    });

    it('is idempotent: a seated caller asking again is not charged a second HELLO', async () => {
      const chair = await register('claude', 'idem-chair', SHARED);
      const peer = await register('codex', 'idem-peer', SHARED);
      const first = await openOrJoin(chair);
      const joined = await openOrJoin(peer);
      const again = await openOrJoin(peer);
      expect(joined.conference_id).toBe(first.conference_id);
      expect(again).toMatchObject({ conference_id: first.conference_id, joined: true, role: 'participant' });
      expect((await memberRow(String(first.conference_id), peer.addressId))?.messageCount).toBe(1);
      const chairAgain = await openOrJoin(chair);
      expect(chairAgain).toMatchObject({ conference_id: first.conference_id, reused: true, joined: false, role: 'owner', pin: first.pin });
    });

    it('does not cross repository identities', async () => {
      const here = await register('claude', 'here', SHARED);
      const elsewhere = await register('claude', 'elsewhere', `/tmp/${PREFIX}/other-checkout`);
      const a = await openOrJoin(here);
      const b = await openOrJoin(elsewhere);
      expect(b.conference_id).not.toBe(a.conference_id);
      expect(b).toMatchObject({ joined: false, role: 'owner' });
    });

    it('matches the topic exactly after normalization, never loosely', async () => {
      const one = await register('claude', 'topic-one', SHARED);
      const two = await register('claude', 'topic-two', SHARED);
      const a = await openOrJoin(one, 'release plan');
      const b = await openOrJoin(two, 'release plan v2');
      expect(b.conference_id).not.toBe(a.conference_id);
    });

    it('never joins a room that was not opened for rendezvous, nor lists it to an outsider', async () => {
      const chair = await register('claude', 'private-chair', SHARED);
      const outsider = await register('claude', 'outsider', SHARED);
      const privateRoom = await service.openConference(chair.sessionId, chair.bridgeToken, { topic: 'Discuss together and agree' });
      const answer = await openOrJoin(outsider);
      expect(answer.conference_id).not.toBe(privateRoom.conference_id);
      expect(answer).toMatchObject({ joined: false, role: 'owner' });
      expect(await memberRow(String(privateRoom.conference_id), outsider.addressId)).toBeUndefined();
      expect((await service.listConferences(outsider.sessionId, outsider.bridgeToken)).conferences).toHaveLength(1);
    });

    it('joins the invitation the caller already holds when its topic matches', async () => {
      const chair = await register('claude', 'inviter', SHARED);
      const invitee = await register('codex', 'invited', `/tmp/${PREFIX}/unrelated-checkout`);
      const opened = await service.openConference(chair.sessionId, chair.bridgeToken, { topic: 'Pick the schema' });
      await service.inviteToConference(chair.sessionId, chair.bridgeToken, { conferenceId: String(opened.conference_id), to: [invitee.address] });
      const answer = await openOrJoin(invitee, 'pick the SCHEMA');
      expect(answer).toMatchObject({ conference_id: opened.conference_id, joined: true, role: 'participant', pin: null });
      expect((await memberRow(String(opened.conference_id), invitee.addressId))?.state).toBe('seated');
    });

    it('requires a topic, since the topic is the whole key', async () => {
      const agent = await register('claude', 'no-topic', SHARED);
      await expect(service.openConference(agent.sessionId, agent.bridgeToken, { joinExisting: true })).rejects.toMatchObject({ status: 422 });
      await expect(service.openConference(agent.sessionId, agent.bridgeToken, { joinExisting: true, topic: '   ' })).rejects.toMatchObject({ status: 422 });
    });

    it('reports a full room instead of opening a rival', async () => {
      const chair = await register('claude', 'full-chair', SHARED);
      const peer = await register('claude', 'full-peer', SHARED);
      const late = await register('claude', 'full-late', SHARED);
      await service.openConference(chair.sessionId, chair.bridgeToken, { topic: 'tiny', maxMembers: 2, joinExisting: true });
      await openOrJoin(peer, 'tiny');
      await expect(openOrJoin(late, 'tiny')).rejects.toMatchObject({ code: 'agent_messaging_conference_full' });
      expect(await openRooms()).toHaveLength(1);
    });

    it('reports a chair that is not listening instead of opening a rival', async () => {
      const chair = await register('claude', 'deaf-chair', SHARED);
      const peer = await register('claude', 'deaf-peer', SHARED);
      await openOrJoin(chair, 'deaf');
      owner.detach(chair.sessionId, 'receiver');
      await expect(openOrJoin(peer, 'deaf')).rejects.toMatchObject({ code: 'agent_messaging_conference_chair_not_listening' });
      expect(await openRooms()).toHaveLength(1);
    });

    it('releases the key with the room, so the topic can be convened again', async () => {
      const chair = await register('claude', 'again-chair', SHARED);
      const peer = await register('claude', 'again-peer', SHARED);
      const first = await openOrJoin(chair, 'again');
      await service.adjournConference(chair.sessionId, chair.bridgeToken, { conferenceId: String(first.conference_id), force: true });
      const second = await openOrJoin(peer, 'again');
      expect(second.conference_id).not.toBe(first.conference_id);
      expect(second).toMatchObject({ joined: false, role: 'owner' });
      const chair2 = await register('codex', 'again-chair-2', SHARED);
      expect((await openOrJoin(chair2, 'again')).conference_id).toBe(second.conference_id);
      // An expired room frees its key too, even though nothing adjourned it explicitly.
      await owner.patch('agentBusConferences', String(second.conference_id), { deadlineAt: '2000-01-01T00:00:00.000Z' });
      const third = await register('claude', 'again-third', SHARED);
      expect((await openOrJoin(third, 'again')).conference_id).not.toBe(second.conference_id);
    });

    it('leaves ordinary open untouched: no key, rooms stay independent', async () => {
      const a = await register('claude', 'plain-a', SHARED);
      const b = await register('claude', 'plain-b', SHARED);
      const roomA = await service.openConference(a.sessionId, a.bridgeToken, { topic: 'same' });
      const roomB = await service.openConference(b.sessionId, b.bridgeToken, { topic: 'same' });
      expect(roomA.conference_id).not.toBe(roomB.conference_id);
      expect(roomA).toMatchObject({ joined: false, role: 'owner' });
      expect((await conferenceRow(String(roomA.conference_id)))?.rendezvousKey).toBeNull();
    });
  });

});
