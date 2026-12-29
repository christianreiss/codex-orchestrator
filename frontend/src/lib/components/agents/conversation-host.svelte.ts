/**
 * Everything a direct conversation needs, shared by the Chats list and the
 * Graph's conversation drawer: the session and daemon reads, one daemon join,
 * the server-corrected clock, the live feed of the open conversation, local
 * unread, the one `ConversationState` and the drafts of the rooms. Constructed
 * once by the Agents page during component init, so everything written here
 * survives the Chats/Graph switch.
 */
import { fromStore } from "svelte/store";
import { useQueryClient } from "@tanstack/svelte-query";
import { agentSessionKeys, agentSessionsQuery, type AgentSessionRow } from "#lib/api/agentSessions.ts";
import { hostDaemonsQuery } from "#lib/api/hostDaemons.ts";
import { authStore } from "#lib/stores/auth.ts";
import { clientClock } from "#lib/agents/directory.ts";
import { watchClientEvents, type ClientFeedState } from "#lib/portal/client-events.ts";
import { joinDaemon, remoteForAgent, rowForRemote, type DaemonLink } from "#lib/agents/daemon.ts";
import { baseline, markSeen, readSeen, seenKey, unreadAgents, writeSeen, type SeenMap } from "#lib/agents/unread.ts";
import { createConversationState } from "./conversation-state.svelte";
import { conversationGate } from "./conversation-gate";
import { isOwner } from "../users/roles";
import { RoomDrafts } from "./room-drafts.svelte";
import { agentName } from "./session-text";

const storage = () => { try { return globalThis.localStorage ?? null; } catch { return null; } };

