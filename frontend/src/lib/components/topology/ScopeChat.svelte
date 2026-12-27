<script module lang="ts">
  import type { QueryClient } from '@tanstack/svelte-query';
  type ScopeDraft = { content: string; pending: { content: string; id: string } | null };
  const sessionDrafts = new WeakMap<QueryClient, Map<string, ScopeDraft>>();
</script>
<script lang="ts">
  /**
   * The room of one host or project beside the Graph: its messages, a composer that asks every active member,
   * and, folded, who is in it and which resources they hold. Drafts and retry ids survive a room switch.
   */
  import { createQuery, createMutation, useQueryClient } from '@tanstack/svelte-query';
  import { tick, untrack } from 'svelte';
  import { get } from 'svelte/store';
  import UserRoundIcon from '@lucide/svelte/icons/user-round';
  import PaneHeader from '#lib/components/agents/PaneHeader.svelte';
  import RoomIcon from '#lib/components/agents/rooms/RoomIcon.svelte';
  import DraftGuard from '#lib/components/page/DraftGuard.svelte';
  import { MoreOptions, StateBlock } from '#lib/components/page/index.ts';
  import ComposerField from '#lib/components/portal/ComposerField.svelte';
  import DaySeparator from '#lib/components/portal/DaySeparator.svelte';
  import EngineAvatar from '#lib/components/portal/EngineAvatar.svelte';
  import MessageContent from '#lib/components/portal/MessageContent.svelte';
  import MessageFrame from '#lib/components/portal/MessageFrame.svelte';
  import { membershipLine, sameGroup } from '#lib/components/portal/room-groups.ts';
  import { Button } from '#lib/components/ui/button/index.ts';
  import { FormField } from '#lib/components/ui/form-field/index.ts';
  import { Input } from '#lib/components/ui/input/index.ts';
  import { isOwnRoomActor, roomActorMember } from '#lib/agents/room-delivery.ts';
  import { api } from '#lib/api/client.ts';
  import { type ScopeRoom, type ResourceClaim } from '#lib/api/coordination.ts';
  import { roomHistoryOptions, roomKeys, type RoomEvent, type RoomHistory, type RoomSend } from '#lib/api/roomChats.ts';
  import { engineLabel, isEngine } from '#lib/constants/engines.ts';
  import { dayKey, dayLabel } from '#lib/portal/grouping.ts';
  import { authStore } from '#lib/stores/auth.ts';
  import { focusInvalid } from '#lib/utils/first-focus.ts';
  import { formatDateTime } from '#lib/utils/format.ts';
  import { claimedThings, claimWord } from './claim-words.ts';

  let { room, claims, onclose }: { room: ScopeRoom; claims: ResourceClaim[]; onclose: () => void } = $props();
  const client = useQueryClient();
  const drafts = sessionDrafts.get(client) ?? new Map<string, ScopeDraft>();
  sessionDrafts.set(client, drafts);
  const canRead = $derived($authStore.can('agent_messaging.reveal_content'));
  const canWrite = $derived($authStore.can('agent_messaging.manage'));
  const selfActor = $derived($authStore.user?.id != null ? `admin:${$authStore.user.id}` : null);
  // Parent keys by room ID; drafts and retry IDs survive room switches in memory.
  const roomId = untrack(() => room.id);
  // Scope rooms are shared rooms: history merges the historic scope events with room chat.
  const history = createQuery<RoomHistory>(() => roomHistoryOptions(roomId, get(authStore).can('agent_messaging.reveal_content')));
  let draft = $state(drafts.get(roomId)?.content ?? '');
  let pending = $state<{ content: string; id: string } | null>(drafts.get(roomId)?.pending ?? null);
  $effect(() => { if (draft || pending) drafts.set(roomId, { content: draft, pending }); else drafts.delete(roomId); });
  let older = $state<RoomEvent[]>([]);
  let before = $state<string | null | undefined>(undefined);
  let reasons = $state<Record<string, string>>({});
  const events = $derived([...new Map([...older, ...(history.data?.events ?? [])].map(e => [e.id, e])).values()].sort((a,b) => a.created_at.localeCompare(b.created_at) || a.id.localeCompare(b.id)));
  const roomClaims = $derived(claims.filter(c => c.scope_ids?.includes(room.id) || room.members.some(m => m.session_id === c.session_id)));
  const uncertain = $derived(roomClaims.filter(c => c.state === 'uncertain').length);
  const send = createMutation(() => ({ mutationFn: () => {
    if (!pending || pending.content !== draft) pending = { content: draft, id: crypto.randomUUID() };
    // An operator post asks every active member for one answer, as the shared chat's Everyone audience does.
    const body: RoomSend = { room_id: room.id, client_request_id: pending.id, content: pending.content, attachments: [], recipients: [], ask_all: true };
    return api.post('/admin/agent-messaging/chats/send', body);
  }, onSuccess: async () => { draft = ''; pending = null; following = true; await Promise.all([client.invalidateQueries({ queryKey: roomKeys }), client.invalidateQueries({ queryKey: ['agent-scopes'] })]); } }));
  const more = createMutation(() => ({ mutationFn: async () => {
    const cursor = before === undefined ? history.data?.next_before : before;
    if (!cursor) return;
    const page = await client.fetchQuery<RoomHistory>({ queryKey: [...roomKeys, room.id, 'history', cursor], queryFn: () => api.post<RoomHistory>('/admin/agent-messaging/chats/read', { room_id: room.id, before: cursor }) });
    const height = scroller?.scrollHeight ?? 0;
    older = [...page.events, ...older]; before = page.next_before;
    await tick();
    if (scroller) scroller.scrollTop += scroller.scrollHeight - height;
  } }));
  const resolve = createMutation(() => ({ mutationFn: (claimId: string) => api.post('/admin/agent-messaging/scopes/resolve', { claim_id: claimId, outcome: 'completed', reason: reasons[claimId] ?? '' }), onSuccess: async (_result, claimId) => { delete reasons[claimId]; await client.invalidateQueries({ queryKey: ['agent-scopes'] }); } }));

  /** The claim whose button was pressed without a word about it. */
  let asked = $state('');
  function release(id: string) {
    asked = reasons[id]?.trim() ? '' : id;
    if (asked) void focusInvalid(document.querySelector<HTMLElement>(`[data-claim="${id}"]`));
    else resolve.mutate(id);
  }

  // It opens at the newest message and follows new ones until the reader scrolls away.
  let scroller = $state<HTMLElement | null>(null);
  let following = true;
  $effect(() => {
    void events.length;
    if (following) void tick().then(() => scroller?.scrollTo({ top: scroller.scrollHeight }));
  });
