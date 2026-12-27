<script lang="ts">
  /** How much an app key is used and how long it lasts: the same for who may change it and for who may only look. */
  import type { Snippet } from "svelte";
  import { Fact, Facts, Timestamp } from "#lib/components/page/index.ts";
  import type { AdminApiKey } from "#lib/api/types.ts";

  let { record, children, class: className }: { record: AdminApiKey; /** Facts before these. */ children?: Snippet; class?: string } = $props();
  const expired = $derived(Boolean(record.expires_at) && Date.parse(record.expires_at!) < Date.now());
</script>

<Facts class={className}>
  {@render children?.()}
  <Fact label="Last used">{#if record.last_used_at}<Timestamp value={record.last_used_at} />{:else}Never{/if}</Fact>
  <Fact label="Requests" value={record.use_count.toLocaleString("en-US")} />
  <Fact label={expired ? "Expired" : "Expires"}>{#if record.expires_at}<Timestamp value={record.expires_at} />{:else}Never{/if}</Fact>
</Facts>
