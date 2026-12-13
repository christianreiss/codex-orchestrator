<script lang="ts">
  import * as Sheet from "#lib/components/ui/sheet/index.ts";
  import { Button } from "#lib/components/ui/button/index.ts";
  import { CopyButton } from "#lib/components/ui/copy-button/index.ts";
  import { formatDateTime } from "#lib/utils/format.ts";
  import { shortAge } from "#lib/portal/browser.ts";
  import { Label } from "#lib/components/ui/label/index.ts";
  import { Switch } from "#lib/components/ui/switch/index.ts";
  import { reconnectReceiverMutation, type AgentSessionRow } from "#lib/api/agentSessions.ts";
  import { daemonStandingMutation } from "#lib/api/hostDaemons.ts";
  import type { DaemonLink } from "#lib/agents/daemon.ts";
  import type { ClientFeedState } from "#lib/portal/client-events.ts";
  import { sessionPreview } from "./session-text";

  /**
   * Agent info (PLAN §1.2): the infrastructure behind the one state word —
   * receiver, relay, heartbeat, session ID, branch and paths. It replaces the
   * inline details panel; nothing here is needed to read or answer.
   */
  type Props = {
    agent: AgentSessionRow;
    open: boolean;
    name: string;
    now: number;
    /** The sentence behind the state word (relay closed, receiver unavailable, …). */
    detail: string;
    ended: boolean;
    feedState: ClientFeedState | "idle";
    canManage: boolean;
    canReadTranscript: boolean;
    enabled: boolean;
    /** The daemon session behind this conversation, when there is one. */
    daemon?: DaemonLink | null;
    /** The operator may manage daemon sessions (`agent_messaging.manage`). */
    canRemoteManage?: boolean;
    oninspect?: (id: string) => void;
  };
  let { agent, open = $bindable(), name, now, detail, ended, feedState, canManage, canReadTranscript, enabled, daemon = null, canRemoteManage = false, oninspect }: Props = $props();

  // Standing agent: saves immediately; the switch shows the confirmed server value.
  const standing = daemonStandingMutation();
  let standingError = $state<string | null>(null);
  const standingName = $derived(daemon?.remote.standingName ?? null);
  function setStanding(next: boolean) {
    if (!daemon) return;
    standingError = null;
    standing.mutate({ id: daemon.remote.id, standing: next }, { onError: (error) => (standingError = error.message) });
  }

  const reconnect = reconnectReceiverMutation();
  let reconnectError = $state<string | null>(null);
  function age(value: string | null) { return value ? shortAge(value, now) || "unknown" : "unknown"; }
  function exactTime(value: string | null) { return formatDateTime(value) || "Not reported"; }
</script>

