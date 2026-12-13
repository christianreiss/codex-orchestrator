<script lang="ts">
  /** "New report" as a dialog: the five essentials up front, the rest under "More detail". */
  import { createMutation, useQueryClient } from "@tanstack/svelte-query";
  import { Input } from "#lib/components/ui/input/index.ts";
  import { Textarea } from "#lib/components/ui/textarea/index.ts";
  import { toast } from "svelte-sonner";
  import * as Dialog from "#lib/components/ui/dialog/index.ts";
  import { Button } from "#lib/components/ui/button/index.ts";
  import { FormField } from "#lib/components/ui/form-field/index.ts";
  import { feedbackApi, feedbackKeys, feedbackPriorities, feedbackTypes, type FeedbackPriority, type FeedbackType } from "#lib/api/feedback.ts";
  import { SimpleSelect } from "#lib/components/ui/select/index.ts";
  import { sentence } from "./report-model";

  type Props = { open: boolean; disabled?: boolean; onCreated: (id: string) => void };
  let { open = $bindable(), disabled = false, onCreated }: Props = $props();

  const qc = useQueryClient();
  let title = $state("");
  let description = $state("");
  let type = $state<FeedbackType>("bug");
  let priority = $state<FeedbackPriority>("normal");
  let component = $state("other");
  let reproduction = $state("");
  let expected = $state("");
  let actual = $state("");
  let versions = $state("");
  let probeEndpoint = $state('');
  let probePointer = $state('/ok');
  let probeExpected = $state('true');
  let probeError = $state('');
  // The same draft keeps the same request id, so a retry after a dropped connection is replayed, not duplicated.
  let identity: { digest: string; id: string } | null = null;

  const submitMutation = createMutation(() => ({
    mutationFn: feedbackApi.submit,
    onSuccess: ({ feedback }) => {
      title = ""; description = ""; reproduction = ""; expected = ""; actual = ""; versions = ""; identity = null;
      probeEndpoint = ''; probeError = '';
      open = false;
      void qc.invalidateQueries({ queryKey: feedbackKeys.all });
      toast.success("Report submitted");
      onCreated(feedback.id);
    },
    onError: (e: Error) => toast.error(e.message),
  }));

  function submit() {
    let retest: import('#lib/api/feedback.ts').FeedbackProbe | undefined;
    probeError = '';
    if (probeEndpoint) {
      try {
        const value = JSON.parse(probeExpected);
        if (typeof value === 'object' && value !== null) throw new Error('Use a string, number, boolean or null');
        retest = { endpoint: probeEndpoint as 'health' | 'versions', pointer: probePointer, equals: value };
      } catch { probeError = 'Expected value must be a JSON string, number, boolean or null.'; return; }
    }
    const report = {
      type, title, description, component, priority,
      ...(reproduction.trim() ? { reproduction } : {}),
      ...(expected.trim() ? { expected } : {}),
      ...(actual.trim() ? { actual } : {}),
      ...(versions.trim() ? { versions } : {}),
      ...(retest ? { retest } : {}),
    };
    const digest = JSON.stringify(report);
    if (!identity || identity.digest !== digest) identity = { digest, id: crypto.randomUUID() };
    submitMutation.mutate({ ...report, client_request_id: identity.id });
  }
</script>

<Dialog.Root bind:open>
  <Dialog.Content size="lg" class="max-h-[90vh] overflow-y-auto">
    <form class="grid gap-3" onsubmit={(e) => { e.preventDefault(); submit(); }}>
      <Dialog.Header>
        <Dialog.Title>New report</Dialog.Title>
        <Dialog.Description>Describe a bug, a missing feature or an improvement for the orchestrator.</Dialog.Description>
      </Dialog.Header>
      <FormField id="nr-title" label="Title"><Input id="nr-title" bind:value={title} required maxlength={255} /></FormField>
      <div class="grid gap-3 sm:grid-cols-3">
        <FormField id="nr-type" label="Type">
          <SimpleSelect id="nr-type" class="w-full" value={type} onValueChange={(value) => (type = value as FeedbackType)} options={feedbackTypes.map((value) => ({ value, label: sentence(value) }))} />
        </FormField>
        <FormField id="nr-priority" label="Priority">
          <SimpleSelect id="nr-priority" class="w-full" value={priority} onValueChange={(value) => (priority = value as FeedbackPriority)} options={feedbackPriorities.map((value) => ({ value, label: sentence(value) }))} />
        </FormField>
        <FormField id="nr-component" label="Component">
          <Input id="nr-component" bind:value={component} required maxlength={100} placeholder="MCP, wrapper, WebUI…" />
        </FormField>
      </div>
      <FormField id="nr-description" label="Description">
        <Textarea id="nr-description" bind:value={description} required maxlength={32000} rows={4} />
      </FormField>
      <details class="rounded-md border">
        <summary class="cursor-pointer select-none px-3 py-2 text-body-sm font-medium">More detail (optional)</summary>
        <div class="grid gap-3 border-t p-3">
          <FormField id="nr-repro" label="Reproduction steps"><Textarea id="nr-repro" bind:value={reproduction} maxlength={32000} rows={3} /></FormField>
          <div class="grid gap-3 sm:grid-cols-2">
            <FormField id="nr-expected" label="Expected behavior"><Textarea id="nr-expected" bind:value={expected} maxlength={32000} /></FormField>
            <FormField id="nr-actual" label="Actual behavior"><Textarea id="nr-actual" bind:value={actual} maxlength={32000} /></FormField>
          </div>
          <FormField id="nr-versions" label="Versions"><Input id="nr-versions" bind:value={versions} maxlength={1000} /></FormField>
          <FormField id="nr-probe" label="Automatic API retest" hint="The server checks this read-only assertion. Other reproduction steps remain in the report.">
            <SimpleSelect id="nr-probe" class="w-full" bind:value={probeEndpoint} aria-describedby="nr-probe-hint" options={[{ value: "", label: "No supported API assertion" }, { value: "health", label: "GET /healthz" }, { value: "versions", label: "GET /versions" }]} />
          </FormField>
          {#if probeEndpoint}
            <FormField id="nr-pointer" label="Response JSON pointer"><Input id="nr-pointer" bind:value={probePointer} maxlength={300} placeholder="/ok" /></FormField>
            <FormField id="nr-probe-expected" label="Expected JSON value"><Input id="nr-probe-expected" bind:value={probeExpected} maxlength={1000} placeholder="true" /></FormField>
          {/if}
          {#if probeError}<p role="alert" class="text-body-sm text-destructive">{probeError}</p>{/if}
        </div>
      </details>
      <Dialog.Footer>
        <Button type="button" variant="outline" onclick={() => (open = false)}>Cancel</Button>
        <Button type="submit" disabled={submitMutation.isPending || disabled}>Submit report</Button>
      </Dialog.Footer>
    </form>
  </Dialog.Content>
</Dialog.Root>
