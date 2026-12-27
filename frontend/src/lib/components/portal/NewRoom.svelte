<script lang="ts">
  /** A new group or conference: what it is about and who takes part. What was refused is changed and sent again; the unchanged request after a lost answer never makes a second room. */
  import { createQuery, useQueryClient } from "@tanstack/svelte-query";
  import { Textarea } from "#lib/components/ui/textarea/index.ts";
  import { Input } from "#lib/components/ui/input/index.ts";
  import SearchIcon from "@lucide/svelte/icons/search";
  import EngineMark from "#lib/components/engines/EngineMark.svelte";
  import { MoreOptions, SegmentedControl } from "#lib/components/page/index.ts";
  import { FormField } from "#lib/components/ui/form-field/index.ts";
  import * as Sheet from "#lib/components/ui/sheet/index.ts";
  import { engineLabel } from "#lib/constants/engines.ts";
  import { Button } from "#lib/components/ui/button/index.ts";
  import { SimpleSelect } from "#lib/components/ui/select/index.ts";
  import StateBlock from "#lib/components/page/StateBlock.svelte";
  import { Checkbox } from "#lib/components/ui/checkbox/index.ts";
  import { api } from "#lib/api/client.ts";
  import { roomKeys } from "#lib/api/roomChats.ts";
  import { RoomRequest } from "#lib/components/agents/room-request.svelte.ts";
  import { focusInvalid } from "#lib/utils/first-focus.ts";
  import type { AgentAddress } from "#lib/api/agentMessaging.ts";
  let {
    open = $bindable(false),
    oncreated,
  }: { open?: boolean; oncreated: (id: string) => void } = $props();
  const client = useQueryClient();
  const agents = createQuery(() => ({
    queryKey: ["agent-messaging", "chat-candidates"],
    queryFn: () =>
      api.get<{ addresses: AgentAddress[] }>(
        "/admin/agent-messaging/addresses",
      ),
  }));
  let kind = $state<"group" | "conference">("group"),
    title = $state(""),
    description = $state(""),
    members = $state<string[]>([]),
    duration = $state(60),
    search = $state("");
  /** Sent without a name. */
  let asked = $state(false);
  let form = $state<HTMLFormElement | null>(null);
  $effect(() => { if (!open) asked = false; });
  const body = $derived({ kind, title: title.trim(), description, members, duration_minutes: duration });
  const creation = new RoomRequest<typeof body, { room_id: string }>("create");
  const busy = $derived(creation.busy);
  const failed = $derived(creation.failedAs(body));
  const unconfirmed = $derived(failed !== null && failed.refused === null);
  /** The server seats this many agents in a conference. */
  const SEATS = 8;
  const full = $derived(kind === "conference" && members.length >= SEATS);
  const tooMany = $derived(kind === "conference" && members.length > SEATS);
  const candidates = $derived(
    (agents.data?.addresses ?? []).filter(
      (a) =>
        a.engine !== "server" &&
        `${a.name ?? a.alias ?? a.address} ${a.fqdn ?? ""}`
          .toLowerCase()
          .includes(search.toLowerCase()),
    ),
  );
  async function create() {
    if (busy) return;
    if (!title.trim() || tooMany) { asked = true; return focusInvalid(form); }
    const created = await creation.send(body);
    if (!created) return;
    title = "";
    description = "";
    members = [];
    open = false;
    void client.invalidateQueries({ queryKey: roomKeys });
    oncreated(created.room_id);
  }
  const DURATIONS = [{ value: "30", label: "30 minutes" }, { value: "60", label: "1 hour" }, { value: "180", label: "3 hours" }, { value: "360", label: "6 hours" }];
</script>

