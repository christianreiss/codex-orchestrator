<script lang="ts">
  /** "Read only. Changing this needs <capability>." under a section whose controls are disabled for this role. */
  import { readOnlyReason, type Capability } from "#lib/auth/capabilities.ts";

  let { capability }: { capability: Capability } = $props();
</script>

<p class="text-body-sm text-muted-foreground" data-testid="read-only-note">{readOnlyReason(capability)}</p>
