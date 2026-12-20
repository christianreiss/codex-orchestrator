<script lang="ts">
  import { toast } from "svelte-sonner";
  import Lightbulb from "@lucide/svelte/icons/lightbulb";
  import { UrlFilters } from "#lib/utils/url-filters.svelte.ts";
  import { authStore } from "#lib/stores/auth.ts";
  import { DataTable, PageShell, Section, StatStrip, StateBlock, Toolbar, Timestamp, type Stat } from "#lib/components/page/index.ts";
  import SegmentedControl from "#lib/components/page/SegmentedControl.svelte";
  import ConfirmDialog from "#lib/components/ui/confirm-dialog.svelte";
  import * as Table from "#lib/components/ui/table/index.ts";
  import AdvisorSessionSheet from "#lib/components/advisor/AdvisorSessionSheet.svelte";
  import {
    ADVISOR_STATUS_WORDS,
    advisorCloseMutation,
    advisorHealthQuery,
    advisorReason,
    advisorSessionsQuery,
    durationWords,
    type AdvisorFilter,
    type AdvisorSessionRow,
  } from "#lib/api/advisor.ts";

  const filterState = new UrlFilters({ q: "", status: "" });
  const status = $derived((["active", "failed", "closed"].includes(filterState.values.status) ? filterState.values.status : "") as AdvisorFilter["status"]);
  const health = advisorHealthQuery();
  const list = advisorSessionsQuery(() => ({ status }));
  const canReveal = $derived($authStore.can("agent_portal.reveal_transcript"));
  const canManage = $derived($authStore.can("agent_messaging.manage"));

  let picked = $state<AdvisorSessionRow | null>(null);
  let stopTarget = $state<AdvisorSessionRow | null>(null);

  const all = $derived(list.data?.sessions);
  // The open sheet follows the live list, so a session that ends meanwhile loses its Stop action.
  const selected = $derived(picked ? (all?.find((row) => row.advisor_session_id === picked!.advisor_session_id) ?? picked) : null);
  const needle = $derived(filterState.values.q.trim().toLowerCase());
  const rows = $derived(all?.filter((row) => !needle || [row.caller.name, row.caller.host, row.caller.address_id, row.model, row.kind].join(" ").toLowerCase().includes(needle)));

  const stop = advisorCloseMutation({
    onSuccess: (data) => {
      toast.success("Advisor stopped; its caller was told");
      stopTarget = null;
      if (picked?.advisor_session_id === data.advisor_session_id) picked = { ...picked, status: data.status, busy: false, close_reason: data.close_reason, closed_at: data.closed_at };
    },
    onError: (err) => toast.error(err.message),
  });

  const stats = $derived.by((): Stat[] => {
    if (health.isPending) return ["Advisor", "Daemon", "Slots", "Default model", "Guidance", "Opened in 24 h", "Failed in 24 h"].map((label) => ({ label, state: "pending" }));
    const h = health.data;
    if (!h) return [{ label: "Advisor", state: "error" }];
    const d = h.daemon;
    return [
      { label: "Advisor", word: h.availability.enabled ? "Ready" : "Unavailable", tone: h.availability.enabled ? "default" : "danger", hint: advisorReason(h.availability.reason) },
      { label: "Daemon", word: !d ? "Not set up" : !d.enabled ? "Off" : d.connected ? "Connected" : "Not connected", tone: d && d.enabled && !d.connected ? "warning" : "default", hint: d?.version ? `cxx ${d.version}${d.effort_version ? " · applies effort" : " · ignores effort"}` : undefined },
      d ? { label: "Slots", value: `${d.busy} of ${d.max_parallel}`, hint: `${d.open} open sessions; idle ones close after ${d.idle_minutes} min` } : { label: "Slots", word: "—" },
      { label: "Default model", word: h.availability.default ? `${h.availability.default.engine}/${h.availability.default.model}` : "None" },
      { label: "Guidance", word: h.guidance.enabled ? "Served" : "Withheld", hint: h.guidance.enabled ? "Agents read the Fleet Advisor section" : advisorReason(h.guidance.reason) },
      // One figure per stat: a figure never wraps, so two counts in one would overflow a phone.
      { label: "Opened in 24 h", value: h.last_24h.opened, hint: `${h.last_24h.turns} answered turns` },
      { label: "Failed in 24 h", value: h.last_24h.failed, tone: h.last_24h.failed > 0 ? "warning" : "default" },
    ];
  });
</script>

