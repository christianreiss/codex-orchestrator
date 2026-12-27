<script lang="ts">
  /** Who is in a room and what they do now. A group or conference the operator runs can invite, remove and end here. */
  import { tick, untrack } from "svelte";
  import { resolve } from "$app/paths";
  import BotIcon from "@lucide/svelte/icons/bot";
  import UserMinusIcon from "@lucide/svelte/icons/user-minus";
  import { Fact, Facts, IconAction } from "#lib/components/page/index.ts";
  import EngineAvatar from "#lib/components/portal/EngineAvatar.svelte";
  import { Button } from "#lib/components/ui/button/index.ts";
  import { SimpleSelect } from "#lib/components/ui/select/index.ts";
  import * as Dialog from "#lib/components/ui/dialog/index.ts";
  import * as Sheet from "#lib/components/ui/sheet/index.ts";
  import type { ChatRoom } from "#lib/api/roomChats.ts";
  import { engineLabel, isEngine } from "#lib/constants/engines.ts";
  import type { AgentAddress } from "#lib/api/agentMessaging.ts";
  import { ROOM_MEMBER_LABELS, isRoomParticipant, roomPersonName, type RoomMemberState } from "#lib/agents/room-delivery.ts";
  import { formatDateTime } from "#lib/utils/format.ts";
  import type { RoomManage } from "../room-drafts.svelte";
  import type { RoomRequest } from "../room-request.svelte";

  type Action = RoomManage["action"];
  type Props = {
    open?: boolean;
    room: ChatRoom | undefined;
    /** The state word per member id. */
    states: ReadonlyMap<string, RoomMemberState>;
    canWrite: boolean;
    /** The changes to this room's members, as far as they are under way or did not go through. */
    changes: RoomRequest<RoomManage>;
    candidates: AgentAddress[];
    /** Resolves true once the server confirmed the change. */
    onmanage: (action: Action, addressId?: string) => Promise<boolean>;
  };
  let { open = $bindable(false), room, states, canWrite, changes, candidates, onmanage }: Props = $props();

  let invite = $state(""), closeOpen = $state(false);
  const busy = $derived(changes.busy);
  const failed = $derived(changes.failed);
  const runManaged = $derived(!!room?.workflow_managed || !!room?.workflow_run_id);
  const editable = $derived(!!room && canWrite && !runManaged && !room.builtin && room.status === "open" && ["group", "conference"].includes(room.kind));
  const MARKS: Record<RoomMemberState, "working" | "on" | null> = { working: "working", listening: "on", ready: "on", online: "on", offline: null, update_required: "on" };
  const NOT_DONE: Record<Action, string> = { invite: "Not invited", remove: "Not removed", close: "Not ended" };
  // A refusal was read once the sheet is closed; an unconfirmed change waits here for its retry.
  $effect(() => { if (!open && !closeOpen) untrack(() => changes.settle()); });
  async function manage(action: Action, addressId?: string) {
    if (!(await onmanage(action, addressId))) return;
    if (action === "invite") invite = "";
    if (action === "close") closeOpen = false;
  }
</script>

