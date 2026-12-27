<script lang="ts">
  /**
   * The confirmation of one action on a connection or an agent: who exactly, what happens and what does not,
   * and afterwards what the server saw of it. The look of the stop dialog; focus starts on Cancel (INT-4).
   */
  import type { Snippet } from "svelte";
  import LoaderIcon from "@lucide/svelte/icons/loader-circle";
  import { Fact, Facts } from "#lib/components/page/index.ts";
  import { Button } from "#lib/components/ui/button/index.ts";
  import * as Dialog from "#lib/components/ui/dialog/index.ts";
  import { FormField } from "#lib/components/ui/form-field/index.ts";
  import { Textarea } from "#lib/components/ui/textarea/index.ts";
  import type { ActionPhase as Phase } from "#lib/topology/model.ts";
  import { DangerIcon, SuccessIcon as CheckIcon, WarningIcon } from "#lib/verdict/tone-icons.ts";

  type Props = {
    open: boolean;
    title: string;
    /** Who exactly is being acted on: label / value pairs. */
    target: Array<{ label: string; value: string; mono?: boolean }>;
    /** Who else is affected, listed by name. */
    affected?: { heading: string; items: string[]; empty: string };
    /** What will and will not happen, in plain words. */
    effects: string[];
    confirmLabel: string;
    pendingLabel: string;
    tone?: "destructive" | "default";
    phase: Phase;
    /** Shown in the done and error phases. */
    resultTitle?: string;
    /** `warning` for an outcome that is not the one that was asked for. */
    resultTone?: "success" | "warning";
    errorMessage?: string;
    /** Offer a free-text note that goes into the audit record. */
    withNote?: boolean;
    note?: string;
    onconfirm: () => void;
    onclose: () => void;
    /** Live follow-up under the result, e.g. "reconnected as …". */
    result?: Snippet;
  };
  let {
    open = $bindable(), title, target, affected, effects, confirmLabel, pendingLabel, tone = "destructive", phase,
    resultTitle = "Done", resultTone = "success", errorMessage = "", withNote = false, note = $bindable(""), onconfirm, onclose, result,
  }: Props = $props();
</script>

<Dialog.Root bind:open={() => open, (value) => { if (phase === "pending") return; open = value; if (!value) onclose(); }}>
  <Dialog.Content aria-busy={phase === "pending"} onOpenAutoFocus={(event: Event) => { event.preventDefault(); document.getElementById("confirm-action-cancel")?.focus(); }}>
    <Dialog.Header><Dialog.Title>{title}</Dialog.Title></Dialog.Header>

    {#if phase !== "done"}
      <ul class="space-y-1.5 text-body text-muted-foreground">{#each effects as effect (effect)}<li>{effect}</li>{/each}</ul>
    {/if}
    <Facts label="Target">{#each target as row (row.label)}<Fact label={row.label} value={row.value} mono={row.mono} />{/each}</Facts>
    {#if affected && phase !== "done"}
      <div>
        <p class="section-label mb-1">{affected.heading}</p>
        {#if affected.items.length === 0}<p class="text-body-sm text-muted-foreground">{affected.empty}</p>
        {:else}<ul class="max-h-32 space-y-0.5 overflow-y-auto text-body-sm">{#each affected.items as item (item)}<li class="truncate">{item}</li>{/each}</ul>{/if}
      </div>
    {/if}
    {#if withNote && phase !== "done"}
      <FormField id="confirm-note" label="Note for the audit record (optional)">
        <Textarea id="confirm-note" bind:value={note} rows={2} maxlength={500} disabled={phase === "pending"} />
      </FormField>
    {/if}

    <div aria-live="polite" class="min-h-0">
      {#if phase === "pending"}
        <p class="flex items-center gap-2 text-body text-muted-foreground"><LoaderIcon class="h-4 w-4 animate-spin motion-reduce:animate-none" aria-hidden="true" /> {pendingLabel}</p>
      {:else if phase === "done"}
        <div class="flex gap-3 rounded-lg p-3 text-body {resultTone === 'warning' ? 'bg-warning-muted text-warning-muted-foreground' : 'bg-muted'}">
          {#if resultTone === "warning"}<WarningIcon class="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />{:else}<CheckIcon class="mt-0.5 h-4 w-4 shrink-0 text-success" aria-hidden="true" />{/if}
          <div class="min-w-0 break-words text-body-sm"><p class="text-body font-medium">{resultTitle}</p>{@render result?.()}</div>
        </div>
      {:else if phase === "error"}
        <div role="alert" class="flex gap-3 rounded-lg bg-destructive-muted p-3 text-body text-destructive-muted-foreground">
          <DangerIcon class="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
          <div class="min-w-0 break-words"><p class="font-medium">{errorMessage || "The action failed."}</p><p class="mt-0.5 text-body-sm">Nothing is assumed: check the graph before trying again.</p></div>
        </div>
      {/if}
    </div>

    <Dialog.Footer>
      {#if phase === "done"}
        <Button onclick={onclose}>Close</Button>
      {:else}
        <Button id="confirm-action-cancel" variant="outline" onclick={onclose} disabled={phase === "pending"}>{phase === "error" ? "Close" : "Cancel"}</Button>
        <Button variant={tone === "destructive" ? "destructive" : "default"} onclick={onconfirm} disabled={phase === "pending"}>
          {phase === "pending" ? pendingLabel : phase === "error" ? "Try again" : confirmLabel}
        </Button>
      {/if}
    </Dialog.Footer>
  </Dialog.Content>
</Dialog.Root>
