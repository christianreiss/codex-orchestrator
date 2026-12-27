<script lang="ts">
  /** The way to the messages before the first one shown, in the live conversation and in an archived one. */
  import { Button } from "#lib/components/ui/button/index.ts";
  /** `blocked` keeps the button in place (and its focus) while something else runs. */
  let { loading, blocked = false, failed, onload }: { loading: boolean; blocked?: boolean; failed: boolean; onload: () => void } = $props();
</script>

<div class="flex flex-col items-center gap-1 pt-4">
  <Button variant="ghost" size="sm" class="chatty-older text-muted-foreground" aria-disabled={loading || blocked} aria-busy={loading} onclick={() => { if (!loading && !blocked) onload(); }}>{loading ? "Loading older messages…" : "Load older messages"}</Button>
  <p class="text-body-sm text-destructive empty:hidden" role="status">{failed ? "Older messages did not load. Try again." : ""}</p>
</div>
