<script lang="ts">
  /**
   * The stored Claude default is a Mythos model while no CVP-verified Claude account is enabled: hosts get
   * the fallback model instead, and the operator sees why (a state in words, tone only supports it, VIS-4).
   */
  import { resolve } from "$app/paths";
  import { Alert } from "#lib/components/ui/alert/index.ts";
  import { gatedFallbackText } from "#lib/components/ui/model-select/policy.ts";
  import { CLAUDE_MODEL_OPTIONS } from "#lib/constants/models.ts";

  let { fallback }: { fallback: { stored: string; rendered: string } | null | undefined } = $props();
  const name = (id: string) => CLAUDE_MODEL_OPTIONS.find((option) => option.value === id)?.label ?? id;
</script>

{#if fallback}
  <Alert variant="warning" role="status" data-testid="gated-fallback">
    <p class="text-body-sm">{gatedFallbackText(fallback, name)} <a class="text-primary underline-offset-2 hover:underline" href={resolve("accounts?engine=claude")}>Open Accounts</a></p>
  </Alert>
{/if}