<PageShell title="Advisor" description="Second opinions agents ask the server-hosted fleet advisor for: its container, every session and each answer.">
  <Section title="Health" hideTitle>
    {#if health.isError}
      <StateBlock state={health.data ? "stale" : "error"} cause={health.error} message={`Advisor health unavailable: ${health.error.message}.`} onRetry={() => health.refetch()} retryLabel="Retry advisor health" />
    {/if}
    <StatStrip items={stats} label="Advisor health" testId="advisor-health" />
    {#if health.data && !health.data.availability.enabled}
      <p class="mt-2 text-body-sm text-muted-foreground">Agents asking now get <code>advisor_unavailable</code> ({health.data.availability.reason}): {advisorReason(health.data.availability.reason)}.</p>
    {/if}
    {#if health.data?.daemon?.error}
      <p class="mt-2 break-words text-body-sm text-destructive">Daemon reports: {health.data.daemon.error}</p>
    {/if}
  </Section>

  <section aria-labelledby="advisor-sessions-heading" class="space-y-2">
    <h2 id="advisor-sessions-heading" class="text-h2">Sessions</h2>
    <Toolbar bind:search={filterState.values.q} filtersActive={filterState.active} onClearFilters={() => filterState.clear()} searchPlaceholder="Search caller, host or model" count={rows && all ? (rows.length === all.length ? `${all.length} session${all.length === 1 ? "" : "s"}${list.data?.truncated ? " (newest 200)" : ""}` : `${rows.length} of ${all.length}`) : undefined}>
      {#snippet filters()}
        <SegmentedControl
          label="Sessions shown"
          value={status || "all"}
          options={[{ value: "all", label: "All" }, { value: "active", label: "Active" }, { value: "failed", label: "Failed" }, { value: "closed", label: "Closed" }]}
          onChange={(value) => (filterState.values.status = value === "all" ? "" : value)}
        />
      {/snippet}
    </Toolbar>
    <DataTable
      items={rows}
      loading={list.isPending}
      error={list.isError ? (list.error ?? "Could not load advisor sessions") : null}
      onRetry={() => list.refetch()}
      key={(row) => row.advisor_session_id}
      emptyTitle="No advisor sessions"
      emptyDescription="Sessions appear here when an agent calls advisor_ask."
      emptyIcon={Lightbulb}
      filtered={needle !== "" || status !== ""}
      onClearFilters={() => filterState.clear()}
      caption="Advisor sessions"
    >
      {#snippet head()}
        <Table.Head>Caller</Table.Head>
        <Table.Head>Kind</Table.Head>
        <Table.Head>Model</Table.Head>
        <Table.Head class="text-right">Turns</Table.Head>
        <Table.Head>Verdict</Table.Head>
        <Table.Head>State</Table.Head>
        <Table.Head>Started</Table.Head>
        <Table.Head class="text-right">Duration</Table.Head>
      {/snippet}
      {#snippet row(item)}
        <Table.Row class="cursor-pointer" onclick={() => (picked = item)}>
          <Table.Cell class="max-w-[16rem]">
            <button type="button" class="block max-w-full truncate text-left font-medium underline-offset-4 hover:underline" onclick={(event) => { event.stopPropagation(); picked = item; }}>{item.caller.name ?? item.caller.address_id}</button>
            <span class="block truncate text-caption text-muted-foreground">{item.caller.host ?? "unknown host"}{item.caller.engine ? ` · ${item.caller.engine}` : ""}</span>
          </Table.Cell>
          <Table.Cell>{item.kind}</Table.Cell>
          <Table.Cell class="max-w-[14rem] truncate">{item.engine && item.model ? `${item.engine}/${item.model}` : "—"}{#if item.effort}{" "}<span class="text-muted-foreground">· {item.effort}</span>{/if}</Table.Cell>
          <Table.Cell class="text-right">{item.turns}</Table.Cell>
          <Table.Cell>{item.verdict ?? "—"}</Table.Cell>
          <Table.Cell class={item.status === "failed" ? "text-destructive" : item.status === "closed" ? "text-muted-foreground" : ""}>
            {ADVISOR_STATUS_WORDS[item.status]}{item.busy ? " · answering" : ""}
            {#if item.close_reason && item.status !== "open"}<span class="block text-caption text-muted-foreground">{item.close_reason}</span>{/if}
          </Table.Cell>
          <Table.Cell><Timestamp value={item.created_at} /></Table.Cell>
          <Table.Cell class="whitespace-nowrap text-right">{durationWords(item.duration_seconds)}</Table.Cell>
        </Table.Row>
      {/snippet}
    </DataTable>
  </section>

  <details class="text-body-sm text-muted-foreground">
    <summary class="cursor-pointer select-none font-medium text-foreground">How the fleet advisor works</summary>
    <p class="mt-2">
      Each advisor is a hidden daemon session in the stack's <code>advisor</code> container. Agents open one with <code>advisor_ask</code> from their own cxx-agent, optionally with <code>context: ["transcript", "git"]</code>, and get the answer as an <code>ADVISOR/1</code> message. Claude's built-in advisor is switched off fleet-wide; this is the advisor for all four engines.
    </p>
    <p class="mt-2">
      Every turn is recorded. Failures (a launch that never came up, a turn nobody picked up within 10 minutes, a disabled daemon, a stop from this page) are always sent to the caller.
    </p>
  </details>
</PageShell>

{#key selected?.advisor_session_id}
  <AdvisorSessionSheet row={selected} {canReveal} {canManage} onOpenChange={(open) => { if (!open) picked = null; }} onStop={(row) => (stopTarget = row)} />
{/key}

<ConfirmDialog
  open={stopTarget !== null}
  onClose={() => (stopTarget = null)}
  title="Stop this advisor?"
  description={stopTarget ? `The advisor for ${stopTarget.caller.name ?? stopTarget.caller.address_id} ends now. Its caller is told${stopTarget.busy ? ", and the question it is answering is reported as failed" : ""}.` : ""}
  confirmLabel="Stop advisor"
  destructive
  busy={stop.isPending}
  error={stop.error?.message}
  onConfirm={() => { if (stopTarget) stop.mutate(stopTarget.advisor_session_id); }}
/>
