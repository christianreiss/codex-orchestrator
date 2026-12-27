<script lang="ts">
  /** The stored Claude default is a Mythos model while no CVP-verified Claude account is on: hosts get another model until somebody changes that. */
  import { resolve } from "$app/paths";
  import { gatedFallbackText } from "#lib/components/ui/model-select/policy.ts";
  import { CLAUDE_MODEL_OPTIONS } from "#lib/constants/models.ts";

  let { fallback }: { fallback: { stored: string; rendered: string } | null | undefined } = $props();
  const name = (id: string) => CLAUDE_MODEL_OPTIONS.find((option) => option.value === id)?.label ?? id;
</script>

{#if fallback}
  <p class="text-body-sm text-warning" role="status" data-testid="gated-fallback">
    {gatedFallbackText(fallback, name)} <a class="rounded-sm font-medium underline underline-offset-2 outline-hidden focus-visible:ring-2 focus-visible:ring-ring" href={resolve("accounts?engine=claude")}>Open Accounts</a>
  </p>
{/if}