<Sheet.Root bind:open>
  <Sheet.Content class="flex w-full flex-col gap-6 overflow-y-auto sm:max-w-md">
    {#if room}
      <Sheet.Header>
        <Sheet.Title>Participants</Sheet.Title>
        <Sheet.Description>{room.title}</Sheet.Description>
      </Sheet.Header>
      {#if room.description}<p class="break-words text-body text-muted-foreground">{room.description}</p>{/if}
      <ul class="-mx-3">
        {#each room.members.filter(isRoomParticipant) as member (member.id)}
          {@const state = states.get(member.id) ?? "online"}
          <li class="flex min-h-14 items-center gap-3 rounded-lg px-3 py-2">
            {#if isEngine(member.engine)}<EngineAvatar engine={member.engine} presence={state === "offline" ? "offline" : "listening"} mark={MARKS[state]} size="sm" />{:else}<span class="grid h-9 w-9 shrink-0 place-items-center rounded-full bg-secondary text-muted-foreground" aria-hidden="true"><BotIcon class="h-4 w-4" /></span>{/if}
            <div class="min-w-0 flex-1">
              <p class="break-words text-body font-medium">{roomPersonName(member) ?? "Unnamed agent"}</p>
              <p class="text-body-sm text-muted-foreground">{engineLabel(member.engine)} · {ROOM_MEMBER_LABELS[state]}{member.role === "owner" ? " · Chair" : ""}</p>
            </div>
            {#if editable && member.role !== "owner"}<div class="row-actions"><IconAction label="Remove {roomPersonName(member) ?? 'agent'} from the room" side="left" disabled={busy} onclick={() => manage("remove", member.id)}><UserMinusIcon /></IconAction></div>{/if}
          </li>
        {/each}
      </ul>
      {#if editable}
        <div>
          <label class="text-body font-medium" for="room-invite-agent">Invite an agent</label>
          <div class="mt-1.5 flex gap-2">
            <SimpleSelect id="room-invite-agent" class="min-w-0 flex-1" bind:value={invite} disabled={busy}
              options={[{ value: "", label: "Choose agent…" }, ...candidates.filter((a) => a.engine !== "server" && !room.members.some((m) => m.id === a.id)).map((agent) => ({ value: agent.id, label: `${agent.name ?? agent.alias ?? agent.address}${agent.engine === "external" ? " (External client)" : ""}` }))]} />
            <Button variant="outline" disabled={!invite || busy} onclick={() => manage("invite", invite)}>Invite</Button>
          </div>
        </div>
      {/if}
      {#if failed?.refused}{@render refused(failed.request.action, failed.refused)}
      {:else if failed && !runManaged}<p class="flex items-center justify-between gap-3 text-body text-warning">Operation not confirmed.<Button variant="outline" onclick={() => manage(failed.request.action, failed.request.address_id)}>Retry operation</Button></p>{/if}
      {#if room.deadline_at}<Facts><Fact label="Ends by itself" value={formatDateTime(room.deadline_at)} /></Facts>{/if}
      {#if room.workflow_run_id}<p class="text-body text-muted-foreground">Invitations, membership and closure are managed by the run. <a class="link" href={resolve(`workflows/runs/${encodeURIComponent(room.workflow_run_id)}`)}>Open run controls</a></p>{/if}
      {#if canWrite && !runManaged && room.kind === "conference" && room.status === "open"}
        <Sheet.Footer><Button variant="ghost" class="-ml-3 mr-auto hover:text-destructive" disabled={busy} onclick={() => { open = false; void tick().then(() => (closeOpen = true)); }}>End conference</Button></Sheet.Footer>
      {/if}
    {/if}
  </Sheet.Content>
</Sheet.Root>

<Dialog.Root bind:open={closeOpen}>
  <Dialog.Content>
    <Dialog.Header>
      <Dialog.Title>End {room?.title}?</Dialog.Title>
      <Dialog.Description>New rounds stop. Outstanding answers may still arrive before it closes; its history stays readable for as long as the server keeps it.</Dialog.Description>
    </Dialog.Header>
    {#if failed?.request.action === "close"}
      {#if failed.refused}{@render refused("close", failed.refused)}
      {:else}<p role="status" class="text-body-sm text-warning">Not confirmed · ending it again retries the same request</p>{/if}
    {/if}
    <Dialog.Footer>
      <Button variant="ghost" onclick={() => (closeOpen = false)}>Keep open</Button>
      <Button variant="destructive" disabled={busy} onclick={() => manage("close")}>End conference</Button>
    </Dialog.Footer>
  </Dialog.Content>
</Dialog.Root>

{#snippet refused(action: Action, reason: string)}<p role="alert" class="text-body-sm text-destructive">{NOT_DONE[action]}: {reason}</p>{/snippet}
