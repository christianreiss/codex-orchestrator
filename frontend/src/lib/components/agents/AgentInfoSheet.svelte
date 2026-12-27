<script lang="ts">
  import * as Sheet from "#lib/components/ui/sheet/index.ts";
  import { Button } from "#lib/components/ui/button/index.ts";
  import { CopyButton } from "#lib/components/ui/copy-button/index.ts";
  import { formatDateTime } from "#lib/utils/format.ts";
  import { shortAge } from "#lib/portal/browser.ts";
  import { Fact, Facts, MoreOptions, rowReport, SettingsRow } from "#lib/components/page/index.ts";
  import Branches from "#lib/components/git-director/Branches.svelte";
  import { Switch } from "#lib/components/ui/switch/index.ts";
  import { reconnectReceiverMutation, type AgentSessionRow } from "#lib/api/agentSessions.ts";
  import { daemonStandingMutation } from "#lib/api/hostDaemons.ts";
  import type { DaemonLink } from "#lib/agents/daemon.ts";
  import type { ClientFeedState } from "#lib/portal/client-events.ts";

  /** What stands behind an agent's one state word. The rest of the infrastructure waits under "Technical details". */
  type Props = {
    agent: AgentSessionRow;
    open: boolean;
    name: string;
    now: number;
    /** The sentence behind the state word (relay closed, receiver unavailable, …). */
    detail: string;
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
  let { agent, open = $bindable(), name, now, detail, feedState, canManage, canReadTranscript, enabled, daemon = null, canRemoteManage = false, oninspect }: Props = $props();

  // Standing agent: saves immediately; the switch shows the confirmed server value.
  const standing = daemonStandingMutation();
  const standingName = $derived(daemon?.remote.standingName ?? null);
  function setStanding(next: boolean) {
    if (daemon) standing.mutate({ id: daemon.remote.id, standing: next });
  }

  const reconnect = reconnectReceiverMutation();
  let reconnectError = $state<string | null>(null);
  function age(value: string | null) { return value ? shortAge(value, now) || "unknown" : "unknown"; }
  const receptionWords = $derived(agent.receiver ? `${agent.receiver.state.slice(0, 1).toUpperCase()}${agent.receiver.state.slice(1)} · last response ${age(agent.receiver.heartbeat_at)} ago` : "");
  function exactTime(value: string | null) { return formatDateTime(value) || "Not reported"; }
</script>

<Sheet.Root bind:open>
  <Sheet.Content side="right" class="flex w-full flex-col gap-5 sm:max-w-md">
    <Sheet.Header>
      <Sheet.Title>Agent info</Sheet.Title>
      <Sheet.Description>{name}</Sheet.Description>
    </Sheet.Header>
    <Facts label="Agent">
      {#if detail}<Fact label="State" value={detail} />{/if}
      <Fact label="Host" value={`${agent.username} on ${agent.host ?? `host ${agent.host_id}`}`} />
      {#if agent.work.task}<Fact label="Task"><span class="whitespace-pre-wrap">{agent.work.task}</span></Fact>{/if}
      <Fact label="Directory" mono value={agent.work.worktree_path ?? agent.cwd} />
      {#if agent.work.branch}<Fact label="Branch" mono><Branches from={agent.work.branch} into={agent.work.target_branch} /></Fact>{/if}
      <Fact label="Last activity"><span title={exactTime(agent.last_event_at ?? agent.started_at)}>{age(agent.last_event_at ?? agent.started_at)} ago</span></Fact>
    </Facts>
    {#if daemon && !daemon.standIn}
      <section class="-mx-4" aria-label="Standing agent">
        <SettingsRow label="Standing agent" labelFor="standing-agent-{daemon.remote.id}" descriptionId="standing-agent-help-{daemon.remote.id}" {...rowReport(standing)}
          description={!canRemoteManage ? "Changing this needs the agent messaging manage permission." : standingName ? `${standingName} keeps this name; any message wakes it.` : "Any message wakes it, also after its session closed."}>
          {#snippet info()}<p>Its name stays reserved for this address, and idle timeouts never close it.</p><p>Stop ends only the current turn. To stop it for good, switch this off first.</p>{/snippet}
          {#snippet control()}<Switch id="standing-agent-{daemon.remote.id}" aria-describedby="standing-agent-help-{daemon.remote.id}" bind:checked={() => !!standingName, () => {}} disabled={!canRemoteManage || standing.isPending} onCheckedChange={setStanding} />{/snippet}
        </SettingsRow>
      </section>
    {/if}
    {#if agent.receiver}
      <section class="-mx-4" aria-label="Reception">
        <SettingsRow label="Reception" description={receptionWords} error={agent.receiver.failure ?? (reconnectError ? `Couldn't reconnect the receiver: ${reconnectError}` : null)}>
          {#snippet control()}{#if canManage && !agent.ended_at}<Button variant="outline" size="sm" disabled={reconnect.isPending || !enabled} onclick={() => { reconnectError = null; reconnect.mutate(agent.id, { onError: (error) => (reconnectError = error.message) }); }}>Reconnect receiver</Button>{/if}{/snippet}
        </SettingsRow>
      </section>
    {/if}
    <MoreOptions label="Technical details">
      <Facts label="Technical details">
        <Fact label="Session" mono><span class="flex items-start gap-1"><span class="min-w-0 break-all">{agent.id}</span><CopyButton value={agent.id} variant="ghost" size="icon" class="-my-1.5 h-8 w-8 shrink-0" aria-label="Copy session ID" toastMessage="Session ID copied" /></span></Fact>
        {#if agent.work.address}<Fact label="Address" mono value={agent.work.address_alias ?? agent.work.address} />{/if}
        {#if agent.work.declared_paths.length}<Fact label="Paths" mono><span class="whitespace-pre-wrap break-all">{agent.work.declared_paths.join("\n")}</span></Fact>{/if}
        <Fact label="Started" value={exactTime(agent.started_at)} />
        <Fact label="Invocation" value={agent.invocation_kind} />
        <Fact label="Heartbeat"><span title={exactTime(agent.heartbeat_at)}>{age(agent.heartbeat_at)} ago</span></Fact>
        <Fact label="Relay"><span title={exactTime(agent.relay_heartbeat_at ?? null)}>{agent.relay_enabled === false ? "Relay disabled" : agent.relay_heartbeat_at ? `${age(agent.relay_heartbeat_at)} ago` : "Not reported"}</span></Fact>
        {#if canReadTranscript}<Fact label="Timeline" value={feedState === "live" ? "Live timeline updates" : feedState === "connecting" ? "Connecting to live updates…" : feedState === "idle" ? "Not following" : "Live updates reconnecting"} />{/if}
        {#if agent.receiver}
          <Fact label="Receiver">
            <p>{agent.receiver.protocol}</p>
            {#each agent.receiver.sources as proof (proof.source)}<p class="text-body-sm text-muted-foreground">{proof.source}: {proof.state} · transport health</p>{/each}
          </Fact>
          <Fact label="Native session" mono><span class="break-all">{agent.receiver.native_session_id}</span></Fact>
        {/if}
      </Facts>
      {#if oninspect}<Button variant="outline" size="sm" onclick={() => { open = false; oninspect(agent.id); }}>Connection details</Button>{/if}
    </MoreOptions>
  </Sheet.Content>
</Sheet.Root>
