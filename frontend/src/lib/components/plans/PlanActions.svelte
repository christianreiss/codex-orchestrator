<script lang="ts">
  /** Ending a plan, in the header's More menu: cancel it, close it at once, or put a finished one away. Each names the plan and what it means. */
  import { useQueryClient } from "@tanstack/svelte-query";
  import Archive from "@lucide/svelte/icons/archive";
  import CircleSlash from "@lucide/svelte/icons/circle-slash";
  import Ellipsis from "@lucide/svelte/icons/ellipsis";
  import OctagonX from "@lucide/svelte/icons/octagon-x";
  import { plansApi, type PlanDetail } from "#lib/api/plans.ts";
  import { newRequestId } from "#lib/components/board/board-model.ts";
  import { Button } from "#lib/components/ui/button/index.ts";
  import ConfirmDialog from "#lib/components/ui/confirm-dialog.svelte";
  import * as DropdownMenu from "#lib/components/ui/dropdown-menu/index.ts";
  import { FormField } from "#lib/components/ui/form-field/index.ts";
  import { Textarea } from "#lib/components/ui/textarea/index.ts";
  import { planWrite, refusal } from "./plans-actions.ts";

  let { plan }: { plan: PlanDetail["plan"] } = $props();
  const client = useQueryClient();
  const live = $derived(plan.state !== "completed");
  type Close = "cancel" | "force" | "archive";
  const COPY: Record<Close, { verb: string; description: string }> = {
    cancel: { verb: "Cancel", description: "No new work starts. It closes once everything it created is cleaned up." },
    force: { verb: "Force close", description: "It closes now. What it created and has not cleaned up stays on the machines, recorded as left behind." },
    archive: { verb: "Archive", description: "It leaves the list. Nothing is deleted." },
  };
  let kind = $state<Close>("cancel");
  let open = $state(false);
  let reason = $state("");
  let requestId: string | null = null;
  let busy = $state(false);
  let error = $state<string | null>(null);
  function ask(next: Close): void {
    kind = next;
    reason = "";
    requestId = null;
    error = null;
    open = true;
  }
  async function confirm(): Promise<void> {
    if (busy) return;
    requestId ??= newRequestId();
    const body = { request_id: requestId, reason: reason.trim() };
    busy = true;
    error = null;
    const result = await planWrite(() => (kind === "cancel" ? plansApi.cancel(plan.id, body) : kind === "force" ? plansApi.forceClose(plan.id, { ...body, confirm_slug: plan.slug }) : plansApi.archive(plan.id, { request_id: body.request_id })));
    busy = false;
    if (!result.ok) { error = refusal(result); return; }
    open = false;
    await Promise.all([["plan"], ["plans"]].map((queryKey) => client.invalidateQueries({ queryKey })));
  }
</script>

{#if live || !plan.archived_at}
  <DropdownMenu.Root>
    <DropdownMenu.Trigger>{#snippet child({ props })}<Button {...props} variant="outline" size="icon" class="pointer-coarse:h-11 pointer-coarse:w-11" aria-label="More actions for this plan" title="More"><Ellipsis class="h-4 w-4" aria-hidden="true" /></Button>{/snippet}</DropdownMenu.Trigger>
    <DropdownMenu.Content align="end" class="w-52">
      {#if live}
        {#if plan.state !== "closing"}<DropdownMenu.Item onSelect={() => ask("cancel")}><CircleSlash />Cancel plan…</DropdownMenu.Item><DropdownMenu.Separator />{/if}
        <DropdownMenu.Item class="text-destructive [&>svg:first-child]:text-destructive" onSelect={() => ask("force")}><OctagonX />Force close…</DropdownMenu.Item>
      {:else}<DropdownMenu.Item onSelect={() => ask("archive")}><Archive />Archive plan…</DropdownMenu.Item>{/if}
    </DropdownMenu.Content>
  </DropdownMenu.Root>
{/if}

<ConfirmDialog
  bind:open
  title={`${COPY[kind].verb} “${plan.title}”`}
  description={COPY[kind].description}
  confirmLabel={`${COPY[kind].verb} plan`}
  cancelLabel={kind === "archive" ? "Cancel" : "Keep it open"}
  destructive={kind === "force"}
  requireText={kind === "force" ? plan.slug : null}
  requireTextLabel="Type the plan's slug to confirm"
  {busy}
  {error}
  confirmDisabled={kind !== "archive" && !reason.trim()}
  size="md"
  onConfirm={confirm}
>
  {#if kind !== "archive"}
    <FormField id="plan-close-reason" label="Reason" required>
      {#snippet children(control)}<Textarea id="plan-close-reason" bind:value={reason} rows={3} maxlength={2000} aria-describedby={control.describedBy} />{/snippet}
    </FormField>
  {/if}
</ConfirmDialog>
