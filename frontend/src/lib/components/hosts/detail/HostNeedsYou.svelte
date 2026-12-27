<script lang="ts">
  /** The calls to action of this host, each with the button that does it: a waiting access request, or the install command (C1). */
  import { Notice } from "#lib/components/page/index.ts";
  import { Button } from "#lib/components/ui/button/index.ts";
  import { readOnlyReason, type Capability } from "#lib/auth/capabilities.ts";
  import { authStore } from "#lib/stores/auth.ts";
  import type { AttentionItem } from "../hostAttention";

  let { items, onInstall }: { items: AttentionItem[]; onInstall: () => void } = $props();

  // The button needs what its action needs; without it the notice stays as information with the reason.
  const needs = (item: AttentionItem): Capability => (item.fix === "install" ? "hosts.manage" : "hosts.activate_insecure");
  const allowed = (item: AttentionItem): boolean => $authStore.can(needs(item));
  function fix(item: AttentionItem): void {
    if (item.fix === "install") onInstall();
    else window.dispatchEvent(new CustomEvent("codex:open-insecure-approvals"));
  }
</script>

{#each items as item (item.id)}
  <Notice tone="warning" title={item.text} testId="host-needs-you">
    {#snippet action()}<Button size="sm" title={allowed(item) ? item.hint : readOnlyReason(needs(item))} disabled={!allowed(item)} onclick={() => fix(item)}>{item.action}</Button>{/snippet}
  </Notice>
{/each}
