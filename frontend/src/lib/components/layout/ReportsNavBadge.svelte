<script lang="ts">
  /**
   * The Feedback entry's counts, from one summary. Reports that wait for the operator's decision
   * (`blocked`) are a call to action, only for a role that can decide (`feedback.manage`, operator
   * decisions D-8 and D-15). Reports nobody has claimed yet are picked up by the feedback sweep, so
   * they are a plain number (D-R5). Kept current by the `feedback.changed` invalidation.
   */
  import { createQuery } from "@tanstack/svelte-query";
  import { feedbackApi, feedbackKeys } from "#lib/api/feedback.ts";
  import { authStore } from "#lib/stores/auth.ts";
  import NavCount from "./NavCount.svelte";

  const canRead = $derived($authStore.can("feedback.read"));
  const summary = createQuery(() => ({ queryKey: [...feedbackKeys.summary], queryFn: () => feedbackApi.summary(), enabled: canRead }));
  const blocked = $derived(canRead && $authStore.can("feedback.manage") ? (summary.data?.blocked ?? 0) : 0);
  const open = $derived(canRead ? (summary.data?.open ?? 0) : 0);
</script>

{#if blocked > 0}
  <NavCount count={blocked} testId="reports" label={blocked === 1 ? "1 report needs a decision" : `${blocked} reports need a decision`} />
{:else}
  <NavCount count={open} quiet testId="reports" label={`${open} ${open === 1 ? "report" : "reports"} open`} />
{/if}
