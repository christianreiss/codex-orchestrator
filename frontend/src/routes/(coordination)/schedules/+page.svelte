<script lang="ts">
  /** Wake-ups: which agent is woken when, what it is told, and which wake-up is stuck. */
  import { MediaQuery } from "svelte/reactivity";
  import { toast } from "svelte-sonner";
  import Pause from "@lucide/svelte/icons/pause";
  import Pencil from "@lucide/svelte/icons/pencil";
  import Play from "@lucide/svelte/icons/play";
  import Plus from "@lucide/svelte/icons/plus";
  import Trash2 from "@lucide/svelte/icons/trash-2";
  import { resolve } from "$app/paths";
  import { agentMessagingAddressesQuery, agentMessagingStateQuery } from "#lib/api/agentMessaging.ts";
  import { scheduleMutation, scheduleQuery, schedulesQuery, type Schedule } from "#lib/api/schedules.ts";
  import SideSheet from "#lib/components/access/SideSheet.svelte";
  import EngineMark from "#lib/components/engines/EngineMark.svelte";
  import HiddenEngineNote from "#lib/components/engines/HiddenEngineNote.svelte";
  import { FilterMenu, FilterOptions, IconAction, notSaved, Notice, PageShell, RowFailure, SaveState, SegmentedControl, StateBlock, StatusDot, Timestamp, Toolbar } from "#lib/components/page/index.ts";
  import { isRunning, nextWake, pauseNote, scheduleAttention, sortWakes, WAKE_GROUPS, wakeGroup, wakeVerdict } from "#lib/components/schedules/schedule-state.ts";
  import ScheduleDetailView from "#lib/components/schedules/ScheduleDetail.svelte";
  import ScheduleForm from "#lib/components/schedules/ScheduleForm.svelte";
  import { elsewhere, timingWords } from "#lib/components/schedules/wake-timing.ts";
  import { Button } from "#lib/components/ui/button/index.ts";
  import ConfirmDialog from "#lib/components/ui/confirm-dialog.svelte";
  import * as Table from "#lib/components/ui/table/index.ts";
  import ObjectList from "#lib/components/workflows/ObjectList.svelte";
  import { useFleetEngines } from "#lib/engines/fleet-engines.ts";
  import { authStore } from "#lib/stores/auth.ts";
  import { askDiscard } from "#lib/utils/discard.svelte.ts";
  import { UrlFilters } from "#lib/utils/url-filters.svelte.ts";

  const filterState = new UrlFilters({ q: "", show: "" });
  const phone = new MediaQuery("max-width: 639px");
  const here = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const canManage = $derived($authStore.can("agent_messaging.manage"));
  let after = $state<string | undefined>();
  const listQuery = schedulesQuery(() => after);
  const addresses = agentMessagingAddressesQuery();
  // Messaging delivers the wake-ups: while it is off nothing fires, whatever a row's next time says.
  const messaging = agentMessagingStateQuery();
  const messagingOff = $derived(messaging.data?.enabled === false);

  // An agent of a switched-off engine cannot be woken: it is no choice in the form, and its wake-ups are only counted.
  const fleet = useFleetEngines();
  const known = $derived(new Map((addresses.data?.addresses ?? []).map((agent) => [agent.address, agent])));
  const agents = $derived([...known.values()].filter((agent) => $fleet.isEnabled(agent.engine)));
  const agentOf = (row: Schedule) => known.get(row.target);
  const nameOf = (row: Schedule) => { const agent = agentOf(row); return agent ? agent.name || agent.alias || agent.username : "Unknown agent"; };
  const agentBack = (row: Schedule) => agentOf(row)?.presence === "listening";
  const groupOf = (row: Schedule) => wakeGroup(row, agentBack(row));

  const all = $derived(listQuery.data?.schedules);
  const usable = $derived(all?.filter((row) => { const agent = agentOf(row); return !agent || $fleet.isEnabled(agent.engine); }));
  // A wake-up whose agent is gone retires by itself; it stays one click away, not in the way.
  const gone = $derived(usable?.filter((row) => groupOf(row) === "gone").length ?? 0);
  const current = $derived(filterState.values.show === "all" ? usable : usable?.filter((row) => groupOf(row) !== "gone"));
  const needle = $derived(filterState.values.q.trim().toLowerCase());
  const matches = (row: Schedule) => [row.name, nameOf(row), agentOf(row)?.fqdn, timingWords(row), row.cron].join(" ").toLowerCase().includes(needle);
  const rows = $derived(current && sortWakes(current.filter(matches), agentBack));
  const verdict = $derived(usable && !messagingOff ? wakeVerdict(usable.map(groupOf), listQuery.data?.needs_operator ?? 0) : null);
  // Only the whole list knows which one is next.
  const soonest = $derived(messagingOff || after || listQuery.data?.next_cursor ? undefined : nextWake(usable ?? [], agentBack));
  const views = [{ value: "", label: "Current" }, { value: "all", label: "All", hint: "With wake-ups whose agent is gone" }];

  let selected = $state("");
  let open = $state(false);
  /** The sheet holds the form: for `selected`, or for a new wake-up. */
  let editing = $state(false);
  let opened = $state(0);
  let dirty = $state(false);
  let form = $state<ScheduleForm>();
  const detailQuery = scheduleQuery(() => selected);
  const detail = $derived(detailQuery.data?.schedule.id === selected ? detailQuery.data : undefined);
  const newest = $derived(detail?.runs[0]);
  // The list says how the last run ended; a wake-up on another page of the list has that from its history.
  const row = $derived<Schedule | undefined>(all?.find((item) => item.id === selected) ?? (detail && { ...detail.schedule, last_run: newest ? { status: newest.status, reason: newest.last_error, at: newest.due_at } : null }));
  function show(item: Schedule | null, edit: boolean) {
    save.reset();
    if (edit) change.reset();
    selected = item?.id ?? "";
    editing = edit;
    dirty = false;
    opened += 1;
    open = true;
  }
  async function requestOpen(next: boolean) {
    if (!next && (save.isPending || (editing && dirty && !(await askDiscard(selected ? "Discard your changes to this wake-up?" : "Discard the new wake-up?"))))) return;
    open = next;
    if (!next) dirty = false;
  }

  const save = scheduleMutation(() => { dirty = false; open = false; toast.success("Wake-up saved"); });
  /** Somebody else changed the wake-up under this draft: the operator says which of the two counts. */
  const clash = $derived(editing && dirty && !save.isPending ? (form?.clash() ?? "") : "");
  function showTheirs() { save.reset(); dirty = false; opened += 1; }
  function keepMine() { form?.keepMine(); save.reset(); }
  const change = scheduleMutation();
  let wanted = $state.raw<{ id: string; enabled: boolean } | null>(null);
  function turn(item: Schedule, enabled = !item.enabled) {
    wanted = { id: item.id, enabled };
    change.mutate({ method: "PATCH", id: item.id, body: { version: item.version, enabled } });
  }
  /** What the server refused about this wake-up: its row says so, and its sheet while that is open. */
  const refused = (item: Schedule) => (change.error && wanted?.id === item.id && wanted.enabled !== item.enabled ? { text: notSaved(change.error), enabled: wanted.enabled } : null);
  let asked = $state.raw<Schedule | null>(null);
  // As the list has it now: after a refusal the next try names the new version.
  const deleting = $derived(asked && (all?.find((item) => item.id === asked!.id) ?? asked));
  let asking = $state(false);
  const remove = scheduleMutation(() => { asking = false; open = false; });
  function askDelete(item: Schedule) { remove.reset(); asked = item; asking = true; }

  /** "You", "An operator", "An agent on forge.example.net". */
  function actor(id: string): string {
    const [kind, key] = id.split(":");
    if (kind === "admin") return Number(key) === $authStore.user?.id ? "You" : "An operator";
    if (kind === "system") return "The server";
    const agent = [...known.values()].find((item) => (kind === "host" ? item.host_id === Number(key) : item.address === id));
    return kind === "host" ? `An agent on ${agent?.fqdn ?? `host ${key}`}` : (agent?.name ?? "An agent");
  }
