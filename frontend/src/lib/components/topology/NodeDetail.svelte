<script lang="ts">
  /**
   * One selected agent or host in full: what it is and does, the way to talk to it, its facts, and at the end
   * what can be stopped. Every action is confirmed and reports what the server observed.
   */
  import { createQuery } from "@tanstack/svelte-query";
  import { resolve } from "$app/paths";
  import MessageCircleIcon from "@lucide/svelte/icons/message-circle";
  import PlusIcon from "@lucide/svelte/icons/plus";
  import ServerIcon from "@lucide/svelte/icons/server";
  import XIcon from "@lucide/svelte/icons/x";
  import { forceCloseMutation, requestCloseMutation } from "#lib/api/agentSessions.ts";
  import { api } from "#lib/api/client.ts";
  import {
    disconnectCommunicatorMutation,
    stopDaemonSessionMutation,
    stopNativeSessionMutation,
    terminateCommunicatorMutation,
    type Topology,
    type TopologyAgent,
    type TopologyCommunicator,
    type TopologyDisconnect,
  } from "#lib/api/topology.ts";
  import { hostWrapperTarget, isWrapperBehind, wrapperRolloutQuery } from "#lib/api/wrapper-rollout.ts";
  import { term } from "#lib/agents/vocabulary.ts";
  import { hostShort, MARK } from "#lib/components/agents/inbox-text.ts";
  import { Fact, Facts, IconAction, MoreOptions } from "#lib/components/page/index.ts";
  import EngineAvatar from "#lib/components/portal/EngineAvatar.svelte";
  import { Button } from "#lib/components/ui/button/index.ts";
  import CopyButton from "#lib/components/ui/copy-button/copy-button.svelte";
  import { engineLabel, isEngine } from "#lib/constants/engines.ts";
  import type { Presence } from "#lib/portal/types.ts";
  import { authStore } from "#lib/stores/auth.ts";
  import { presenceState } from "#lib/topology/agent-state.ts";
  import { actionReason, ageLabel, communicatorLabel, shortId, type ActionPhase, type GraphItem } from "#lib/topology/model.ts";
  import { cn } from "#lib/utils/cn.ts";
  import { formatDateTime } from "#lib/utils/format.ts";
  import ConfirmAction from "./ConfirmAction.svelte";
  import SupervisorStatus from "./SupervisorStatus.svelte";

  type Props = {
    snapshot: Topology | undefined;
    item: GraphItem | null;
    onselect: (id: string | null) => void;
    onchat?: (id: string) => void;
    onspawn?: (host: number) => void;
    /** The host's agents are folded away in the graph. */
    collapsed?: boolean;
    ontoggle?: (id: string) => void;
    /** An agent node's `agent_state` code: the Chats list's word (AGENTS-14). */
    stateOf?: (node: TopologyAgent) => string;
    stateText?: (node: TopologyAgent) => string;
    needsYou?: (node: TopologyAgent) => boolean;
  };
  let { snapshot, item, onselect, onchat, onspawn, collapsed = false, ontoggle, stateOf = presenceState, stateText = (node) => term("agent_state", stateOf(node)) ?? node.presence, needsYou = () => false }: Props = $props();
  const rollout = wrapperRolloutQuery();

  const node = $derived(item?.node ?? null);
  const communicator = $derived(node?.kind === "communicator" ? node : null);
  const agent = $derived(node?.kind === "agent" ? node : null);
  const ghost = $derived(item?.ghost ?? null);
  const agentsById = $derived(new Map((snapshot?.agents ?? []).map((a) => [a.id, a])));
  const communicatorsById = $derived(new Map((snapshot?.communicators ?? []).map((c) => [c.id, c])));
  const children = $derived(
    communicator ? communicator.agent_ids.flatMap((id) => (agentsById.get(id) ? [agentsById.get(id)!] : [])) : [],
  );
  const parent = $derived(agent && agent.association.parent_id !== "server" ? (communicatorsById.get(agent.association.parent_id) ?? null) : null);

  const canPortal = $derived($authStore.can("agent_portal.manage"));
  const canRemote = $derived($authStore.can("agent_messaging.manage"));

  // ── actions ────────────────────────────────────────────────────────────────
  type ActionKind = "disconnect" | "terminate" | "request_close" | "stop_process" | "end_record";
  // The target is captured when the dialog opens: after a disconnect the live
  // tree no longer has it, and the dialog must keep saying who it was about.
  type Frozen = { kind: ActionKind; id: string; communicator: TopologyCommunicator | null; agent: TopologyAgent | null; affected: string[] };
  let action = $state<Frozen | null>(null);
  let phase = $state<ActionPhase>("confirm");
  let errorMessage = $state("");
  let note = $state("");
  let dialogOpen = $state(false);
  let outcome = $state<{ title: string; lines: string[]; tone?: "success" | "warning" } | null>(null);

  const disconnect = disconnectCommunicatorMutation();
  const terminate = terminateCommunicatorMutation();
  const requestClose = requestCloseMutation();
  const forceClose = forceCloseMutation();
  const stopNative = stopNativeSessionMutation();
  const stopDaemon = stopDaemonSessionMutation();

  function begin(kind: ActionKind, id: string) {
    const onCommunicator = kind === "disconnect" || kind === "terminate";
    const frozenCommunicator = onCommunicator ? $state.snapshot(communicatorsById.get(id) ?? communicator) : null;
    const frozenAgent = onCommunicator ? null : $state.snapshot(agentsById.get(id) ?? agent);
    action = {
      kind,
      id,
      communicator: frozenCommunicator ?? null,
      agent: frozenAgent ?? null,
      affected: (frozenCommunicator?.agent_ids ?? []).flatMap((childId) => (agentsById.get(childId) ? [agentLine(agentsById.get(childId)!)] : [])),
    };
    phase = "confirm";
    errorMessage = "";
    note = "";
    outcome = null;
    dialogOpen = true;
  }
  function close() {
    dialogOpen = false;
    action = null;
  }

  const nativeReceipt = createQuery(() => ({
    queryKey: ["native-stop", action?.id],
    enabled: dialogOpen && phase === "done" && action?.kind === "stop_process" && Boolean(action.agent?.native_control),
    queryFn: ({ signal }: { signal: AbortSignal }) => api.get<{ status: string }>(`/admin/agent-sessions/${encodeURIComponent(action!.id)}/stop`, { signal }),

  }));
  $effect(() => {
    if (action?.kind !== "stop_process" || !action.agent?.native_control || phase !== "done" || !nativeReceipt.data) return;
    const status = nativeReceipt.data.status;
    if (status === "exited") outcome = { title: "Process exited", lines: ["The owning wrapper observed the native process exit. Recovery of this execution is disabled."] };
    else if (status === "unknown") outcome = { title: "Stop outcome unknown", tone: "warning", lines: ["The wrapper has not supplied a recent receipt. No exit is assumed; a delayed receipt will update this status."] };
    else if (status === "refused") outcome = { title: "Process stop refused", tone: "warning", lines: ["The owning wrapper could not signal this process."] };
  });
  const targetCommunicator = $derived(action?.communicator ?? null);
  const targetAgent = $derived(action?.agent ?? null);
  // What the live tree says now about the target, for the follow-up lines.
  const departure = $derived(action && (action.kind === "disconnect" || action.kind === "terminate") ? (snapshot?.recent_disconnects.find((d) => d.id === action!.id) ?? null) : null);
  const liveAgent = $derived(action?.agent ? (agentsById.get(action.id) ?? action.agent) : null);

  async function confirm() {
    if (!action) return;
    phase = "pending";
    errorMessage = "";
    try {
      if (action.kind === "disconnect" && targetCommunicator) {
        const result = await disconnect.mutateAsync({ target: targetCommunicator, note: note.trim() || undefined });
        outcome = {
          title: result.outcome === "closed" ? "Connection closed" : "Close requested, not yet confirmed",
          lines: [
            result.outcome === "closed"
              ? "The server confirmed the socket is closed."
              : "The server asked the socket to close but has not seen it end. Check the live view before acting again.",
            `${result.affected.agent_ids.length} agent session${result.affected.agent_ids.length === 1 ? "" : "s"} were carried by it. They reappear under the new connection as each next speaks to the server (about 15 s).`,
          ],
        };
      } else if (action.kind === "terminate" && targetCommunicator) {
        const result = await terminate.mutateAsync({ target: targetCommunicator, note: note.trim() || undefined });
        const pid = result.process.pid ? ` (pid ${result.process.pid})` : "";
        outcome =
          result.outcome === "acknowledged_closed"
            ? {
                title: "Stop accepted, connection closed",
                lines: [
                  `The process${pid} acknowledged the request and its connection to the server then closed. It was told to stop; the server cannot observe the process itself, so this is not a confirmed exit.`,
                ],
              }
            : result.outcome === "acknowledged"
              ? { title: "Acknowledged, still connected", tone: "warning", lines: [`The process${pid} said it is stopping, but its connection is still open. Check the live view; nothing is assumed.`] }
              : result.outcome === "refused"
                ? { title: "The process declined", tone: "warning", lines: ["It reported that it cannot stop itself on request, or that the request was not meant for it. Nothing was stopped."] }
                : { title: "No acknowledgement", tone: "warning", lines: ["The request was sent, but the process did not answer in time. As far as the server can tell it is still running."] };
      } else if (action.kind === "request_close" && targetAgent) {
        await requestClose.mutateAsync({ id: targetAgent.id, note: note.trim() || undefined });
        outcome = { title: "Close request queued", lines: ["The agent picks it up the next time it listens; the live view shows when it does."] };
      } else if (action.kind === "stop_process" && targetAgent?.native_control?.available) {
        const result = await stopNative.mutateAsync(targetAgent);
        outcome = { title: "Process stop requested", lines: [`Status: ${result.status}. The owning wrapper sends TERM, then KILL after five seconds if needed. Check the live status for the exit receipt.`] };
      } else if (action.kind === "stop_process" && targetAgent?.daemon) {
        const result = await stopDaemon.mutateAsync({ daemonSessionId: targetAgent.daemon.session_id });
        outcome = { title: "Stop requested", lines: [`Daemon session is now “${result.status}”. The host daemon stops the process on its next sweep.`] };
      } else if (action.kind === "end_record" && targetAgent) {
        const result = await forceClose.mutateAsync({ id: targetAgent.id, note: note.trim() || undefined });
        outcome = {
          title: result.forced ? "Session record ended" : "Already ended",
          lines: [result.forced ? "The server now treats the session as finished." : "Nothing changed: the session had already ended."],
        };
      } else {
        throw new Error("The target is no longer connected.");
      }
      phase = "done";
    } catch (error) {
      const failure = error as { status?: number; code?: string; message?: string };
      errorMessage =
        failure.code === "communicator_terminate_unsupported"
          ? "This communicator never announced that it can be stopped remotely, so it was not asked."
          : failure.code === "communicator_not_connected" || failure.status === 404
          ? "That target is already gone, so there was nothing to act on."
          : failure.code === "communicator_target_changed"
            ? "The connection changed since you selected it. Select it again."
            : (failure.message ?? "The action failed.");
      phase = "error";
    }
  }

  /** The Chats list's state word; only Working carries a colour (AGT-3). */
  const stateWord = (a: TopologyAgent) => term("agent_state", stateOf(a)) ?? a.presence;
  const HEALTH: Record<TopologyCommunicator["health"], string> = { live: "Connected", stale: "Gone quiet", closing: "Closing" };
  const when = (iso: string | null) => (iso ? formatDateTime(iso) : "—");
  const agentLine = (a: TopologyAgent) => `${a.name} · ${isEngine(a.engine) ? engineLabel(a.engine) : a.engine} · ${stateWord(a)}`;
