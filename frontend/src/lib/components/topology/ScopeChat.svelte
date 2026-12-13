<script module lang="ts">
  import type { QueryClient } from '@tanstack/svelte-query';
  type ScopeDraft = { content: string; pending: { content: string; id: string } | null };
  const sessionDrafts = new WeakMap<QueryClient, Map<string, ScopeDraft>>();
</script>
<script lang="ts">
  import { createQuery, createMutation, useQueryClient } from '@tanstack/svelte-query';
  import StateBlock from "#lib/components/page/StateBlock.svelte";
  import { Textarea } from "#lib/components/ui/textarea/index.ts";
  import { Input } from "#lib/components/ui/input/index.ts";
  import { get } from 'svelte/store';
  import { untrack } from 'svelte';
  import DraftGuard from '#lib/components/page/DraftGuard.svelte';
  import Timestamp from '#lib/components/page/Timestamp.svelte';
  import { api } from '#lib/api/client.ts';
  import { authStore } from '#lib/stores/auth.ts';
  import { type ScopeRoom, type ResourceClaim } from '#lib/api/coordination.ts';
  import { roomHistoryOptions, roomKeys, type RoomEvent, type RoomHistory, type RoomSend } from '#lib/api/roomChats.ts';
  import { Button } from '#lib/components/ui/button/index.ts';
  let { room, claims, onclose }: { room: ScopeRoom; claims: ResourceClaim[]; onclose: () => void } = $props();
  const client = useQueryClient();
  const drafts = sessionDrafts.get(client) ?? new Map<string, ScopeDraft>();
  sessionDrafts.set(client, drafts);
  const canRead = $derived($authStore.can('agent_messaging.reveal_content'));
  const canWrite = $derived($authStore.can('agent_messaging.manage'));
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
  const send = createMutation(() => ({ mutationFn: () => {
    if (!pending || pending.content !== draft) pending = { content: draft, id: crypto.randomUUID() };
    // An operator post asks every active member for one answer, as the shared chat's Everyone audience does.
    const body: RoomSend = { room_id: room.id, client_request_id: pending.id, content: pending.content, attachments: [], recipients: [], ask_all: true };
    return api.post('/admin/agent-messaging/chats/send', body);
  }, onSuccess: async () => { draft = ''; pending = null; await Promise.all([client.invalidateQueries({ queryKey: roomKeys }), client.invalidateQueries({ queryKey: ['agent-scopes'] })]); } }));
  const more = createMutation(() => ({ mutationFn: async () => {
    const cursor = before === undefined ? history.data?.next_before : before;
    if (!cursor) return;
    const page = await client.fetchQuery<RoomHistory>({ queryKey: [...roomKeys, room.id, 'history', cursor], queryFn: () => api.post<RoomHistory>('/admin/agent-messaging/chats/read', { room_id: room.id, before: cursor }) });
    older = [...page.events, ...older]; before = page.next_before;
  } }));
  const resolve = createMutation(() => ({ mutationFn: (claimId: string) => api.post('/admin/agent-messaging/scopes/resolve', { claim_id: claimId, outcome: 'completed', reason: reasons[claimId] ?? '' }), onSuccess: async (_result, claimId) => { delete reasons[claimId]; await client.invalidateQueries({ queryKey: ['agent-scopes'] }); } }));
</script>
<DraftGuard dirty={Boolean(draft.trim())} />
<section class="flex h-full min-h-0 flex-col rounded-md border bg-card" aria-label={`${room.title} scope chat`}>
  <div class="flex items-center justify-between border-b p-3"><div><h2 class="font-medium">{room.title}</h2><p class="text-caption text-muted-foreground">{room.kind} · {room.member_count} members</p></div><Button variant="ghost" size="sm" onclick={onclose}>Close</Button></div>
  <details class="border-b p-3"><summary>Members and claims</summary>
    <ul class="my-2 space-y-1">{#each room.members as member (member.session_id)}<li class="text-caption">{member.name ?? member.session_id} · {member.engine} · {member.host} · {member.workspace?.branch ?? member.cwd}{member.coordinated ? '' : ' · limited coordination'}</li>{/each}</ul>
    {#each roomClaims as claim (claim.id)}<div class="my-2 rounded border p-2 text-caption"><strong>{claim.state}</strong> · {claim.purpose}<pre class="overflow-auto whitespace-pre-wrap">{JSON.stringify(claim.resources, null, 2)}</pre>
      {#if claim.isolation_available}<p>Git isolation available after unanswered coordination.</p>{/if}
      {#if claim.state === 'uncertain' && canWrite}<label class="block">Evidence that the operation ended<Input class="my-1" bind:value={reasons[claim.id]} /></label><Button size="sm" disabled={!reasons[claim.id]?.trim() || resolve.isPending} onclick={() => resolve.mutate(claim.id)}>Resolve resource</Button>{/if}</div>{/each}
    {#if resolve.error}<p role="alert" class="text-destructive">{resolve.error.message}</p>{/if}
  </details>
  <!-- svelte-ignore a11y_no_noninteractive_tabindex -->
  <div class="min-h-0 flex-1 space-y-3 overflow-auto p-3" role="region" aria-label="Room messages" tabindex="0">
    {#if !canRead}<p>Content reveal permission is required to read this room.</p>
    {:else if history.isPending}<StateBlock state="loading" rows={3} message="Loading conversation" />
    {:else if history.error}<StateBlock state="error" cause={history.error} message={`Could not load this conversation: ${history.error.message}`} onRetry={() => history.refetch()} />
    {:else}
      {#if (before === undefined ? history.data?.next_before : before)}<Button variant="outline" size="sm" disabled={more.isPending} onclick={() => more.mutate()}>Earlier messages</Button>{/if}
      {#if more.error}<p role="alert">{more.error.message}</p>{/if}
      {#each events as event (event.id)}<article class={event.kind === 'chat' ? 'rounded-md bg-muted p-3' : 'text-caption text-muted-foreground'}><div class="text-caption">{event.name ?? event.actor} · <Timestamp value={event.created_at} /></div><p class="whitespace-pre-wrap break-words">{event.content}</p></article>{/each}
      {#if !events.length}<p class="text-muted-foreground">No messages yet.</p>{/if}
    {/if}
  </div>
  {#if canWrite}<form class="space-y-2 border-t p-3" onsubmit={e => { e.preventDefault(); send.mutate(); }}><label for="scope-message" class="text-caption">Message all active members</label><Textarea id="scope-message" rows={3} maxlength={30000} bind:value={draft} disabled={send.isPending} /><Button type="submit" disabled={!draft.trim() || send.isPending}>Send as operator</Button>{#if send.error}<p role="alert" class="text-destructive">{send.error.message}</p>{/if}</form>{/if}
</section>
