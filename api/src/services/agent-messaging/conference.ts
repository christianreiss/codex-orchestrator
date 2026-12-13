import { ownerRuntimeFor } from '../../control-plane/state/runtime.js';
import { OwnedConferences } from './owned-conference.js';

import type { Database } from '../../db/client.js';
import type { Keyring } from '../../security/keyring.js';

/**
 * What the coordinator needs from the rest of the bus.
 *
 * Conferences ride on ordinary two-party conversations, so every primitive here
 * is one the 1:1 path already owns: address resolution, bridge authentication,
 * and conversation cancellation. Conferences own their four-digit PIN space. Naming them
 * as an interface rather than reaching into the service keeps the direction of
 * the dependency one-way and makes the room's own rules the only thing this
 * file is about.
 */
export interface ConferenceCore {
  readonly db: Database;
  readonly keyring: Keyring;
  readonly presenceFreshSeconds: number;
}

export class ConferenceCoordinator {
  constructor(private readonly core: ConferenceCore) {}

  private owned() { const owner=ownerRuntimeFor(this.core.db); return new OwnedConferences(owner,this.core.keyring); }

  /**
   * Open a conference and mint the room PIN.
   *
   * One open conference per owner. A second would give the chair two rooms to
   * keep straight and two budgets to spend, and every mechanism here -- the
   * roster, the floor, the adjourn authority -- assumes the chair is running one
   * meeting. Re-opening returns the existing room rather than minting a rival.
   *
   * `joinExisting` is the opt-in open-or-join. Agents launched with the same
   * "discuss together" prompt cannot see each other's rooms (listing is
   * membership-scoped, and it must stay that way), so each used to open its own.
   * With the flag the caller names a topic and, inside one transaction: a room it
   * already chairs is returned as before; else a live room it is already a member
   * of with that topic is joined; else a live rendezvous room for the same
   * repository identity and topic is joined; else it opens a room stamped with
   * that rendezvous key. A room opened without the flag has no key and is never
   * found this way. The key's UNIQUE index is the race arbiter: of two
   * simultaneous first openers one INSERT fails, and its retry finds the winner.
   */
  async open(
    sessionId: string,
    bridgeToken: string,
    input: {
      topic?: string | null;
      purpose?: string | null;
      ttlSeconds?: number | null;
      maxMembers?: number | null;
      joinExisting?: boolean | null;
    } = {},
  ): Promise<Record<string, unknown>> {
    const owner=this.owned(); return await owner.open(sessionId,bridgeToken,input);
  }

  /**
   * Invite addresses into the room.
   *
   * This is the path that makes a conference usable on a cluster: an idle host
   * is woken by its relay with the invite as its prompt, so no human carries
   * anything. A host with a wrapper already attached is skipped by the relay by
   * design and its invite simply waits in the queue until that session listens
   * -- which is exactly the case the PIN still exists to cover.
   *
   * Not atomic, and deliberately not pretending to be: each member is its own
   * conversation and its own delivery, so the result is per member and a partial
   * fan-out is reported rather than rolled back.
   */
  async invite(
    sessionId: string,
    bridgeToken: string,
    input: { conferenceId: string; to: string[]; note?: string | null },
  ): Promise<Record<string, unknown>> {
    const owner=this.owned(); return await owner.invite(sessionId,bridgeToken,input);
  }

  /**
   * Join a room, by PIN or by invitation.
   *
   * The PIN path is multi-use: four
   * agents dial the same four digits, so this must
   * never clear the PIN on success. It dies with the room's deadline or when the
   * room fills, not on first use.
   *
   * The `conference_id` path exists for a relay-woken invitee, which learns the
   * id from the invite it was booted with. It requires an existing member row,
   * so knowing a UUID is not by itself an entry ticket.
   */
  async join(
    sessionId: string,
    bridgeToken: string,
    input: { pin?: string | null; conferenceId?: string | null; purpose?: string | null; content?: string | null },
  ): Promise<Record<string, unknown>> {
    const owner=this.owned(); return await owner.join(sessionId,bridgeToken,input);
  }

  async roster(sessionId: string, bridgeToken: string, conferenceId: string): Promise<Record<string, unknown>> {
    const owner=this.owned(); return await owner.roster(sessionId,bridgeToken,conferenceId);
  }

  /**
   * The live rooms this agent chairs, is invited to, or sits in.
   *
   * Membership-scoped on purpose: a room is entered by invitation or PIN, so a
   * fleet-wide directory would hand every agent a list of meetings it was never
   * asked to. What this does fix is the observed failure: an agent about to
   * open a room can see the invitation already waiting for it, and a member can
   * find a room again after losing its id. The PIN is never listed; the chair
   * gets it back from `agent_conf_open`, which returns the existing room.
   */
  async list(sessionId: string, bridgeToken: string): Promise<Record<string, unknown>> {
    const owner=this.owned(); return await owner.list(sessionId,bridgeToken);
  }

  /**
   * Say something. The chair broadcasts; a participant may only address the chair.
   *
   * A participant's `to` is ignored rather than rejected: the star has no edge
   * between participants, so there is nowhere for it to go, and failing the call
   * would punish an agent for a topology it cannot see.
   */
  async say(
    sessionId: string,
    bridgeToken: string,
    input: { conferenceId: string; content: string; to?: string | null },
  ): Promise<Record<string, unknown>> {
    const owner=this.owned(); return await owner.say(sessionId,bridgeToken,input);
  }

  /**
   * Hand a task to one participant and take it off the floor.
   *
   * The member goes to `dispatched`, which excludes it from broadcast until its
   * report lands. `dispatch_deadline_at` is what the maintenance sweep uses to
   * notice a member whose run died: a headless task that never returns burns its
   * delivery attempts silently, and without the deadline the chair would wait
   * forever on a report that is not coming.
   */
  async dispatch(
    sessionId: string,
    bridgeToken: string,
    input: { conferenceId: string; to: string; task: string; etaSeconds?: number | null },
  ): Promise<Record<string, unknown>> {
    const owner=this.owned(); return await owner.dispatch(sessionId,bridgeToken,input);
  }

  /**
   * Close the room.
   *
   * Graceful by default. Cancelling a conversation revokes any lease on it, and
   * a headless member mid-run is having its lease renewed on a ticker -- so a
   * blanket cancel kills a running engine process mid-task. That is sometimes
   * what the chair wants and never what it should get by accident, so the
   * default leaves dispatched members to finish and the room lands in
   * `adjourning` until their reports arrive or the sweep expires them. `force`
   * is the decisive form, and it reports how much work it interrupted.
   */
  async adjourn(
    sessionId: string,
    bridgeToken: string,
    input: { conferenceId: string; reason?: string | null; force?: boolean },
  ): Promise<Record<string, unknown>> {
    const owner=this.owned(); return await owner.adjourn(sessionId,bridgeToken,input);
  }
}