</script>

{#snippet idLink(id: string, closeFirst: boolean)}
  <button type="button" class="link" onclick={() => { if (closeFirst) close(); onselect(id); }}>{shortId(id)}</button>{#if communicatorsById.get(id)?.process}{` (pid ${communicatorsById.get(id)!.process!.pid})`}{/if}
{/snippet}

<!-- What followed a departed connection. A successor is shown only when its owner
     identity proves it; a connection from the same host and user is a candidate,
     because separate runtime roots can host distinct owners for one user. -->
{#snippet successorNote(d: TopologyDisconnect | null, closeFirst: boolean)}
  {#if d?.successor_id}
    {d.successor_basis === "same_process" ? "The same process reconnected as" : "A replacement process serving the same runtime connected as"}
    {@render idLink(d.successor_id, closeFirst)}.
  {:else if d && d.candidate_ids.length > 0}
    <span class="font-medium">Unverified:</span>
    {d.candidate_ids.length === 1 ? "a connection" : `${d.candidate_ids.length} connections`} from the same host and user
    appeared since ({#each d.candidate_ids as candidate, index (candidate)}{#if index > 0},{" "}{/if}{@render idLink(candidate, closeFirst)}{/each}),
    but nothing proves {d.candidate_ids.length === 1 ? "it is" : "any is"} this owner coming back.
  {:else}
    No new connection has appeared yet.
  {/if}
{/snippet}

{#snippet closer()}<IconAction label="Close inspector" class="-mr-2 -mt-1" onclick={() => onselect(null)}><XIcon /></IconAction>{/snippet}

<!-- One thing that can be stopped: the action in words, and why it is not available or what it leaves alone. -->
{#snippet control(kind: ActionKind, id: string, label: string, allowed: boolean, hint: string)}
  <div>
    <Button variant="ghost" size="sm" class={cn("-ml-2.5 text-body", kind === "disconnect" || kind === "request_close" ? "text-foreground" : "text-destructive hover:text-destructive")} disabled={!allowed} onclick={() => begin(kind, id)}>{label}</Button>
    {#if hint}<p class="text-body-sm text-muted-foreground">{hint}</p>{/if}
  </div>
{/snippet}

<div class="flex flex-col gap-4">
  {#if communicator}
    <header class="flex items-start gap-3">
      <span class="grid h-9 w-9 shrink-0 place-content-center rounded-md bg-secondary text-muted-foreground" aria-hidden="true"><ServerIcon class="h-4 w-4" /></span>
      <div class="min-w-0 flex-1">
        <h2 class="break-words text-body font-semibold">{communicatorLabel(communicator)}</h2>
        <p class="flex flex-wrap gap-x-1.5 text-body-sm text-muted-foreground">
          <span class={communicator.health === "closing" && !ghost ? "text-destructive" : ""}>{ghost ? "Disconnected" : HEALTH[communicator.health]}</span><span aria-hidden="true">·</span><span>cxx {communicator.version}</span>
          {#if !ghost && isWrapperBehind(communicator.version, hostWrapperTarget(rollout.data, communicator.host_id))}<span aria-hidden="true">·</span><span title="Updates when this host's agents are idle">update pending · cxx {hostWrapperTarget(rollout.data, communicator.host_id)}</span>{/if}
        </p>
      </div>
      {@render closer()}
    </header>
    {#if ghost}
      <p class="text-body">
        {ghost.departure?.reason === "admin_disconnect"
          ? `Closed by ${ghost.departure.actor ?? "an administrator"}.`
          : ghost.departure?.reason === "admin_terminate"
            ? `Stopped by ${ghost.departure.actor ?? "an administrator"}; the process acknowledged${ghost.departure.pid ? ` (pid ${ghost.departure.pid})` : ""}.`
            : "The connection ended."}
        {@render successorNote(ghost.departure ?? null, false)}
      </p>
    {/if}
    {#if (!ghost && onspawn) || (ontoggle && communicator.agent_ids.length)}
      <div class="flex flex-wrap items-center gap-1">
        {#if !ghost && onspawn}<Button variant="outline" disabled={!canRemote} onclick={() => onspawn?.(communicator.host_id)}><PlusIcon class="h-4 w-4" />Start agent</Button>{/if}
        {#if ontoggle && communicator.agent_ids.length}<Button variant="ghost" onclick={() => ontoggle?.(communicator.id)}>{collapsed ? "Expand" : "Collapse"} agents ({communicator.agent_ids.length})</Button>{/if}
      </div>
    {/if}

    <section>
      <h3 class="section-label mb-1">Agents on this connection ({children.length})</h3>
      {#if children.length === 0}
        <p class="text-body-sm text-muted-foreground">{communicator.leases_reported > 0 ? `None has spoken to the server through it yet; the host reports ${communicator.leases_reported} local ${communicator.leases_reported === 1 ? "session" : "sessions"}.` : "None has spoken to the server through it yet."}</p>
      {:else}
        <ul class="-mx-2">
          {#each children as child (child.id)}
            <li>
              <button type="button" class="flex min-h-11 w-full items-center gap-2.5 rounded-md px-2 py-1 text-left text-body outline-hidden transition-colors duration-operator hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring" onclick={() => onselect(child.id)}>
                {#if isEngine(child.engine)}<EngineAvatar engine={child.engine} presence={["offline", "ended"].includes(stateOf(child)) ? "offline" : (child.presence as Presence)} size="xs" mark={needsYou(child) ? "attention" : (MARK[stateOf(child)] ?? null)} />{/if}
                <span class="min-w-0 flex-1 truncate font-medium">{child.name}</span>
                <span class={cn("shrink-0 text-body-sm", needsYou(child) ? "font-medium text-warning" : "text-muted-foreground")}>{needsYou(child) ? "Needs you" : child.association.state === "stale" ? `quiet ${ageLabel(child.association.age_s)}` : stateWord(child)}</span>
              </button>
            </li>
          {/each}
        </ul>
      {/if}
    </section>

    <MoreOptions label="Connection details">
      <Facts label="Connection details">
        <Fact label="Host"><a class="link" href={resolve(`hosts/${communicator.host_id}`)}>{communicator.host}</a></Fact>
        <Fact label="OS user" value={communicator.username} />
        <Fact label="Connection" mono><span class="flex items-center gap-1"><span title={communicator.id}>{shortId(communicator.id)}</span><CopyButton value={communicator.id} variant="ghost" size="icon" class="-my-1.5 h-8 w-8" aria-label="Copy connection id" /></span></Fact>
        <Fact label="Connected" value={when(communicator.connected_at)} />
        <Fact label="Last heartbeat" value={communicator.last_heartbeat_at ? ageLabel(Math.round((Date.now() - Date.parse(communicator.last_heartbeat_at)) / 1000)) : "none yet"} />
        <Fact label="Process">{communicator.process ? `pid ${communicator.process.pid}` : "not reported"}{#if communicator.process}<span class="block text-body-sm text-muted-foreground">self-reported{communicator.process.started_at ? `, started ${formatDateTime(communicator.process.started_at)}` : ""}</span>{/if}</Fact>
        {#if communicator.process?.runtime_id}<Fact label="Runtime" mono><span title="Hash of the owner's local socket path: the same value means the same local clients are served">{communicator.process.runtime_id.slice(0, 8)}{#if communicator.process.instance_id}{" "}<span class="text-muted-foreground">· instance {communicator.process.instance_id.slice(0, 8)}</span>{/if}</span></Fact>{/if}
        <Fact label="Local sessions" value={communicator.leases_reported} />
        <Fact label="Requests" value={communicator.requests} />
        <Fact label="Last sync">{when(communicator.synced_at)}{#if communicator.sync_errors > 0}<span class="block text-destructive">{communicator.sync_errors} scope{communicator.sync_errors === 1 ? "" : "s"} failing</span>{/if}</Fact>
        {#if communicator.remote_address}<Fact label="Address" mono value={communicator.remote_address} />{/if}
        <Fact label="Host daemon" value={communicator.daemon_attached ? "channel attached" : "not attached"} />
      </Facts>
    </MoreOptions>

    {#if !ghost}
      <section class="space-y-2 border-t pt-3" aria-label="Control">
        {@render control("disconnect", communicator.id, "Disconnect this communicator…", canPortal && communicator.health !== "closing", canPortal ? "It reconnects by itself; the agents keep running." : "Needs the agent sessions manage permission.")}
        {#if communicator.can_terminate}{@render control("terminate", communicator.id, "Stop the communicator process…", canPortal && communicator.health !== "closing", "")}
        {:else}<p class="text-body-sm text-muted-foreground">Its process did not announce that it can be stopped remotely.</p>{/if}
      </section>
    {/if}
  {:else if agent}
    {@const gone = Boolean(ghost) || ["offline", "ended"].includes(stateOf(agent))}
    {@const needs = !ghost && needsYou(agent)}
    <header class="flex items-start gap-3">
      {#if isEngine(agent.engine)}<EngineAvatar engine={agent.engine} presence={gone ? "offline" : (agent.presence as Presence)} size="sm" mark={gone ? null : needs ? "attention" : (MARK[stateOf(agent)] ?? null)} logo />{/if}
      <div class="min-w-0 flex-1">
        <h2 class="break-words text-body font-semibold">{agent.name}</h2>
        <p class="flex flex-wrap gap-x-1.5 text-body-sm text-muted-foreground">
          {#if needs}<span class="font-medium text-warning">Needs you</span><span aria-hidden="true">·</span>{/if}
          <span class={cn("tabular-nums", stateOf(agent) === "working" && !ghost ? "font-medium text-primary" : stateOf(agent) === "ready" && !ghost && "text-foreground")}>{ghost ? "Ended" : stateText(agent)}</span><span aria-hidden="true">·</span><a class="rounded-sm outline-hidden transition-colors hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring" href={resolve(`hosts/${agent.host_id}`)} title={`${agent.username}@${agent.host}`}>{hostShort(agent.host)}</a>
        </p>
      </div>
      {@render closer()}
    </header>
    {#if agent.task_title}<p class="break-words text-body">{agent.task_title}</p>{/if}
    {#if onchat}<Button variant="outline" class="w-fit" onclick={() => onchat?.(agent.id)}><MessageCircleIcon class="h-4 w-4" />Chat</Button>{/if}
    {#if agent.address}<SupervisorStatus target={agent.address} />{/if}
    <Facts label="Agent">
      <Fact label="Directory" mono><span class="break-all">{agent.cwd}</span></Fact>
      <Fact label="Started" value={when(agent.started_at)} />
      {#if agent.close}<Fact label="Close request" value={agent.close.state === "acknowledged" ? "Acknowledged by the agent" : agent.close.state === "undeliverable" ? "Could not be delivered" : "Waiting for the agent"} />{/if}
    </Facts>
    <MoreOptions label="Session details">
      <div class="text-body">
        {#if agent.association.state === "unattributed"}
          <p class="font-medium">Communicator not established</p>
          <p class="text-body-sm text-muted-foreground">No request links this session to a connection yet. This does not prove a direct connection. {gone ? "This session is offline; its retained record is not an active server connection." : "The link returns with the session's next request."}</p>
        {:else if parent}
          <p class="font-medium">Carried by <button type="button" class="link break-all text-left" onclick={() => onselect(parent.id)}>{communicatorLabel(parent)}</button></p>
          <p class="text-body-sm text-muted-foreground">
            {agent.association.state === "attributed" ? "Its requests were last seen there" : "Its requests have not been seen there since"}
            {ageLabel(agent.association.age_s)}.
            {#if agent.association.also_seen_on.length > 0}Also seen on {agent.association.also_seen_on.length} other connection{agent.association.also_seen_on.length === 1 ? "" : "s"} during a redial.{/if}
          </p>
        {:else}
          <p class="font-medium">Carried by a communicator that has since disconnected</p>
        {/if}
      </div>
      <Facts label="Session details">
        <Fact label="Engine" value={isEngine(agent.engine) ? engineLabel(agent.engine) : agent.engine} />
        <Fact label="Host" value={agent.host} />
        <Fact label="OS user" value={agent.username} />
        {#if agent.address}<Fact label="Address" mono><span class="break-all">{agent.address}</span></Fact>{/if}
        <Fact label="Session" mono><span class="flex items-center gap-1"><span title={agent.id}>{shortId(agent.id)}</span><CopyButton value={agent.id} variant="ghost" size="icon" class="-my-1.5 h-8 w-8" aria-label="Copy session id" /></span></Fact>
        {#if agent.binding_generation !== null}<Fact label="Binding" value={`generation ${agent.binding_generation}`} />{/if}
        <Fact label="Kind" value={`${agent.invocation_kind}${agent.daemon ? " · launched by host daemon" : ""}`} />
        <Fact label="Heartbeat" value={ageLabel(agent.heartbeat_age_s)} />
      </Facts>
    </MoreOptions>

    {#if !ghost}
      <section class="space-y-2 border-t pt-3" aria-label="Control">
        {@render control("request_close", agent.id, "Ask the agent to close…", canPortal && agent.actions.request_close.allowed, agent.actions.request_close.allowed ? "" : actionReason(agent.actions.request_close.reason))}
        {@render control("stop_process", agent.id, "Stop the process…", agent.native_control ? canPortal && agent.native_control.available : canRemote && agent.actions.stop_process.allowed, agent.native_control ? (agent.native_control.available ? "" : `Native process: ${agent.native_control.status}`) : agent.actions.stop_process.allowed ? "" : actionReason(agent.actions.stop_process.reason))}
        <MoreOptions label="More actions">
          {@render control("end_record", agent.id, "End the session record…", canPortal && agent.actions.end_record.allowed, "Changes what the server believes; the process is not touched.")}
        </MoreOptions>
        {#if !canPortal}<p class="text-body-sm text-muted-foreground">Stopping needs the agent sessions manage permission.</p>{/if}
      </section>
    {/if}
  {/if}
</div>

{#if action}
  {#if action.kind === "disconnect"}
    <ConfirmAction
      bind:open={dialogOpen}
      bind:note
      withNote
      title="Disconnect this communicator?"
      target={[
        { label: "Communicator", value: targetCommunicator ? communicatorLabel(targetCommunicator) : "—" },
        { label: "OS user", value: targetCommunicator?.username ?? "—" },
        { label: "Version", value: targetCommunicator ? `cxx ${targetCommunicator.version}` : "—" },
        { label: "Connection", value: action.id, mono: true },
      ]}
      affected={{
        heading: `Agents carried by this connection (${action.affected.length})`,
        items: action.affected,
        empty: "No session traffic has been seen on this connection.",
      }}
      effects={[
        "Only this connection closes: the process redials within 1–30 s and the agents keep running.",
        "Requests in flight end as “outcome unknown”; nothing is replayed.",
      ]}
      confirmLabel="Disconnect"
      pendingLabel="Closing connection…"
      {phase}
      resultTitle={outcome?.title}
      resultTone={outcome?.tone}
      {errorMessage}
      onconfirm={confirm}
      onclose={close}
    >
      {#snippet result()}
        {#each outcome?.lines ?? [] as line (line)}<p class="mt-1">{line}</p>{/each}
        <p class="mt-1">
          {@render successorNote(departure, true)}
        </p>
      {/snippet}
    </ConfirmAction>
  {:else if action.kind === "terminate"}
    <ConfirmAction
      bind:open={dialogOpen}
      bind:note
      withNote
      title="Stop this communicator's process?"
      target={[
        { label: "Communicator", value: targetCommunicator ? communicatorLabel(targetCommunicator) : "—" },
        { label: "OS user", value: targetCommunicator?.username ?? "—" },
        { label: "Process", value: targetCommunicator?.process ? `pid ${targetCommunicator.process.pid} (self-reported)` : "not reported" },
        { label: "Connection", value: action.id, mono: true },
      ]}
      affected={{
        heading: `Agents carried by this connection (${action.affected.length})`,
        items: action.affected,
        empty: "No session traffic has been seen on this connection.",
      }}
      effects={[
        "Native agent sessions are not signalled and keep running.",
        "Requests in flight get up to 3 s; the rest end as “outcome unknown” and are never replayed.",
        "The next managed call on the host starts a new communicator.",
      ]}
      confirmLabel="Stop process"
      pendingLabel="Waiting for the process to acknowledge…"
      {phase}
      resultTitle={outcome?.title}
      resultTone={outcome?.tone}
      {errorMessage}
      onconfirm={confirm}
      onclose={close}
    >
      {#snippet result()}
        {#each outcome?.lines ?? [] as line (line)}<p class="mt-1">{line}</p>{/each}
        {#if outcome?.title === "Stop accepted, connection closed"}
          <p class="mt-1">
            {@render successorNote(departure, true)}
          </p>
        {/if}
      {/snippet}
    </ConfirmAction>
  {:else}
    <ConfirmAction
      bind:open={dialogOpen}
      bind:note
      withNote={action.kind !== "stop_process"}
      title={action.kind === "request_close" ? "Ask this agent to close?" : action.kind === "stop_process" ? "Stop this agent's process?" : "End this session's record?"}
      target={[
        { label: "Agent", value: targetAgent?.name ?? "—" },
        { label: "Engine", value: targetAgent ? (isEngine(targetAgent.engine) ? engineLabel(targetAgent.engine) : targetAgent.engine) : "—" },
        { label: "Host", value: targetAgent ? `${targetAgent.username}@${targetAgent.host}` : "—" },
        { label: "Session", value: action.id, mono: true },
      ]}
      effects={action.kind === "request_close"
        ? [
            "It finishes its current turn, then sees the request. Nothing is interrupted.",
            "If it never listens again, the request stays pending; then end the session record instead.",
          ]
        : action.kind === "stop_process"
          ? [
              targetAgent?.native_control ? "The wrapper that owns the process sends TERM, then KILL after five seconds if needed." : "The host daemon that launched this session stops its process; a running turn ends.",
              targetAgent?.native_control ? "Recovery of this execution is disabled. Other sessions and the terminal are not touched." : "Work that has not started is cancelled.",
            ]
          : [
              "The server stops treating the session as live straight away.",
              "Its process is not signalled and may keep running on the host until it exits.",
            ]}
      confirmLabel={action.kind === "request_close" ? "Send close request" : action.kind === "stop_process" ? "Stop process" : "End record"}
      pendingLabel={action.kind === "request_close" ? "Sending…" : action.kind === "stop_process" ? "Stopping…" : "Ending…"}
      tone={action.kind === "request_close" ? "default" : "destructive"}
      {phase}
      resultTitle={outcome?.title}
      resultTone={outcome?.tone}
      {errorMessage}
      onconfirm={confirm}
      onclose={close}
    >
      {#snippet result()}
        {#each outcome?.lines ?? [] as line (line)}<p class="mt-1">{line}</p>{/each}
        {#if action?.kind === "request_close" && liveAgent?.close}
          <p class="mt-1 font-medium">{liveAgent.close.state === "acknowledged" ? "The agent acknowledged it." : liveAgent.close.state === "undeliverable" ? "It could not be delivered." : "Waiting for the agent to pick it up…"}</p>
        {/if}
      {/snippet}
    </ConfirmAction>
  {/if}
{/if}