export class ConversationHost {
  readonly #auth = fromStore(authStore);
  readonly #client = useQueryClient();
  readonly sessions = agentSessionsQuery();
  readonly conversation;
  readonly rooms = new RoomDrafts(() => isOwner(this.#auth.current.user?.access_level));

  /** Wall clock, ticking once a second only while the page is visible. */
  clock = $state(Date.now());
  visible = $state(typeof document === "undefined" || document.visibilityState !== "hidden");
  feedState = $state<ClientFeedState | "idle">("idle");
  #feedRetry = $state(0);
  #seen = $state<SeenMap>({});
  #seenLoaded = $state(false);

  canManage = $derived(this.#auth.current.can("agent_portal.manage"));
  canReadTranscript = $derived(this.#auth.current.can("agent_portal.reveal_transcript"));
  /** Daemon sessions need `agent_messaging.manage`; without it the list has no daemon rows and never asks for them. */
  canRemoteManage = $derived(this.#auth.current.can("agent_messaging.manage"));
  readonly daemonHosts = hostDaemonsQuery(() => this.canRemoteManage);
  enabled = $derived(this.sessions.data?.enabled ?? true);
  /** Server-corrected clock in ms. */
  now = $derived(clientClock(this.sessions.data, this.sessions.dataUpdatedAt, this.clock));
  join = $derived(joinDaemon(this.sessions.data?.sessions ?? [], this.canRemoteManage ? (this.daemonHosts.data?.hosts ?? null) : null));
  /** The daemon rows are known (or not wanted), so a missing row is really missing. */
  settled = $derived(Boolean(this.sessions.data) && !this.sessions.isFetching &&
    (!this.canRemoteManage || (!this.daemonHosts.isPending && !this.daemonHosts.isFetching)));
  unread = $derived(unreadAgents(this.#seen, this.join.rows));

  readonly #selected: () => string | null;

  /** `selected` names the open conversation: a row id, or a daemon session id (`?remote=`). */
  constructor(selected: () => string | null) {
    this.#selected = selected;
    this.conversation = createConversationState({
      canSend: (target) => this.canSend(target),
      actor: () => String(this.#auth.current.user?.id ?? ""),
      daemon: (target) => this.link(target),
    });

    $effect(() => {
      const onVisibility = () => (this.visible = document.visibilityState !== "hidden");
      document.addEventListener("visibilitychange", onVisibility);
      return () => document.removeEventListener("visibilitychange", onVisibility);
    });
    // The clock only drives running times and relative stamps; a hidden tab needs neither.
    $effect(() => {
      if (!this.visible) return;
      this.clock = Date.now();
      const timer = setInterval(() => (this.clock = Date.now()), 1000);
      return () => clearInterval(timer);
    });
    // The live feed follows the open conversation. A stand-in row has no Portal session to watch.
    $effect(() => {
      const id = this.#feedId;
      void this.#feedRetry;
      if (!this.canReadTranscript || !id || !this.enabled) { this.feedState = "idle"; return; }
      try {
        return watchClientEvents({
          sessionId: id,
          status: (state) => (this.feedState = state),
          refresh: (timeline) => {
            void this.#client.invalidateQueries({ queryKey: agentSessionKeys.list });
            if (timeline) void this.#client.invalidateQueries({ queryKey: agentSessionKeys.events(id) });
          },
        });
      } catch {
        this.feedState = "reconnecting";
      }
    });
    // Local unread: first sight is read; the open, visible conversation is read.
    const key = () => seenKey(this.#auth.current.user?.id);
    $effect(() => {
      this.#seen = readSeen(storage(), key());
      this.#seenLoaded = true;
    });
    $effect(() => {
      if (!this.#seenLoaded) return;
      let next = baseline(this.#seen, this.join.rows) ?? this.#seen;
      const open = this.selected;
      if (open && this.visible) next = markSeen(next, open) ?? next;
      if (next !== this.#seen) { this.#seen = next; writeSeen(storage(), key(), next); }
    });
  }

  /** The open conversation's id as the URL (or the Graph drawer) names it. */
  selectedId = $derived.by(() => this.#selected());
  /**
   * The open conversation's row: by row id, by its daemon session id, or, for
   * an earlier run folded into a daemon conversation, by that conversation;
   * null while unknown or gone.
   */
  selected = $derived.by<AgentSessionRow | null>(() => {
    const id = this.selectedId;
    if (!id) return null;
    const direct = this.join.rows.find((row) => row.id === id) ?? rowForRemote(this.join, id);
    if (direct) return direct;
    const run = (this.sessions.data?.sessions ?? []).find((row) => row.id === id);
    const remote = remoteForAgent(run, (this.daemonHosts.data?.hosts ?? []).flatMap((host) => host.sessions));
    return remote ? (rowForRemote(this.join, remote.id) ?? null) : null;
  });
  /**
   * The Portal session the live feed watches: a string, so a refreshed row
   * (a new object for the same session) does not restart the feed, whose
   * open would refresh the row again.
   */
  #feedId = $derived.by(() => {
    const row = this.selected;
    return row && !this.link(row)?.standIn ? row.id : null;
  });
  #lastShown: AgentSessionRow | null = null;
  /**
   * The row an open conversation renders. It keeps its last value once the
   * selection clears: query option stores (`toStore`) run in their own effect
   * root and can re-read a component's props before the `{#if}` around it is
   * torn down, so a mounted conversation must never see its row become null.
   */
  shown = $derived.by<AgentSessionRow | null>(() => {
    const row = this.selected;
    if (row) this.#lastShown = row;
    return row ?? this.#lastShown;
  });
  /** A selection that names no known conversation once the reads have settled. */
  missing = $derived(Boolean(this.selectedId) && this.settled && !this.selected);

  /** Something unsent, in a direct conversation or a room. */
  get dirty() { return this.conversation.dirty || this.rooms.dirty; }

  link(row: AgentSessionRow): DaemonLink | null {
    return this.join.links.get(row.id) ?? null;
  }

  /** Whether the operator may send to this row now: permissions and the conversation gate, never transport staleness (INT-6). */
  canSend(target: AgentSessionRow): boolean {
    if (!this.canManage || !this.canReadTranscript || !this.enabled) return false;
    const link = this.link(target);
    const gate = conversationGate(target, agentName(target), link, this.now);
    // An open question makes the send an answer, which needs the agent ready, except typed text for a busy agent.
    if (target.pending_prompt) return gate.canAnswer || gate.canAnswerText;
    if (gate.sendability === "no") return false;
    // Waking or restarting a daemon conversation needs daemon management and a host that takes work.
    return !this.conversation.resumes(target) || (this.canRemoteManage && !gate.composerReason);
  }

  refresh() {
    void this.#client.invalidateQueries({ queryKey: ["host-daemons"] });
    void this.#client.invalidateQueries({ queryKey: ["daemon-sessions"] });
    void this.#client.invalidateQueries({ queryKey: agentSessionKeys.all });
    if (this.feedState === "reconnecting") this.#feedRetry++;
  }
}

export function createConversationHost(selected: () => string | null) {
  return new ConversationHost(selected);
}
