<script lang="ts">
  /** The message the next one answers, over the text in the composer. */
  import ReplyIcon from "@lucide/svelte/icons/reply";
  import XIcon from "@lucide/svelte/icons/x";
  import { firstWords } from "#lib/components/agent-messaging/messaging-words.ts";
  let { name, text = "", disabled = false, oncancel }: { name: string; text?: string; disabled?: boolean; oncancel: () => void } = $props();
</script>

<div class="flex items-center gap-2.5 rounded-2xl bg-muted py-1 pl-3 pr-1 text-body-sm">
  <ReplyIcon class="h-4 w-4 shrink-0 text-muted-foreground" aria-hidden="true" />
  <p class="min-w-0 flex-1"><span class="block font-medium">Replying to {name}</span><span class="block truncate text-muted-foreground">{firstWords(text)}</span></p>
  <button type="button" class="grid h-8 w-8 shrink-0 place-items-center rounded-full text-muted-foreground outline-hidden transition-colors hover:bg-secondary hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-60 pointer-coarse:h-11 pointer-coarse:w-11" aria-label="Cancel reply" title="Cancel reply" {disabled} onclick={oncancel}><XIcon class="h-4 w-4" aria-hidden="true" /></button>
</div>
