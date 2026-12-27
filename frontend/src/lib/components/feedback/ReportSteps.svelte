<script lang="ts">
  /**
   * What to do with a report: the likely step as a button, the rarer ones in a menu. A step opens its few
   * fields right there. Updates are versioned: when somebody else changed the report meanwhile, the draft
   * stays and "Load current version" goes on from the new state.
   */
  import { createMutation, useQueryClient } from "@tanstack/svelte-query";
  import { tick } from "svelte";
  import { slide } from "svelte/transition";
  import { toast } from "svelte-sonner";
  import Ellipsis from "@lucide/svelte/icons/ellipsis";
  import { Button } from "#lib/components/ui/button/index.ts";
  import ConfirmDialog from "#lib/components/ui/confirm-dialog.svelte";
  import * as DropdownMenu from "#lib/components/ui/dropdown-menu/index.ts";
  import { FormField } from "#lib/components/ui/form-field/index.ts";
  import { Input } from "#lib/components/ui/input/index.ts";
  import { SimpleSelect } from "#lib/components/ui/select/index.ts";
  import { Textarea } from "#lib/components/ui/textarea/index.ts";
  import { feedbackApi, feedbackKeys, feedbackPriorities, feedbackTypes, type FeedbackItem, type FeedbackPriority, type FeedbackType } from "#lib/api/feedback.ts";
  import { focusInvalid } from "#lib/utils/first-focus.ts";
  import { motionMs } from "#lib/utils/motion.ts";
  import { sentence } from "./report-model";

  type Step = "resolve" | "note" | "block" | "dismiss" | "duplicate" | "edit" | "deploy" | "release";
  type Props = { item: FeedbackItem; onDeleted: () => void; dirty?: boolean };
  let { item, onDeleted, dirty = $bindable(false) }: Props = $props();

  const qc = useQueryClient();
  const refresh = () => qc.invalidateQueries({ queryKey: feedbackKeys.all });
  const EMPTY = { note: "", reason: "", resolution: "", fixRef: "", verification: "", duplicateOf: "", deployment: "deployed", deploymentRef: "" };
  let step = $state<Step | null>(null);
  let draft = $state({ ...EMPTY });
  /** What the fields of this step held when it opened. */
  let start = $state.raw({ ...EMPTY });
  let edited = $state<{ title: string; type: FeedbackType; priority: FeedbackPriority; component: string }>({ title: "", type: "bug", priority: "normal", component: "" });
  /** The version this draft was made against. */
  // svelte-ignore state_referenced_locally
  let read = $state.raw(item);
  let panel = $state<HTMLElement | null>(null);
  let confirmDelete = $state(false);

  const facts = (from: FeedbackItem) => ({ title: from.title, type: from.type, priority: from.priority, component: from.component });
  function load(from: FeedbackItem) { read = from; edited = facts(from); }
  /** An error belongs to the step that caused it. */
  function forgetFailure() { updateMutation.reset(); releaseMutation.reset(); }
  function close() { step = null; asked = false; draft = { ...EMPTY }; forgetFailure(); load(item); }
  $effect(() => { if (item.id !== read.id) close(); else if (step === null) load(item); });
  const stale = $derived(step !== null && item.version !== read.version);
  const changedFacts = $derived(Object.fromEntries(Object.entries(edited).filter(([key, value]) => value !== read[key as keyof typeof edited])));
  $effect(() => { dirty = step !== null && (step === "edit" ? Object.keys(changedFacts).length > 0 : Object.entries(draft).some(([key, value]) => key !== "deployment" && value.trim() !== start[key as keyof typeof start])); });

  /** What this step cannot be saved without, in words; said at the field once somebody tried (INT-2). */
  let asked = $state(false);
  let form = $state<HTMLFormElement | null>(null);
  const missing = $derived.by((): Record<string, string> => {
    const need = (...fields: [key: string, value: string, words: string][]) => Object.fromEntries(fields.filter(([, value]) => !value.trim()).map(([key, , words]) => [key, words]));
    switch (step) {
      case "resolve": return need(["resolution", draft.resolution, "Say what fixes it."], ["fixRef", draft.fixRef, "Name the commit or pull request."], ["verification", draft.verification, "Say how it was checked."]);
      case "note": return need(["note", draft.note, "Write the note first."]);
      case "block": return need(["reason", draft.reason, "Say what has to be decided."]);
      case "dismiss":
      case "release": return need(["reason", draft.reason, "Give a reason."]);
      case "duplicate": return need(["duplicateOf", draft.duplicateOf, "Enter the ID of the first report."]);
      case "deploy": return draft.deployment === "deployed" && !read.deployment_ref ? need(["deploymentRef", draft.deploymentRef, "Name the release or commit."]) : {};
      case "edit": return need(["title", edited.title, "Give it a title."], ["component", edited.component, "Name the component."]);
      default: return {};
    }
  });
  const wrong = (key: string) => (asked ? missing[key] : undefined);

  const closed = $derived(["resolved", "dismissed", "duplicate"].includes(item.status));
  const TITLES: Record<Step, string> = { resolve: "Resolve", note: "Add note", block: "Ask for a decision", dismiss: "Dismiss", duplicate: "Mark as duplicate", edit: "Edit", deploy: "Record deployment", release: "End the agent's claim" };
  const correcting = $derived(item.status === "resolved");
  const titleOf = (of: Step) => (of === "resolve" && correcting ? "Correct the outcome" : TITLES[of]);
  const SAVE: Record<Step, string> = { resolve: "Mark as resolved", note: "Save note", block: "Ask for a decision", dismiss: "Dismiss report", duplicate: "Mark as duplicate", edit: "Save changes", deploy: "Save deployment", release: "End claim" };
  // The likeliest step first; a resolved report waits for its deployment.
  const primary = $derived<Step | null>(!closed ? "resolve" : item.status === "resolved" && item.deployment !== "deployed" ? "deploy" : null);
  const more = $derived<Step[]>([
    ...(item.claim_owner ? (["release"] as const) : []),
    ...(!closed && item.status !== "blocked" ? (["block"] as const) : []),
    ...(!closed ? (["dismiss", "duplicate"] as const) : []),
    // Reopening for it would forget the deployment too.
    ...(correcting ? (["resolve"] as const) : []),
    "edit", ...(primary === "deploy" ? [] : (["deploy"] as const)),
  ]);
  async function open(next: Step) {
    load(item); step = next; asked = false; forgetFailure();
    const known = next === "resolve" && correcting ? item.result : null;
    start = { ...EMPTY, resolution: known?.resolution ?? "", fixRef: known?.fix_ref ?? "", verification: known?.verification ?? "" };
    draft = { ...start };
    await tick();
    panel?.querySelector<HTMLElement>("input, textarea, [role=combobox]")?.focus();
  }

  const updateMutation = createMutation(() => ({
    mutationFn: ({ id, body }: { id: string; body: Record<string, unknown> }) => feedbackApi.update(id, body),
    onSuccess: ({ feedback }) => { step = null; draft = { ...EMPTY }; load(feedback); void refresh(); },
    onError: () => void refresh(),
  }));
  const releaseMutation = createMutation(() => ({
    mutationFn: ({ id, reason }: { id: string; reason: string }) => feedbackApi.forceRelease(id, reason),
    onSuccess: ({ feedback }) => { step = null; draft = { ...EMPTY }; load(feedback); void refresh(); },
  }));
  const deleteMutation = createMutation(() => ({
    mutationFn: (id: string) => feedbackApi.remove(id),
    onSuccess: ({ deleted, cascaded_duplicates }) => {
      confirmDelete = false;
      void refresh();
      toast.success(cascaded_duplicates ? `Deleted ${deleted} reports, ${cascaded_duplicates} of them duplicates` : "Report deleted");
      onDeleted();
    },
    onError: () => void refresh(),
  }));
  const busy = $derived(updateMutation.isPending || releaseMutation.isPending);
  const failure = $derived(step === "release" ? releaseMutation.error : updateMutation.error);

  function send(change: Record<string, unknown>) { updateMutation.mutate({ id: item.id, body: { expected_version: read.version, ...change } }); }
  function save() {
    if (stale || busy) return;
    asked = true;
    if (Object.keys(missing).length) return void focusInvalid(form);
    switch (step) {
      case "resolve": return send({ status: "resolved", resolution: draft.resolution, fix_ref: draft.fixRef, verification: draft.verification });
      case "note": return send({ note: draft.note });
      case "block": return send({ status: "blocked", reason: draft.reason });
      case "dismiss": return send({ status: "dismissed", reason: draft.reason });
      case "duplicate": return send({ status: "duplicate", duplicate_of: draft.duplicateOf });
      case "deploy": return send({ deployment: draft.deployment, ...(draft.deploymentRef.trim() ? { deployment_ref: draft.deploymentRef } : {}) });
      case "edit": return Object.keys(changedFacts).length ? send(changedFacts) : close();
      case "release": return releaseMutation.mutate({ id: item.id, reason: draft.reason });
    }
  }
