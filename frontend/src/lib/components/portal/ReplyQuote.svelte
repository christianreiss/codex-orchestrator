<script lang="ts">
  /** The message this one answers, in two lines; pressing it goes there. `label` and `missing` name a quoted question instead of a reply. */
  import { firstWords } from "#lib/components/agent-messaging/messaging-words.ts";

  let { name, text, onjump, label, missing }: { name?: string; text?: string; onjump?: () => void; label?: string; missing?: string } = $props();
  const box = "mb-2 block w-full min-w-0 rounded-lg bg-foreground/[0.045] px-3 py-1.5 text-left text-body-sm text-muted-foreground dark:bg-foreground/[0.07]";
</script>
{#if onjump}<button type="button" class="{box} min-h-11 outline-hidden transition-colors hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring" onclick={onjump}>
    <span class="block font-medium text-foreground">{label ?? `Reply to ${name}`}</span><span class="line-clamp-2 break-words">{firstWords(text ?? "", 400)}</span>
  </button>
{:else}<p class={box}>{missing ?? "Reply to an earlier message · Load earlier history to see the original."}</p>{/if}