</script>

{#snippet when(item: Schedule)}{@const words = timingWords(item)}{#if words}{words}{:else}<span class="font-mono">{item.cron}</span>{/if}{#if elsewhere(item, here)}{" "}<span class="text-muted-foreground">({elsewhere(item, here)})</span>{/if}{/snippet}
{#snippet next(item: Schedule)}
  {@const attention = scheduleAttention(item)}
  {#if attention}<span class="font-medium text-warning">{attention.text}</span>
  {:else if groupOf(item) === "gone" && item.updated_at}Paused{" "}<Timestamp value={item.updated_at} />
  {:else if item.pause_reason && !item.enabled}{pauseNote(item.pause_reason, agentBack(item))}
  {:else if !item.enabled}Paused
  {:else if messagingOff}On hold
  {:else if isRunning(item)}Running now
  {:else}<Timestamp value={item.next_due_at} fallback={groupOf(item) === "done" ? "Done" : "After this run"} live />{/if}
{/snippet}
{#snippet remedy(item: Schedule)}
  {@const attention = scheduleAttention(item)}
  {@const host = agentOf(item)?.host_id}
  {#if attention?.kind === "enable_again" || (!attention && item.pause_reason === "agent_gone" && agentBack(item))}<Button size="sm" variant="outline" disabled={change.isPending} onclick={() => turn(item)}>Turn on again</Button>
  {:else if attention?.kind === "host" && host}<Button size="sm" variant="outline" href={resolve(`hosts/${host}`)}>Open host</Button>
  {:else if attention?.kind === "edit"}<Button size="sm" variant="outline" onclick={() => show(item, true)}>Choose another agent</Button>{/if}
{/snippet}
{#snippet rowActions(item: Schedule)}
  <IconAction size="sm" label="{item.enabled ? 'Pause' : 'Turn on'} {item.name}" disabled={change.isPending} onclick={() => turn(item)}>{#if item.enabled}<Pause aria-hidden="true" />{:else}<Play aria-hidden="true" />{/if}</IconAction>
  <IconAction size="sm" label="Edit {item.name}" onclick={() => show(item, true)}><Pencil aria-hidden="true" /></IconAction>
  <IconAction size="sm" label="Delete {item.name}" class="hover:text-destructive" onclick={() => askDelete(item)}><Trash2 aria-hidden="true" /></IconAction>
{/snippet}
{#snippet failure(item: Schedule)}{@const no = refused(item)}{#if no}<RowFailure class="relative z-10 mt-1.5" text={no.text} onRetry={() => turn(item, no.enabled)} disabled={change.isPending} />{/if}{/snippet}
{#snippet upcoming()}Next{" "}<Timestamp value={soonest} live />{/snippet}
{#snippet create()}<Button onclick={() => show(null, true)}><Plus class="h-4 w-4" aria-hidden="true" />New wake-up</Button>{/snippet}

<!-- On a phone the first row says when it is next. -->
<PageShell title="Wake-ups" {verdict} phoneVerdict="hidden" status={soonest && !phone.current ? upcoming : undefined} width="wide" inlineActions actions={canManage ? create : undefined}>
  {#if messagingOff}
    <Notice title="Messaging is off" description="Nobody is woken until it is on again. You can still change wake-ups.">
      {#snippet action()}<Button variant="outline" size="sm" href={resolve("agent-messaging#service-state")}>Messaging options</Button>{/snippet}
    </Notice>
  {/if}

  {#if listQuery.isPending || usable?.length || after || filterState.active}
    <Toolbar bind:search={filterState.values.q} searchPlaceholder="Search wake-ups" count={needle && rows && current ? `${rows.length} of ${current.length}` : undefined}>
      {#snippet filters()}
        {#if gone === 0}<!-- Nothing is hidden. -->
        {:else if phone.current}<FilterMenu active={filterState.values.show ? 1 : 0} onClear={() => (filterState.values.show = "")}><FilterOptions label="Show" options={views} value={filterState.values.show} onChange={(value) => (filterState.values.show = value)} /></FilterMenu>
        {:else}<SegmentedControl label="Wake-ups shown" options={views} value={filterState.values.show} onChange={(value) => (filterState.values.show = value)} />{/if}
      {/snippet}
    </Toolbar>
  {/if}
  <HiddenEngineNote count={(all?.length ?? 0) - (usable?.length ?? 0)} />

  <ObjectList
    items={rows} key={(item) => item.id} name={(item) => item.name} onOpen={(item) => show(item, false)} columns={3} nameHead="Wake-up" nameWidth="w-[27%]"
    group={(item) => ({ id: groupOf(item), label: WAKE_GROUPS[groupOf(item)] })}
    dot={(item) => ({ needs: "attention", on: isRunning(item) ? "working" : "on", paused: "off", done: "off", gone: "off" } as const)[groupOf(item)]}
    loading={listQuery.isPending} error={listQuery.error ?? null} onRetry={() => void listQuery.refetch()}
    filtered={needle !== ""} onClearFilters={() => (filterState.values.q = "")} caption="Wake-ups"
    emptyTitle="No wake-ups yet" emptyDescription={canManage ? "Have an agent start by itself: every morning, every few hours, or once." : "Agents that are woken at a set time appear here."}
    actions={canManage && !phone.current ? rowActions : undefined} failure={open ? undefined : failure}
  >
    {#snippet head()}
      <Table.Head>Agent</Table.Head>
      <Table.Head>When</Table.Head>
      <Table.Head>Next</Table.Head>
    {/snippet}
    {#snippet cells(item)}
      {@const agent = agentOf(item)}
      <Table.Cell class="text-body-sm" title={agent ? undefined : item.target}><span class="flex items-center gap-1.5">{#if agent}<EngineMark engine={agent.engine} labelled class="text-muted-foreground" />{/if}{nameOf(item)}</span></Table.Cell>
      <Table.Cell class="text-body-sm">{@render when(item)}</Table.Cell>
      <Table.Cell class="text-body-sm text-muted-foreground"><span class="flex flex-wrap items-center gap-x-3 gap-y-1.5"><span>{@render next(item)}</span>{#if canManage}{@render remedy(item)}{/if}</span></Table.Cell>
    {/snippet}
    {#snippet line(item)}
      <span>{@render next(item)}</span><span>{@render when(item)}</span><span>{nameOf(item)}</span>
    {/snippet}
  </ObjectList>
  {#if after || listQuery.data?.next_cursor}
    <div class="flex gap-2">
      {#if after}<Button variant="outline" size="sm" onclick={() => (after = undefined)}>First page</Button>{/if}
      {#if listQuery.data?.next_cursor}<Button variant="outline" size="sm" onclick={() => (after = listQuery.data!.next_cursor!)}>Next page</Button>{/if}
    </div>
  {/if}
</PageShell>

{#snippet about()}
  {#if row}<span class="inline-flex flex-wrap items-center gap-x-2"><StatusDot state={({ needs: "attention", on: isRunning(row) ? "working" : "on", paused: "off", done: "off", gone: "off" } as const)[groupOf(row)]} />{WAKE_GROUPS[groupOf(row)]}{#if groupOf(row) === "on" || groupOf(row) === "gone"}<span class="text-muted-foreground">{@render next(row)}</span>{/if}</span>{/if}
{/snippet}
{#snippet remedyHere()}{#if row}{@render remedy(row)}{/if}{/snippet}
{#snippet footer()}
  {#if clash}
    <p role="alert" class="basis-full text-body-sm text-warning">{clash}</p>
    <Button variant="outline" onclick={showTheirs}>Show their version</Button>
    <Button onclick={keepMine}>Keep mine</Button>
  {:else if editing}
    {#if save.error}<div class="basis-full"><SaveState error={save.error} /></div>{/if}
    <Button variant="outline" onclick={() => requestOpen(false)} disabled={save.isPending}>Cancel</Button>
    <Button type="submit" disabled={save.isPending || (!!selected && (!detail || !dirty))}>{save.isPending ? "Saving…" : selected ? "Save changes" : "Create wake-up"}</Button>
  {:else if row}
    {#if refused(row)}<div class="basis-full">{@render failure(row)}</div>{/if}
    <Button variant="ghost" class="-ml-3 mr-auto hover:text-destructive" onclick={() => askDelete(row)}><Trash2 class="h-4 w-4" aria-hidden="true" />Delete</Button>
    <!-- One that crashed too often is turned on again beside the reason. -->
    {#if scheduleAttention(row)?.kind !== "enable_again"}<Button variant="outline" disabled={change.isPending} onclick={() => turn(row)}>{row.enabled ? "Pause" : "Turn on"}</Button>{/if}
    <!-- While it needs you, the way out beside the reason is the button that counts. -->
    <Button variant={scheduleAttention(row) ? "outline" : "default"} onclick={() => show(row, true)}>Edit</Button>
  {/if}
{/snippet}
<SideSheet
  {open} onOpenChange={requestOpen} width="lg" footer={canManage ? footer : undefined}
  title={editing && !selected ? "New wake-up" : (row?.name ?? "Wake-up")} about={editing ? undefined : about} onsubmit={editing ? () => form?.submit() : undefined}
>
  {#if !editing}
    <ScheduleDetailView {detail} error={detailQuery.error ?? null} onRetry={() => void detailQuery.refetch()} agent={row && agentOf(row)} attention={row ? scheduleAttention(row) : null} {actor} remedy={canManage ? remedyHere : undefined} />
  {:else if selected && !detail}
    <!-- The list carries no prompt: the form waits for the whole wake-up. -->
    {#if detailQuery.error}<StateBlock state="error" cause={detailQuery.error} message={`Could not load this wake-up: ${detailQuery.error.message}`} onRetry={() => void detailQuery.refetch()} />{:else}<StateBlock state="loading" rows={4} />{/if}
  {:else}
    {#key opened}
      <ScheduleForm
        bind:this={form} bind:dirty schedule={selected ? detail!.schedule : null} {agents} agentsError={addresses.error?.message} pending={save.isPending}
        onSubmit={(body) => save.mutate(selected ? { method: "PATCH", id: selected, body } : { method: "POST", body })}
      />
    {/key}
  {/if}
</SideSheet>

<ConfirmDialog
  open={asking}
  onClose={() => (asking = false)}
  title="Delete this wake-up?"
  description={deleting ? `${deleting.name} no longer wakes ${nameOf(deleting)}. Work that has already started goes on.` : ""}
  confirmLabel="Delete wake-up"
  destructive
  busy={remove.isPending}
  error={remove.error?.message}
  onConfirm={() => { if (deleting) remove.mutate({ method: "DELETE", id: deleting.id, body: { version: deleting.version } }); }}
/>
