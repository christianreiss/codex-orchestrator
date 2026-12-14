<script lang="ts">
  /**
   * The four numbers that bound the pool. They are saved as one payload because
   * they only make sense together: the max TTL is the ceiling an agent's request
   * is clamped to, the default is what the guidance recommends, and the quota is
   * what the per-file cap is spent against. The server refuses an incoherent set.
   */
  import { toast } from "svelte-sonner";
  import { Input } from "#lib/components/ui/input/index.ts";
  import { Label } from "#lib/components/ui/label/index.ts";
  import { Button } from "#lib/components/ui/button/index.ts";
  import { DraftGuard, Section, StateBlock } from "#lib/components/page/index.ts";
  import { formatMib } from "#lib/utils/format.ts";
  import { formatDuration, transferLimitsMutation, type TransferState } from "#lib/api/transfers.ts";

  // Named `moduleState`, not `state`: a local called `state` shadows the `$state` rune.
  type Props = {
    moduleState: TransferState | undefined;
    canManage: boolean;
    /** The state read failed: there are no limits to show or to save over. */
    loadError?: unknown;
    onRetry?: () => void;
  };
  let { moduleState, canManage, loadError = null, onRetry }: Props = $props();

  const mutation = transferLimitsMutation({
    onSuccess: () => toast.success("Limits saved"),
    onError: (err) => toast.error(err.message),
  });

  // Minutes and MiB in the inputs, seconds and bytes on the wire.
  let defaultTtlMinutes = $state(60);
  let maxTtlMinutes = $state(1440);
  let maxFileMib = $state(0);
  let quotaMib = $state(0);
  let initialized = false;
  /** The limits the server holds; the form is dirty while it differs. */
  let saved = $state<string | null>(null);
  const draft = $derived([defaultTtlMinutes, maxTtlMinutes, maxFileMib, quotaMib].map(Number).join(","));
  const dirty = $derived(saved !== null && draft !== saved);

  $effect(() => {
    if (!moduleState || initialized) return;
    defaultTtlMinutes = Math.round(moduleState.default_ttl_seconds / 60);
    maxTtlMinutes = Math.round(moduleState.max_ttl_seconds / 60);
    maxFileMib = moduleState.max_file_bytes / 1024 / 1024;
    quotaMib = moduleState.quota_bytes / 1024 / 1024;
    saved = [defaultTtlMinutes, maxTtlMinutes, maxFileMib, quotaMib].map(Number).join(",");
    initialized = true;
  });

  function save() {
    // Never post the placeholder values: 0/0 would lift every limit.
    if (saved === null) return;
    const sent = draft;
    mutation.mutate({
      default_ttl_seconds: Number(defaultTtlMinutes) * 60,
      max_ttl_seconds: Number(maxTtlMinutes) * 60,
      max_file_bytes: Number(maxFileMib) * 1024 * 1024,
      quota_bytes: Number(quotaMib) * 1024 * 1024,
    }, { onSuccess: () => { saved = sent; } });
  }

  const usedBytes = $derived(moduleState?.used_bytes ?? 0);
  const quotaBytes = $derived(moduleState?.quota_bytes ?? 0);
  const usedPercent = $derived(quotaBytes > 0 ? Math.min(100, Math.round((usedBytes / quotaBytes) * 100)) : 0);
  const meterTone = $derived(usedPercent >= 90 ? "bg-destructive" : usedPercent >= 80 ? "bg-warning" : "bg-primary");
</script>

<DraftGuard {dirty} preserveOnSamePath />
<Section
  id="transfer-limits"
  title="Limits and usage"
  description="Every upload carries a TTL. The fleet clamps it to the maximum below and reports the deadline it actually granted. The default is what the guidance recommends, not a fallback."
>
  {#if saved === null}
    <!-- Until the server's limits are known the form has nothing true to show, and saving would overwrite them. -->
    {#if loadError}
      <StateBlock state="error" message="Could not load the current limits" cause={loadError} {onRetry} />
    {:else}
      <StateBlock state="loading" rows={3} message="Loading limits" />
    {/if}
  {:else}
  <div class="space-y-1.5">
    <div class="flex items-baseline justify-between text-body-sm">
      <span class="text-muted-foreground">
        {formatMib(usedBytes)} {quotaBytes > 0 ? `of ${formatMib(quotaBytes)} in use` : "in use · unlimited quota"}
        {#if moduleState}· {moduleState.live_count} file{moduleState.live_count === 1 ? "" : "s"} held{/if}
      </span>
      {#if quotaBytes > 0}<span class="tabular-nums text-muted-foreground">{usedPercent}%</span>{/if}
    </div>
    {#if quotaBytes > 0}
      <div class="h-2 w-full overflow-hidden rounded-full bg-muted">
        <div class={`h-full rounded-full transition-all ${meterTone}`} style={`width: ${usedPercent}%`}></div>
      </div>
    {/if}
    {#if quotaBytes > 0 && usedPercent >= 80}
      <p class="text-caption text-warning-foreground">Uploads are refused once the pool is full. Delete unneeded files or raise the quota. Changing the maximum TTL affects new uploads only.</p>
    {/if}
  </div>

  <div class="mt-4 grid max-w-xl gap-3 sm:grid-cols-2">
    <div class="space-y-1">
      <Label for="transfer-default-ttl">Default TTL (minutes)</Label>
      <Input id="transfer-default-ttl" class="max-w-xs" type="number" min="1" bind:value={defaultTtlMinutes} disabled={!canManage} />
      <p class="text-caption text-muted-foreground">{formatDuration(Number(defaultTtlMinutes) * 60)}</p>
    </div>
    <div class="space-y-1">
      <Label for="transfer-max-ttl">Maximum TTL (minutes)</Label>
      <Input id="transfer-max-ttl" class="max-w-xs" type="number" min="1" max="10080" bind:value={maxTtlMinutes} disabled={!canManage} />
      <p class="text-caption text-muted-foreground">{formatDuration(Number(maxTtlMinutes) * 60)} · the ceiling every request is clamped to</p>
    </div>
    <div class="space-y-1">
      <Label for="transfer-max-file">Maximum file size (MiB)</Label>
      <Input id="transfer-max-file" class="max-w-xs" type="number" min="0" step="any" bind:value={maxFileMib} disabled={!canManage} />
      <p class="text-caption text-muted-foreground">0 means unlimited. Applies to every upload.</p>
    </div>
    <div class="space-y-1">
      <Label for="transfer-quota">Pool quota (MiB)</Label>
      <Input id="transfer-quota" class="max-w-xs" type="number" min="0" step="any" bind:value={quotaMib} disabled={!canManage} />
      <p class="text-caption text-muted-foreground">0 means unlimited. Usage includes reserved upload sizes.</p>
    </div>
  </div>

  <div class="mt-3 flex justify-end">
    <Button size="sm" onclick={save} disabled={!canManage || saved === null || mutation.isPending}>{mutation.isPending ? "Saving…" : "Save limits"}</Button>
  </div>
  {/if}
</Section>
