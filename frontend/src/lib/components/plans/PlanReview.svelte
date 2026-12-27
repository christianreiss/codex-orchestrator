<script lang="ts" module>
  export type Verdict = "accept" | "reject" | "decline";
</script>
<script lang="ts">
  /**
   * Accept, reject or decline a step, always with a reason, as it stood when the dialog opened. A lost answer
   * repeats the same request; a refusal keeps the text.
   */
  import { untrack } from "svelte";
  import { useQueryClient } from "@tanstack/svelte-query";
  import { plansApi, type PlanStep } from "#lib/api/plans.ts";
  import { newRequestId } from "#lib/components/board/board-model.ts";
  import ConfirmDialog from "#lib/components/ui/confirm-dialog.svelte";
  import { FormField } from "#lib/components/ui/form-field/index.ts";
  import { Textarea } from "#lib/components/ui/textarea/index.ts";
  import { planWrite, refusal } from "./plans-actions.ts";

  let { planId, step, asked = $bindable() }: { planId: string; step: PlanStep; asked: Verdict | null } = $props();
  const client = useQueryClient();
  const COPY: Record<Verdict, { verb: string; label: string; description: string }> = {
    accept: { verb: "Accept", label: "Evidence", description: "Records that you reviewed it. Steps that wait for it can start." },
    reject: { verb: "Reject", label: "What is wrong", description: "The step goes back to the agent with your reason." },
    decline: { verb: "Decline", label: "Reason", description: "Ends the step for good. Steps that depend on it stay blocked." },
  };
  const id = $props.id();
  // The words stay while the dialog fades out.
  let shown = $state<Verdict>("accept");
  let text = $state("");
  let revision = 0;
  let requestId: string | null = null;
  let busy = $state(false);
  let error = $state<string | null>(null);
  $effect(() => {
    if (!asked) return;
    shown = asked;
    text = "";
    revision = untrack(() => step.revision);
    requestId = null;
    error = null;
  });

  async function submit(): Promise<void> {
    if (!text.trim() || busy) return;
    requestId ??= newRequestId();
    const body = { request_id: requestId, expected_revision: revision };
    busy = true;
    error = null;
    const result = await planWrite(() => (shown === "decline" ? plansApi.decline(planId, step.step_key, { ...body, reason: text.trim() }) : plansApi.review(planId, step.step_key, { ...body, verdict: shown, evidence: text.trim() })));
    const stale = !result.ok && result.code === "plan_revision_conflict";
    busy = stale;
    if (result.ok) asked = null;
    else error = refusal(result);
    if (result.ok || stale) await Promise.all([client.invalidateQueries({ queryKey: ["plan"] }), client.invalidateQueries({ queryKey: ["plans"] })]);
    if (!stale) return;
    // The page shows the step as it is now: the next try is a new request about that.
    revision = step.revision;
    requestId = null;
    busy = false;
  }
</script>

<ConfirmDialog
  open={asked !== null}
  title={`${COPY[shown].verb} “${step.title}”`}
  description={COPY[shown].description}
  confirmLabel={`${COPY[shown].verb} step`}
  destructive={shown === "decline"}
  {busy}
  {error}
  confirmDisabled={!text.trim()}
  size="md"
  onConfirm={submit}
  onClose={() => (asked = null)}
>
  <FormField id="{id}-reason" label={COPY[shown].label} required>
    {#snippet children(control)}<Textarea id="{id}-reason" bind:value={text} rows={4} maxlength={4000} aria-describedby={control.describedBy} />{/snippet}
  </FormField>
</ConfirmDialog>