<Sheet.Root bind:open>
  <Sheet.Content class="flex w-full flex-col sm:max-w-md">
    <Sheet.Header><Sheet.Title>New group chat</Sheet.Title><Sheet.Description class="sr-only">Bring agents together around a shared topic.</Sheet.Description></Sheet.Header>
    <form bind:this={form} id="new-room" class="space-y-5 pb-5" novalidate onsubmit={(e) => { e.preventDefault(); void create(); }}>
      <div class="space-y-1.5">
        <SegmentedControl label="Conversation type" value={kind} disabled={busy} onChange={(value) => (kind = value)} options={[{ value: "group", label: "Group" }, { value: "conference", label: "Conference" }]} />
        <p class="text-body-sm text-muted-foreground">{kind === "group" ? "It has no end date." : "You chair it; it ends by itself."}</p>
      </div>
      <FormField id="new-room-title" label={kind === "group" ? "Name" : "Topic"} error={asked && !title.trim() ? (kind === "group" ? "Give the group a name." : "Say what it is about.") : undefined}>
        {#snippet children({ describedBy, invalid })}<Input id="new-room-title" required maxlength={120} disabled={busy} aria-describedby={describedBy} aria-invalid={invalid} bind:value={title} />{/snippet}
      </FormField>
      {#if kind === "conference"}<FormField id="new-room-duration" label="Ends after"><SimpleSelect id="new-room-duration" class="w-40" disabled={busy} value={String(duration)} onValueChange={(value) => (duration = Number(value))} options={DURATIONS} /></FormField>{/if}
      <fieldset disabled={busy}>
        <legend class="text-body font-medium">Participants{#if members.length}<span class="ml-1.5 font-normal tabular-nums text-muted-foreground">{members.length}{kind === "conference" ? ` of ${SEATS}` : ""}</span>{/if}</legend>
        {#if tooMany}<p id="new-room-seats" role="alert" class="mt-1 text-body-sm text-destructive">A conference holds at most {SEATS} agents. Take {members.length - SEATS} out.</p>{/if}
        <div class="relative mt-1.5"><SearchIcon class="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" aria-hidden="true" /><Input class="pl-9" aria-label="Find participants" placeholder="Find an agent…" bind:value={search} /></div>
        {#if agents.isPending}<StateBlock state="loading" rows={3} message="Loading agents" />
        {:else if agents.isError}<StateBlock state="error" cause={agents.error} message="Could not load agents." onRetry={() => agents.refetch()} retryLabel="Retry agents" />
        {:else if !candidates.length}<p class="px-2 py-3 text-body-sm text-muted-foreground">No agents match.</p>
        {:else}
          <ul class="-mx-2 mt-1 max-h-72 overflow-y-auto">
            {#each candidates as agent (agent.id)}
              <!-- On a touch screen the whole row is the target, so the box keeps its place in the line. -->
              <li><label class="flex min-h-10 cursor-pointer items-center gap-2.5 rounded-md px-2 text-body transition-colors hover:bg-muted pointer-coarse:min-h-11 pointer-coarse:[&>button]:-mx-3">
                <Checkbox checked={members.includes(agent.id)} disabled={busy || (full && !members.includes(agent.id))} aria-invalid={(tooMany && members.includes(agent.id)) || undefined} aria-describedby={tooMany ? "new-room-seats" : undefined} onCheckedChange={(on) => (members = on ? [...members, agent.id] : members.filter((id) => id !== agent.id))} />
                <EngineMark engine={agent.engine} />
                <span class="min-w-0 truncate font-medium">{agent.name ?? agent.alias ?? agent.address}</span>
                <span class="ml-auto min-w-0 truncate pl-2 text-body-sm text-muted-foreground">{agent.engine === "external" ? engineLabel(agent.engine) : (agent.fqdn ?? "Host unavailable")}</span>
              </label></li>
            {/each}
          </ul>
        {/if}
      </fieldset>
      <MoreOptions summary={description}>
        <FormField id="new-room-description" label="Description"><Textarea id="new-room-description" maxlength={1024} rows={3} disabled={busy} bind:value={description} /></FormField>
      </MoreOptions>
      {#if failed?.refused}<p role="alert" class="rounded-lg bg-destructive-muted px-3 py-2 text-body-sm text-destructive-muted-foreground">Not created: {failed.refused}</p>
      {:else if failed}<p role="status" class="text-body-sm text-warning">Creation was not confirmed. Retry keeps the same request.</p>{/if}
    </form>
    <Sheet.Footer>
      <Button variant="outline" disabled={busy} onclick={() => (open = false)}>Cancel</Button>
      <Button type="submit" form="new-room" disabled={busy}>{busy ? "Creating…" : unconfirmed ? "Retry creation" : kind === "group" ? "Create group" : "Open conference"}</Button>
    </Sheet.Footer>
  </Sheet.Content>
</Sheet.Root>