</script>
<!-- Closing the room keeps the draft for the next time it opens; only leaving Agents asks. -->
<DraftGuard dirty={Boolean(draft.trim())} preserveOnSamePath />
<section class="flex min-h-0 min-w-0 flex-1 flex-col" aria-label={`${room.title} scope chat`}>
  <PaneHeader title={room.title} onback={onclose} closeLabel="Close">
    {#snippet lead()}<RoomIcon {room} />{/snippet}
    {#snippet line()}<span>{room.kind === 'host' ? 'Host room' : 'Project room'} · {room.member_count} members</span>{/snippet}
  </PaneHeader>
  <div class="max-h-[45%] shrink-0 overflow-y-auto border-b px-4 py-1 lg:px-5">
    <MoreOptions label="Members and claims" summary={uncertain ? `${uncertain} to resolve` : undefined}>
      <ul class="space-y-1 text-body-sm">{#each room.members as member (member.session_id)}<li><span class="font-medium">{member.name ?? member.session_id}</span> <span class="text-muted-foreground">{engineLabel(member.engine)} · {member.host} · {member.workspace?.branch ?? member.cwd}{member.coordinated ? '' : ' · limited coordination'}</span></li>{/each}</ul>
      {#each roomClaims as claim (claim.id)}
        <div class="border-t py-3 text-body-sm">
          <p><span class={claim.state === 'uncertain' ? 'font-medium text-warning' : 'font-medium'}>{claimWord(claim.state)}</span>{" · "}<span class="text-muted-foreground">{claim.purpose}</span></p>
          <ul class="mt-1 space-y-0.5 text-muted-foreground">{#each claimedThings(claim.resources) as thing (thing.kind + thing.target)}<li>{thing.kind} <span class="font-mono text-caption [overflow-wrap:anywhere]">{thing.target}</span></li>{/each}</ul>
          {#if claim.isolation_available}<p class="mt-1 text-muted-foreground">Git isolation available after unanswered coordination.</p>{/if}
          {#if claim.state === 'uncertain' && canWrite}
            <div class="mt-2 flex flex-wrap items-end gap-2" data-claim={claim.id}>
              <FormField id="claim-{claim.id}" label="Evidence that the operation ended" class="min-w-0 flex-1 basis-56" error={asked === claim.id && !reasons[claim.id]?.trim() ? 'Write how you know it ended.' : undefined}>
                {#snippet children(field)}<Input id="claim-{claim.id}" bind:value={reasons[claim.id]} aria-describedby={field.describedBy} aria-invalid={field.invalid} />{/snippet}
              </FormField>
              <Button variant="outline" disabled={resolve.isPending} onclick={() => release(claim.id)}>Release it</Button>
            </div>
          {/if}
        </div>
      {/each}
      {#if resolve.error}<p role="alert" class="text-body-sm text-destructive">{resolve.error.message}</p>{/if}
    </MoreOptions>
  </div>
  {#if history.isError && history.data}<div class="border-b px-4 py-3 lg:px-5"><StateBlock state="stale" cause={history.error} message="Could not refresh this conversation." onRetry={() => void history.refetch()} /></div>{/if}
  <!-- svelte-ignore a11y_no_noninteractive_tabindex (The named scroll region needs keyboard scrolling.) -->
  <div bind:this={scroller} onscroll={() => { if (scroller) following = scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 60; }}
    class="@container/chat min-h-0 flex-1 overflow-y-auto overscroll-contain px-[min(1rem,5vw)] pb-6 outline-hidden focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring sm:px-6" role="region" aria-label="Room messages" tabindex="0">
    {#if !canRead}<div class="grid h-full place-content-center text-center"><h3>Messages hidden</h3><p class="mt-1 text-body text-muted-foreground">Reading this room needs message content access.</p></div>
    {:else if history.isPending}<div class="pt-4"><StateBlock state="loading" rows={3} message="Loading conversation" /></div>
    {:else if history.error && !history.data}<div class="pt-4"><StateBlock state="error" cause={history.error} message={`Could not load this conversation: ${history.error.message}`} onRetry={() => history.refetch()} /></div>
    {:else}
      {#if (before === undefined ? history.data?.next_before : before)}<p class="pt-4 text-center"><Button variant="ghost" size="sm" disabled={more.isPending} onclick={() => more.mutate()}>Earlier messages</Button></p>{/if}
      {#if more.error}<p role="alert" class="pt-2 text-center text-body-sm text-destructive">{more.error.message}</p>{/if}
      {#each events as event, i (event.id)}
        {#if i === 0 || dayKey(event.created_at) !== dayKey(events[i - 1].created_at)}<DaySeparator label={dayLabel(event.created_at)} />{/if}
        {#if event.kind !== 'chat'}
          <p class="mx-auto mt-6 max-w-[75ch] whitespace-pre-wrap break-words text-center text-body-sm text-muted-foreground" title={formatDateTime(event.created_at)}>{event.kind === 'membership' ? membershipLine(event) : event.content}</p>
        {:else}
          {@const speaker = room.members.find((member) => member.agent_id === event.actor || member.agent_id === roomActorMember(event.actor))?.engine}
          {#snippet face()}{#if speaker && isEngine(speaker)}<EngineAvatar engine={speaker} size="xs" logo />{:else}<span class="grid h-7 w-7 place-items-center rounded-full bg-secondary text-muted-foreground" aria-hidden="true"><UserRoundIcon class="h-4 w-4" /></span>{/if}{/snippet}
          <MessageFrame chat named mine={isOwnRoomActor(event.actor, selfActor)} first={!sameGroup(events[i - 1], event)} last={!sameGroup(event, events[i + 1])} lead={face} id={`scope-event-${event.id}`} name={event.name ?? event.actor} createdAt={event.created_at}>
            <MessageContent size="inherit" text={event.content} />
          </MessageFrame>
        {/if}
      {:else}<p class="grid h-full place-content-center text-body text-muted-foreground">No messages yet.</p>{/each}
    {/if}
  </div>
  {#if canWrite}
    <div class="shrink-0 px-[min(1rem,5vw)] pb-[max(0.25rem,env(safe-area-inset-bottom))] pt-2 sm:px-6"><div class="mx-auto max-w-[75ch]">
      {#if send.error}<p role="alert" class="pb-2 text-body-sm text-destructive">{send.error.message}</p>{/if}
      <ComposerField id="scope-message" label="Message all active members" placeholder="Message all active members" value={draft} oninput={(text) => (draft = text)} onsend={() => send.mutate()} canSend={Boolean(draft.trim())} busy={send.isPending} readonly={send.isPending} maxlength={30000}>
        {#snippet note()}Every active member is asked to answer{/snippet}
      </ComposerField>
    </div></div>
  {/if}
</section>
