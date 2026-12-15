<script lang="ts">
  import { tick } from "svelte";
  import { resolve } from "$app/paths";
  import { formatDateTime } from "#lib/utils/format.ts";
  import { Button } from "#lib/components/ui/button/index.ts";
  import { SimpleSelect } from "#lib/components/ui/select/index.ts";
  import * as Dialog from "#lib/components/ui/dialog/index.ts";
  import * as Sheet from "#lib/components/ui/sheet/index.ts";
  import type { ChatRoom } from "#lib/api/roomChats.ts";
  import { engineLabel } from "#lib/constants/engines.ts";
  import type { AgentAddress } from "#lib/api/agentMessaging.ts";
  import { ROOM_MEMBER_LABELS, isRoomParticipant, roomPersonName, type RoomMemberState } from "#lib/agents/room-delivery.ts";

  type ManageAction = "invite" | "remove" | "close";
  let {
    open = $bindable(false),
    room,
    states,
    canWrite,
    busy,
    retryAction,
    candidates,
    onmanage,
  }: {
    open?: boolean;
    room: ChatRoom | undefined;
    /** The state word per member id. */
    states: ReadonlyMap<string, RoomMemberState>;
    canWrite: boolean;
    busy: boolean;
    /** The action of an unconfirmed manage request; it blocks new ones until retried. */
    retryAction: ManageAction | null;
    candidates: AgentAddress[];
    /** Resolves true once the server confirmed the action. */
    onmanage: (action: ManageAction, addressId?: string) => Promise<boolean>;
  } = $props();

  let invite = $state(""),
    closeOpen = $state(false);
  const runManaged = $derived(!!room?.workflow_managed || !!room?.workflow_run_id);
  const editable = $derived(
    !!room && canWrite && !runManaged && !room.builtin && room.status === "open" && ["group", "conference"].includes(room.kind),
  );
  async function manage(action: ManageAction, addressId?: string) {
    if (!(await onmanage(action, addressId))) return;
    if (action === "invite") invite = "";
    if (action === "close") closeOpen = false;
  }
</script>

<Sheet.Root bind:open
  ><Sheet.Content class="w-full overflow-y-auto sm:max-w-sm"
    >{#if room}<Sheet.Header
        ><Sheet.Title>Participants</Sheet.Title><Sheet.Description>{room.title}</Sheet.Description></Sheet.Header
      >
      {#if room.description}<p class="mb-4 break-words text-body-sm text-muted-foreground">
          {room.description}
        </p>{/if}
      <ul class="divide-y">
        {#each room.members.filter(isRoomParticipant) as member (member.id)}<li class="py-3">
            <p class="break-words text-body-sm font-medium">
              {roomPersonName(member) ?? "Unnamed agent"}
            </p>
            <p class="text-caption text-muted-foreground">
              {engineLabel(member.engine)} · {ROOM_MEMBER_LABELS[states.get(member.id) ?? "online"]}{member.role === "owner"
                ? " · Chair"
                : ""}
            </p>
            {#if editable && member.role !== "owner"}<button
                type="button"
                class="mt-1 min-h-8 text-caption underline pointer-coarse:min-h-11"
                disabled={busy || !!retryAction}
                onclick={() => manage("remove", member.id)}>Remove from room</button
              >{/if}
          </li>{/each}
      </ul>
      {#if editable}<div class="mt-4 text-body-sm">
          <label class="block" for="room-invite-agent">Invite an agent</label>
          <SimpleSelect
            id="room-invite-agent"
            class="mt-1 w-full"
            bind:value={invite}
            disabled={busy || !!retryAction}
            options={[
              { value: "", label: "Choose agent…" },
              ...candidates
                .filter((a) => a.engine !== "server" && !room.members.some((m) => m.id === a.id))
                .map((agent) => ({ value: agent.id, label: `${agent.name ?? agent.alias ?? agent.address}${agent.engine === "external" ? " (External client)" : ""}` })),
            ]}
          />
        </div><Button
          class="mt-2"
          size="sm"
          variant="outline"
          disabled={!invite || busy || !!retryAction}
          onclick={() => manage("invite", invite)}>Invite</Button
        >{/if}
      <p class="mt-5 text-caption text-muted-foreground">
        {room.workflow_run_id
          ? "Run group history is retained with its report. Leaving this view does not delete it."
          : "History follows the room’s existing server retention rules. Leaving this view does not delete it."}
      </p>
      {#if room.deadline_at}<p class="mt-2 text-caption text-muted-foreground">
          Deadline: {formatDateTime(room.deadline_at)}
        </p>{/if}
      {#if canWrite && !runManaged && room.kind === "conference" && room.status === "open"}<div class="mt-6 border-t pt-4">
          <Button
            variant="outline"
            class="text-destructive"
            disabled={busy || !!retryAction}
            onclick={() => {
              open = false;
              void tick().then(() => (closeOpen = true));
            }}>End conference</Button
          >
        </div>{/if}
      {#if room.workflow_run_id}<p class="mt-3 text-body-sm">
          Invitations, membership and closure are managed by the run. <a
            class="underline"
            href={resolve(`workflows/runs/${encodeURIComponent(room.workflow_run_id)}`)}>Open run controls</a
          >
        </p>{/if}
      {#if retryAction && !busy && !runManaged}<p class="mt-3 text-caption">Operation not confirmed.</p>
        <Button variant="outline" onclick={() => manage(retryAction)}>Retry operation</Button>{/if}
    {/if}</Sheet.Content
  ></Sheet.Root
>
<Dialog.Root bind:open={closeOpen}
  ><Dialog.Content
    ><Dialog.Header
      ><Dialog.Title>End {room?.title}?</Dialog.Title><Dialog.Description
        >New rounds stop. Outstanding answers may finish before the conference closes. Its history remains subject to
        server retention.</Dialog.Description
      ></Dialog.Header
    ><Dialog.Footer
      ><Button variant="ghost" onclick={() => (closeOpen = false)}>Keep open</Button><Button
        variant="destructive"
        disabled={busy}
        onclick={() => manage("close")}>End conference</Button
      ></Dialog.Footer
    ></Dialog.Content
  ></Dialog.Root
>
