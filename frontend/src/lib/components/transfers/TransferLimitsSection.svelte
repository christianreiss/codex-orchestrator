<script lang="ts">
  /** What bounds the pool: how long a file may stay and how much fits. Every value in words, its editor on demand. */
  import { formatDuration, type TransferState } from "#lib/api/transfers.ts";
  import { SettingsGroup } from "#lib/components/page/index.ts";
  import LimitRow from "./LimitRow.svelte";
  import { sizeWords, SIZE_UNITS, TIME_UNITS } from "./transfer-words";

  type Props = {
    // Named `moduleState`, not `state`: a local called `state` shadows the `$state` rune.
    moduleState: TransferState | undefined;
    canManage: boolean;
    /** The state could not be read: there are no limits to show or to save over. */
    loadError?: unknown;
    onRetry?: () => void;
  };
  let { moduleState, canManage, loadError = null, onRetry }: Props = $props();

  const WEEK = 7 * 86_400;
  const limit = (bytes: number) => (bytes === 0 ? "No limit" : sizeWords(bytes));
  const disabled = $derived(!canManage || !!loadError);
</script>

<SettingsGroup
  id="transfer-limits" title="Limits" rows={4}
  loading={!moduleState && "Loading limits"}
  failed={!moduleState && loadError ? { message: "Could not load the current limits", cause: loadError, onRetry, retryLabel: "Retry limits" } : null}
>
  {#if moduleState}
    {@const { default_ttl_seconds: usual, max_ttl_seconds: longest, max_file_bytes: file, quota_bytes: pool } = moduleState}
    <LimitRow
      name="default_ttl_seconds" label="Usual time" description="What agents are told to ask for" field="Files stay" stored={usual} units={TIME_UNITS} words={formatDuration} {disabled}
      hint={`Up to ${formatDuration(longest)}, the longest time`}
      problem={(value) => (value < 60 ? "At least 1 minute." : value > longest ? `Longer than the longest time (${formatDuration(longest)}).` : null)}
    />
    <LimitRow
      name="max_ttl_seconds" label="Longest time" description="A longer request is shortened to this" field="Files stay at most" stored={longest} units={TIME_UNITS} words={formatDuration} {disabled}
      hint="Up to 7 days. Files that are already here keep their time."
      problem={(value) => (value > WEEK ? "At most 7 days." : value < usual ? `Shorter than the usual time (${formatDuration(usual)}).` : null)}
    />
    <LimitRow
      name="max_file_bytes" label="Largest file" description="Applies to every upload" field="At most" stored={file} units={SIZE_UNITS} words={limit} {disabled}
      hint="0 means no limit."
      problem={(value) => (pool > 0 && value > pool ? `Larger than the pool (${sizeWords(pool)}).` : null)}
    />
    <LimitRow
      name="quota_bytes" label="Pool size" description="A full pool refuses uploads" field="Holds at most" stored={pool} units={SIZE_UNITS} words={limit} {disabled}
      hint="0 means no limit. Running uploads count with their full size."
      problem={(value) => (value > 0 && file > value ? `Smaller than the largest file (${sizeWords(file)}).` : null)}
    />
  {/if}
</SettingsGroup>
