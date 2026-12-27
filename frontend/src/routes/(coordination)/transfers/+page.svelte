<script lang="ts">
  /** Shared files: what agents handed each other, from whom, how big, and when it is gone. */
  import { MediaQuery } from "svelte/reactivity";
  import { toast } from "svelte-sonner";
  import Settings2 from "@lucide/svelte/icons/settings-2";
  import { goto } from "$app/navigation";
  import { page } from "$app/state";
  import { FilterMenu, FilterOptions, IconAction, Notice, PageShell, rowReport, SegmentedControl, StateBlock, Toolbar } from "#lib/components/page/index.ts";
  import ModuleOptions from "#lib/components/settings/ModuleOptions.svelte";
  import TransferAuditSheet from "#lib/components/transfers/TransferAuditSheet.svelte";
  import TransferLimitsSection from "#lib/components/transfers/TransferLimitsSection.svelte";
  import TransferTable from "#lib/components/transfers/TransferTable.svelte";
  import { deleteBlock, downloadBlock, poolUse } from "#lib/components/transfers/transfer-words.ts";
  import { Button } from "#lib/components/ui/button/index.ts";
  import ConfirmDialog from "#lib/components/ui/confirm-dialog.svelte";
  import { transferDeleteMutation, transferDownloadMutation, transferListQuery, transferStateMutation, transferStateQuery, type TransferRow } from "#lib/api/transfers.ts";
  import { authStore } from "#lib/stores/auth.ts";
  import { UrlFilters } from "#lib/utils/url-filters.svelte.ts";
  import { WarningIcon } from "#lib/verdict/tone-icons.ts";

  const filterState = new UrlFilters({ q: "", show: "" });
  const phone = new MediaQuery("max-width: 639px");
  const stateQuery = transferStateQuery();
  // Files that are still there by default; "All" adds expired and deleted ones with their history.
  const listQuery = transferListQuery(() => filterState.values.show === "all");
  // `moduleState`, not `state`: a local of that name shadows the `$state` rune.
  const moduleState = $derived(stateQuery.data);
  const off = $derived(moduleState?.enabled === false);
  const canManage = $derived($authStore.can("transfers.manage"));
  const canDownload = $derived($authStore.can("transfers.download"));
  const pool = $derived(moduleState && !stateQuery.isError && moduleState.live_count > 0 ? poolUse(moduleState) : null);

  const all = $derived(listQuery.data?.transfers);
  const needle = $derived(filterState.values.q.trim().toLowerCase());
  const rows = $derived(all?.filter((row) => [row.name, row.mime_type, row.uploaded_by, row.uploaded_from, row.description, row.id].join(" ").toLowerCase().includes(needle)));
  /** No file, or no list: nothing to search or to narrow (INT-7). */
  const nothing = $derived(!filterState.active && !all?.length && !listQuery.isPending);
  const views = [{ value: "", label: "Available" }, { value: "all", label: "All", hint: "With expired and deleted files" }];

  let detailOpen = $state(false);
  let picked = $state<TransferRow | null>(null);
  // The open sheet follows the live list; a file that left it keeps its last state.
  const selected = $derived(picked && (all?.find((row) => row.id === picked!.id) ?? picked));

  const optionsLinked = $derived(page.url.hash === "#transfer-limits");
  let optionsOpen = $state(false);
  function closeOptions() {
    optionsOpen = false;
    if (!optionsLinked) return;
    const url = new URL(location.href);
    url.hash = "";
    void goto(url, { replace: true, reset: false });
  }

  const toggle = transferStateMutation({
    onSuccess: (data) => toast.success(data.enabled ? "Shared files enabled; hosts pick it up on their next launch" : "Shared files disabled; files that are here still go at their time"),
  });
  const download = transferDownloadMutation();
  const failure = (row: TransferRow) => (download.error && download.variables?.id === row.id ? `Could not download: ${download.error.message}` : null);
  let deleteTarget = $state<TransferRow | null>(null);
  let deleteOpen = $state(false);
  const remove = transferDeleteMutation({ onSuccess: () => { toast.success("File deleted; its history is kept"); deleteOpen = false; } });
  function askDelete(row: TransferRow) { remove.reset(); deleteTarget = row; deleteOpen = true; }

  const downloadBlocked = (row: TransferRow) => (canDownload ? downloadBlock(row.status) : "Needs the transfers.download permission");
  const deleteBlocked = (row: TransferRow) => (canManage ? deleteBlock(row.status) : "Needs the transfers.manage permission");
  async function copyId(row: TransferRow) {
    try { await navigator.clipboard.writeText(row.id); toast.success("File id copied"); }
    catch { toast.error("Could not copy to the clipboard"); }
  }
</script>