<Sheet.Root bind:open>
  <Sheet.Content side="right" class="flex w-full flex-col gap-4 sm:max-w-md">
    <Sheet.Header>
      <Sheet.Title>Agent info</Sheet.Title>
      <Sheet.Description>{name} · {agent.username} on {agent.host ?? `host ${agent.host_id}`}</Sheet.Description>
    </Sheet.Header>
    <div class="min-h-0 flex-1 space-y-4 overflow-y-auto text-body-sm">
      <p class="leading-relaxed text-muted-foreground">{detail}</p>
      <dl class="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1.5">
        {#if canReadTranscript}<dt class="text-muted-foreground">Timeline</dt><dd>{feedState === "live" ? "Live timeline updates" : feedState === "connecting" ? "Connecting to live updates…" : feedState === "idle" ? "Not following" : "Live updates reconnecting"}</dd>{/if}
        <dt class="text-muted-foreground">Heartbeat</dt><dd title={exactTime(agent.heartbeat_at)}>{age(agent.heartbeat_at)} ago</dd>
        <dt class="text-muted-foreground">Host</dt><dd class="break-words">{agent.username} on {agent.host ?? `host ${agent.host_id}`}</dd>
        <dt class="text-muted-foreground">Summary</dt><dd class="break-words">{sessionPreview(agent, ended)}</dd>
        <dt class="text-muted-foreground">Last activity</dt><dd title={exactTime(agent.last_event_at ?? agent.started_at)}>{age(agent.last_event_at ?? agent.started_at)} ago</dd>
        <dt class="text-muted-foreground">Directory</dt><dd class="break-all font-mono">{agent.work.worktree_path ?? agent.cwd}</dd>
        {#if agent.work.task}<dt class="text-muted-foreground">Task</dt><dd class="whitespace-pre-wrap leading-relaxed">{agent.work.task}</dd>{/if}
        {#if agent.work.branch}<dt class="text-muted-foreground">Branch</dt><dd class="break-all font-mono">{agent.work.branch}{agent.work.target_branch ? ` → ${agent.work.target_branch}` : ""}</dd>{/if}
        {#if agent.work.address}<dt class="text-muted-foreground">Address</dt><dd class="break-all font-mono">{agent.work.address_alias ?? agent.work.address}</dd>{/if}
        {#if agent.work.declared_paths.length}<dt class="text-muted-foreground">Paths</dt><dd class="whitespace-pre-wrap break-all font-mono">{agent.work.declared_paths.join("\n")}</dd>{/if}
        <dt class="text-muted-foreground">Relay</dt><dd title={exactTime(agent.relay_heartbeat_at ?? null)}>{agent.relay_enabled === false ? "Relay disabled" : agent.relay_heartbeat_at ? `${age(agent.relay_heartbeat_at)} ago` : "Not reported"}</dd>
        <dt class="text-muted-foreground">Invocation</dt><dd>{agent.invocation_kind}</dd>
        <dt class="text-muted-foreground">Session</dt><dd class="flex items-center gap-1 font-mono"><span class="min-w-0 break-all">{agent.id}</span><CopyButton value={agent.id} variant="ghost" size="icon" class="h-8 w-8 shrink-0" aria-label="Copy session ID" toastMessage="Session ID copied" /></dd>
        <dt class="text-muted-foreground">Started</dt><dd>{exactTime(agent.started_at)}</dd>
      </dl>
      {#if agent.receiver}
        <section class="border-t pt-3" aria-label="Reception">
          <p class="font-medium">Reception: {agent.receiver.state}</p>
          <p class="text-muted-foreground">{agent.receiver.protocol} · Native session {agent.receiver.native_session_id} · last response {age(agent.receiver.heartbeat_at)} ago</p>
          {#if agent.receiver.failure}<p class="text-destructive">{agent.receiver.failure}</p>{/if}
          {#each agent.receiver.sources as proof (proof.source)}
            <p class="text-muted-foreground">{proof.source}: {proof.state} · transport health</p>
          {/each}
          {#if canManage && !agent.ended_at}
            <Button class="mt-2" variant="outline" size="sm" disabled={reconnect.isPending || !enabled}
              onclick={() => { reconnectError = null; reconnect.mutate(agent.id, { onError: (error) => (reconnectError = error.message) }); }}>Reconnect receiver</Button>
            {#if reconnectError}<p class="mt-1 text-destructive">Couldn't reconnect the receiver: {reconnectError}</p>{/if}
          {/if}
        </section>
      {/if}
      {#if daemon && !daemon.standIn}
        <section class="border-t pt-3" aria-label="Standing agent">
          <div class="flex items-center justify-between gap-3">
            <Label for="standing-agent-{daemon.remote.id}" class="font-medium">Standing agent</Label>
            <Switch id="standing-agent-{daemon.remote.id}" aria-describedby="standing-agent-help-{daemon.remote.id}"
              checked={!!standingName} disabled={!canRemoteManage || standing.isPending} onCheckedChange={setStanding} />
          </div>
          <p id="standing-agent-help-{daemon.remote.id}" class="mt-1 leading-relaxed text-muted-foreground">
            {#if standingName}The name {standingName} stays reserved for this address. Any message wakes the agent, also after its session closed, and idle timeouts never close it.{:else}Keep this address reachable for good: any message wakes the agent, also after its session closed, idle timeouts never close it and its name stays reserved.{/if}
            Stop ends only the current turn; to stop it for good, switch this off first. Changes save immediately.
          </p>
          {#if standing.isPending}<p class="mt-1 text-muted-foreground" role="status">Saving…</p>{/if}
          {#if standingError}<p class="mt-1 text-destructive" role="alert">Couldn't change the standing agent setting: {standingError}</p>{/if}
          {#if !canRemoteManage}<p class="mt-1 text-muted-foreground">Managing remote sessions needs the agent messaging manage permission.</p>{/if}
        </section>
      {/if}
      {#if oninspect}<Button variant="outline" size="sm" onclick={() => { open = false; oninspect(agent.id); }}>Connection details</Button>{/if}
    </div>
  </Sheet.Content>
</Sheet.Root>
