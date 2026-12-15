<script lang="ts">
  /**
   * What needs the operator on one plan (C1): a coordinator that is not
   * connected, with nobody assigned, and the way to assign one. Shown only while
   * the server says so; asked decisions have their own Needs-you rows.
   */
  import { Alert, AlertDescription, AlertTitle } from "#lib/components/ui/alert/index.ts";
  import { Button } from "#lib/components/ui/button/index.ts";
  import { Timestamp } from "#lib/components/page/index.ts";
  import { WarningIcon } from "#lib/verdict/tone-icons.ts";
  import type { PlanCoordinator } from "#lib/api/plans.ts";

  type Props = { coordinator: PlanCoordinator | null; canAssign: boolean; onAssign: () => void };
  let { coordinator, canAssign, onAssign }: Props = $props();
</script>

<Alert variant="warning" data-testid="plan-coordinator-lost">
  <WarningIcon class="h-4 w-4" aria-hidden="true" />
  <AlertTitle>Coordinator not connected</AlertTitle>
  <AlertDescription>
    <p>
      {#if coordinator?.session_ended}The coordinator's session ended.{:else if coordinator?.detached_at}The coordinator detached <Timestamp value={coordinator.detached_at} />.{:else}No coordinator is attached.{/if}
      Another agent can take over, or you can assign one.
    </p>
    {#if canAssign}<Button class="mt-2" variant="outline" size="sm" onclick={onAssign}>Assign coordinator</Button>{:else}<p class="mt-1">Assigning one needs plans.manage.</p>{/if}
  </AlertDescription>
</Alert>
