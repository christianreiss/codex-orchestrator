<script lang="ts">
  import { WarningIcon } from "#lib/verdict/tone-icons.ts";
  /**
   * "Needs attention": the calls to action for this host, each with the button named for what it
   * does (C1: a waiting access request, or the install command for a never-contacted host). The
   * first block under the status strip; the page states the same list in its verdict sentence.
   */
  import { Section } from "#lib/components/page/index.ts";
  import { Button } from "#lib/components/ui/button/index.ts";
  import { authStore } from "#lib/stores/auth.ts";
  import { readOnlyReason, type Capability } from "#lib/auth/capabilities.ts";
  import type { AttentionItem } from "../hostAttention";

  /** `items` come from the page, which states the same list in its verdict sentence. */
  type Props = { items: AttentionItem[]; onInstall: () => void };
  let { items, onInstall }: Props = $props();

  // The button needs what its action needs; without it the item stays as information with the reason.
  const needs = (item: AttentionItem): Capability => (item.fix === "install" ? "hosts.manage" : "hosts.activate_insecure");
  const allowed = (item: AttentionItem): boolean => $authStore.can(needs(item));

  function fix(item: AttentionItem): void {
    if (item.fix === "install") onInstall();
    else window.dispatchEvent(new CustomEvent("codex:open-insecure-approvals"));
  }
</script>

<Section title="Needs attention">
  {#if items.length === 0}
    <!-- Plain muted text, no glyph: an empty list is no result to celebrate (C1). -->
    <p class="text-body text-muted-foreground" data-testid="host-attention-empty">Nothing needs attention.</p>
  {:else}
    <ul class="divide-y rounded-md border" aria-label="Needs attention on this host">
      {#each items as item (item.id)}
        <li class="flex flex-wrap items-center gap-x-3 gap-y-1 px-3 py-2.5">
          <WarningIcon class="h-4 w-4 shrink-0 text-warning" />
          <!-- One sentence and one button: the button's own name says what it does (C-7). -->
          <p class="min-w-0 flex-1 text-body">{item.text}</p>
          <Button size="sm" class="pointer-coarse:min-h-11" aria-label={`${item.action}: ${item.text}`} title={allowed(item) ? item.hint : readOnlyReason(needs(item))} disabled={!allowed(item)} onclick={() => fix(item)}>{item.action}</Button>
        </li>
      {/each}
    </ul>
  {/if}
</Section>