</script>

<div bind:this={panel} class="sticky bottom-0 z-10 -mx-1 mt-auto border-t bg-popover px-1 pt-4">
  {#if step}
    <form bind:this={form} class="space-y-4" novalidate aria-label={titleOf(step)} transition:slide={{ duration: motionMs(180) }} onsubmit={(event) => { event.preventDefault(); save(); }}>
      {#if stale}
        <div role="alert" class="flex flex-wrap items-center gap-3 rounded-lg bg-warning-muted px-4 py-3 text-body-sm text-warning-muted-foreground">
          <span class="min-w-0 flex-1 basis-48">Somebody changed this report meanwhile. Your draft is kept.</span>
          <Button type="button" variant="outline" size="sm" onclick={() => { forgetFailure(); load(item); }}>Load current version</Button>
        </div>
      {/if}
      {#if step === "resolve"}
        <FormField id="tr-resolution" label="Resolution" error={wrong("resolution")}>{#snippet children(f)}<Textarea id="tr-resolution" bind:value={draft.resolution} maxlength={32000} rows={2} placeholder="What fixes it" aria-invalid={f.invalid} aria-describedby={f.describedBy} />{/snippet}</FormField>
        <div class="grid items-start gap-4 sm:grid-cols-2">
          <FormField id="tr-fixref" label="Fix reference" error={wrong("fixRef")}>{#snippet children(f)}<Input id="tr-fixref" bind:value={draft.fixRef} maxlength={1000} placeholder="Commit or pull request" aria-invalid={f.invalid} aria-describedby={f.describedBy} />{/snippet}</FormField>
          <FormField id="tr-verification" label="Verification" error={wrong("verification")}>{#snippet children(f)}<Input id="tr-verification" bind:value={draft.verification} maxlength={32000} placeholder="Checks and their results" aria-invalid={f.invalid} aria-describedby={f.describedBy} />{/snippet}</FormField>
        </div>
      {:else if step === "note"}
        <FormField id="tr-note" label="Note" error={wrong("note")}>{#snippet children(f)}<Textarea id="tr-note" bind:value={draft.note} maxlength={32000} rows={3} aria-invalid={f.invalid} aria-describedby={f.describedBy} />{/snippet}</FormField>
      {:else if step === "block" || step === "dismiss" || step === "release"}
        <FormField id="tr-reason" label={step === "block" ? "What has to be decided" : "Reason"} error={wrong("reason")}>{#snippet children(f)}<Input id="tr-reason" bind:value={draft.reason} maxlength={1000} aria-invalid={f.invalid} aria-describedby={f.describedBy} />{/snippet}</FormField>
      {:else if step === "duplicate"}
        <FormField id="tr-dup" label="ID of the first report" error={wrong("duplicateOf")}>{#snippet children(f)}<Input id="tr-dup" class="font-mono" bind:value={draft.duplicateOf} aria-invalid={f.invalid} aria-describedby={f.describedBy} />{/snippet}</FormField>
      {:else if step === "deploy"}
        <div class="grid items-start gap-4 sm:grid-cols-2">
          <FormField id="tr-deployment" label="Deployment"><SimpleSelect id="tr-deployment" aria-label="Deployment" class="w-full" bind:value={draft.deployment} options={[{ value: "deployed", label: "Deployed" }, { value: "not_deployed", label: "Not deployed" }, { value: "unknown", label: "Unknown" }]} /></FormField>
          <FormField id="tr-depref" label="Deployment reference" error={wrong("deploymentRef")}>{#snippet children(f)}<Input id="tr-depref" bind:value={draft.deploymentRef} maxlength={1000} placeholder="Release or commit" aria-invalid={f.invalid} aria-describedby={f.describedBy} />{/snippet}</FormField>
        </div>
      {:else}
        <FormField id="tr-title" label="Title" error={wrong("title")}>{#snippet children(f)}<Input id="tr-title" bind:value={edited.title} maxlength={255} aria-invalid={f.invalid} aria-describedby={f.describedBy} />{/snippet}</FormField>
        <div class="grid items-start gap-4 sm:grid-cols-3">
          <FormField id="tr-type" label="Type"><SimpleSelect id="tr-type" aria-label="Type" class="w-full" bind:value={edited.type} options={feedbackTypes.map((value) => ({ value, label: sentence(value) }))} /></FormField>
          <FormField id="tr-priority" label="Priority"><SimpleSelect id="tr-priority" aria-label="Priority" class="w-full" bind:value={edited.priority} options={feedbackPriorities.map((value) => ({ value, label: sentence(value) }))} /></FormField>
          <FormField id="tr-component" label="Component" error={wrong("component")}>{#snippet children(f)}<Input id="tr-component" bind:value={edited.component} maxlength={100} aria-invalid={f.invalid} aria-describedby={f.describedBy} />{/snippet}</FormField>
        </div>
      {/if}
      {#if failure}<p role="alert" class="text-body-sm text-destructive">{failure.message}</p>{/if}
      <div class="flex flex-wrap justify-end gap-2">
        <Button type="button" variant="outline" disabled={busy} onclick={close}>Cancel</Button>
        <Button type="submit" variant={step === "dismiss" ? "destructive" : "default"} disabled={busy || stale}>{busy ? "Saving…" : step === "resolve" && correcting ? "Save outcome" : SAVE[step]}</Button>
      </div>
    </form>
  {:else}
    <!-- As in every sheet's footer: the rare ones at the left, the likely one last. -->
    <div class="flex flex-wrap items-center justify-end gap-2">
      <DropdownMenu.Root>
        <DropdownMenu.Trigger>
          {#snippet child({ props })}<Button {...props} variant="ghost" size="icon" class="-ml-2 mr-auto" aria-label="More steps" title="More steps"><Ellipsis class="h-4 w-4" aria-hidden="true" /></Button>{/snippet}
        </DropdownMenu.Trigger>
        <DropdownMenu.Content align="start" class="w-56">
          {#each more as next (next)}<DropdownMenu.Item onSelect={() => void open(next)}>{titleOf(next)}…</DropdownMenu.Item>{/each}
          {#if closed && !item.claim_owner}
            <DropdownMenu.Separator />
            <DropdownMenu.Item class="text-destructive focus:bg-destructive-muted focus:text-destructive" onSelect={() => (confirmDelete = true)}>Delete report…</DropdownMenu.Item>
          {/if}
        </DropdownMenu.Content>
      </DropdownMenu.Root>
      <Button variant="outline" onclick={() => void open("note")}>Add note</Button>
      {#if closed || item.status === "blocked"}<Button variant="outline" disabled={busy} onclick={() => send({ status: "open" })}>Reopen</Button>{/if}
      {#if primary}<Button onclick={() => void open(primary)}>{TITLES[primary]}</Button>{/if}
      {#if updateMutation.isError}<p role="alert" class="-order-1 basis-full text-body-sm text-destructive">{updateMutation.error.message}</p>{/if}
    </div>
  {/if}
</div>

<ConfirmDialog
  bind:open={confirmDelete}
  title="Delete this report?"
  description="Its history and every report marked as its duplicate go with it. This cannot be undone."
  confirmLabel="Delete report"
  destructive
  busy={deleteMutation.isPending}
  error={deleteMutation.isError ? deleteMutation.error.message : null}
  onConfirm={() => deleteMutation.mutate(item.id)}
/>
