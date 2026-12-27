<script lang="ts">
  /** Where a draft stands, in one line beside its Save button. A failed save keeps the draft and says so. */
  import { ApiError } from "#lib/api/client.ts";
  import Check from "@lucide/svelte/icons/check";
  import LoaderCircle from "@lucide/svelte/icons/loader-circle";
  let { pending = false, error = null, dirty = false, saved = false, savedLabel = "Saved" }: {
    pending?: boolean; error?: unknown; dirty?: boolean; saved?: boolean;
    /** Names what was stored where two forms stand together. */
    savedLabel?: string;
  } = $props();
</script>
{#if error}
  <div role="alert" class="rounded-lg bg-destructive-muted px-4 py-3 text-body text-destructive-muted-foreground">
    <p class="font-medium">{error instanceof Error ? error.message : "The change could not be saved."}</p>
    <p class="text-body-sm">{error instanceof ApiError && error.status >= 400 && error.status < 500
      ? "Your draft is still here. Correct it, then save again."
      : "Save not confirmed. Your draft is still here; check the current value before you try again."}</p>
  </div>
{:else}
  <p role="status" class="flex items-center gap-1.5 text-body-sm text-muted-foreground empty:hidden">{#if pending}<LoaderCircle class="h-3.5 w-3.5 animate-spin" aria-hidden="true" />Saving…{:else if dirty}Unsaved changes{:else if saved}<Check class="h-3.5 w-3.5 text-success" aria-hidden="true" />{savedLabel}{/if}</p>
{/if}