{#snippet usage()}
  {#if pool && moduleState}
    {#if pool.alarm}<span class="font-medium text-warning"><WarningIcon class="mb-0.5 mr-1 inline-block h-[1em] w-[1em]" aria-hidden="true" />{pool.alarm}</span>
    {:else}<span class="font-medium">{moduleState.live_count} {moduleState.live_count === 1 ? "file" : "files"}</span>{/if}
    <span aria-hidden="true">·</span>
    <span class="inline-flex items-center gap-2">
      {#if pool.percent !== null}<span class="h-1.5 w-20 overflow-hidden rounded-full bg-secondary" aria-hidden="true"><span class={["block h-full min-w-1 rounded-full", pool.alarm ? "bg-attention-mark" : "bg-primary"]} style:width="{pool.percent}%"></span></span>{/if}
      {pool.words}
    </span>
  {/if}
{/snippet}

<PageShell title="Shared files" status={pool ? usage : undefined} width="wide" inlineActions>
  {#snippet actions()}<IconAction label="Shared files options" onclick={() => (optionsOpen = true)}><Settings2 aria-hidden="true" /></IconAction>{/snippet}

  {#if stateQuery.isError && !listQuery.isError}<StateBlock state={moduleState ? "stale" : "error"} cause={stateQuery.error} message={`Could not check the pool: ${stateQuery.error.message}`} onRetry={() => void stateQuery.refetch()} retryLabel="Retry shared files state" />{/if}
  {#if off}
    <Notice title="Shared files are off" description="Agents can't share or fetch files. Those that are here still go at their time.">
      {#snippet action()}{#if canManage}<Button variant="outline" size="sm" disabled={toggle.isPending} onclick={() => toggle.mutate(true)}>Turn on</Button>{/if}{/snippet}
    </Notice>
  {/if}

  {#if !nothing}<Toolbar bind:search={filterState.values.q} searchPlaceholder="Search files or agents" count={needle && rows && all ? `${rows.length} of ${all.length}` : undefined}>
    {#snippet filters()}
      {#if phone.current}<FilterMenu active={filterState.values.show ? 1 : 0} onClear={() => (filterState.values.show = "")}><FilterOptions label="Show" options={views} value={filterState.values.show} onChange={(value) => (filterState.values.show = value)} /></FilterMenu>
      {:else}<SegmentedControl label="Files shown" options={views} value={filterState.values.show} onChange={(value) => (filterState.values.show = value)} />{/if}
    {/snippet}
  </Toolbar>{/if}

  <TransferTable
    {rows} loading={listQuery.isPending} error={listQuery.error ?? null} filtered={needle !== ""}
    emptyDescription={off ? "Agents can't share any while this is off." : "What agents hand each other appears here until its time is up."}
    onRetry={() => { void listQuery.refetch(); if (stateQuery.isError) void stateQuery.refetch(); }} onClear={() => (filterState.values.q = "")}
    onOpen={(row) => { picked = row; detailOpen = true; }} onDownload={(row) => download.mutate(row)} onCopy={(row) => void copyId(row)} onDelete={askDelete} {downloadBlocked} {deleteBlocked} {failure}
    onHistory={filterState.values.show === "all" ? undefined : () => (filterState.values.show = "all")}
  />
</PageShell>

<TransferAuditSheet
  open={detailOpen} row={selected} onClose={() => (detailOpen = false)} busy={download.isPending} failure={selected && failure(selected)}
  onDownload={selected && !downloadBlocked(selected) ? () => download.mutate(selected) : undefined}
  onDelete={selected && !deleteBlocked(selected) ? () => askDelete(selected) : undefined}
/>

<ModuleOptions
  title="Shared files" label="Enable shared files" description="Agents hand each other files that go away by themselves"
  open={optionsOpen || optionsLinked} onClose={closeOptions}
  enabled={stateQuery.isError ? undefined : moduleState?.enabled} report={rowReport(toggle)} needs={!canManage && "transfers.manage"} onToggle={(enabled) => toggle.mutate(enabled)}
>
  {#snippet info()}
    <p>Any agent that knows a file's id can fetch it, and nobody is told. Each file's history shows who did.</p>
    <p>Off: agents can't share or fetch. Files that are here still go at their time.</p>
    <p>Hosts pick it up on their next launch.</p>
  {/snippet}
  <TransferLimitsSection {moduleState} {canManage} loadError={stateQuery.error} onRetry={() => void stateQuery.refetch()} />
</ModuleOptions>

<ConfirmDialog
  open={deleteOpen}
  onClose={() => (deleteOpen = false)}
  title="Delete this file?"
  description={deleteTarget ? `${deleteTarget.name} is gone at once. An agent that still waits for it finds nothing. Its history stays.` : ""}
  confirmLabel="Delete file"
  destructive
  busy={remove.isPending}
  error={remove.error?.message}
  onConfirm={() => { if (deleteTarget) remove.mutate(deleteTarget.id); }}
/>
