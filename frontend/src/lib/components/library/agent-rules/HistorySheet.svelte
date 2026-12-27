<script lang="ts">
  /** History and publishing: which version hosts get, the versions to look at and go back to, how many are kept. None of it touches the draft. */
  import ChevronRight from "@lucide/svelte/icons/chevron-right";
  import Lock from "@lucide/svelte/icons/lock";
  import { SaveState, StateBlock, Timestamp } from "#lib/components/page/index.ts";
  import { Button } from "#lib/components/ui/button/index.ts";
  import ConfirmDialog from "#lib/components/ui/confirm-dialog.svelte";
  import { FormField } from "#lib/components/ui/form-field/index.ts";
  import { Input } from "#lib/components/ui/input/index.ts";
  import * as Sheet from "#lib/components/ui/sheet/index.ts";
  import type { RulesHistoryState } from "./rules-history.svelte";
  import { deletedBy } from "./stored-rules";

  let { open = $bindable(), history, readonly = false }: { open: boolean; history: RulesHistoryState; readonly?: boolean } = $props();

  /** The server lists the newest 50; an older one is opened by its number. */
  const LISTED = 50;
  let older = $state<number | null>(null);
  let keepDraft = $state<number | null>(null);
  const keep = $derived(keepDraft ?? history.keep ?? 0);
  const valid = $derived(Number.isInteger(keep) && keep >= 0 && keep <= 200);
  /** What the question is about; it keeps its numbers while it closes. */
  let asked = $state.raw({ keep: 0, deleted: 0 });
  let deleteOpen = $state(false);
  function submitKeep(event: SubmitEvent) {
    event.preventDefault();
    if (!valid || readonly) return;
    asked = { keep, deleted: deletedBy(keep, history.stored) };
    if (asked.deleted) deleteOpen = true;
    else saveKeep();
  }
  function saveKeep() {
    history.saveRetention(asked.keep, () => { keepDraft = null; deleteOpen = false; });
  }
</script>

<Sheet.Root bind:open>
  <Sheet.Content side="right" class="flex w-full flex-col sm:max-w-md">
    <Sheet.Header>
      <Sheet.Title>History &amp; publishing</Sheet.Title>
      <Sheet.Description class={history.locked ? "sr-only" : undefined}>{history.locked ? "Hosts stay on one version" : "Hosts get the latest version."}</Sheet.Description>
    </Sheet.Header>

    <div class="space-y-8">
      {#if history.locked}
        <div class="flex items-center gap-3 rounded-lg bg-muted px-4 py-3">
          <Lock class="h-4 w-4 shrink-0 text-muted-foreground" aria-hidden="true" />
          <p class="min-w-0 flex-1 text-body">Hosts are locked to #{history.currentVersionId ?? "?"}.</p>
          <Button size="sm" variant="outline" disabled={history.serving || readonly} onclick={() => history.serveLatest()}>Serve latest</Button>
        </div>
      {/if}

      {#if history.versions.length === 0}
        <StateBlock state="empty" message="No versions yet" description="Every save is kept as one." />
      {:else}
        <ul class="-mx-2 divide-y" aria-label="Versions">
          {#each history.versions as version (version.id)}
            <li>
              <button type="button" class="flex min-h-11 w-full items-center gap-3 rounded-md px-2 text-left text-body outline-hidden transition-colors hover:bg-muted focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring disabled:opacity-60" disabled={history.loadingVersion} onclick={() => history.loadVersion(version.id)}>
                <span class="w-12 shrink-0 font-medium tabular-nums">#{version.id}</span>
                <span class="min-w-0 flex-1 text-muted-foreground"><Timestamp value={version.updated_at} /></span>
                {#if version.is_served}<span class="text-body-sm">Hosts get this</span>{:else if version.is_latest}<span class="text-body-sm text-muted-foreground">Latest</span>{/if}
                <ChevronRight class="h-4 w-4 shrink-0 text-muted-foreground" aria-hidden="true" />
              </button>
            </li>
          {/each}
        </ul>
        {#if history.versions.length >= LISTED}
          <form class="flex items-end gap-2" novalidate onsubmit={(event) => { event.preventDefault(); if (older && Number.isInteger(older) && older > 0) history.loadVersion(older); }}>
            <FormField id="older-version" label="An older version"><Input id="older-version" type="number" min={1} class="w-28" placeholder="Number" bind:value={older} /></FormField>
            <Button type="submit" variant="outline" disabled={!older || history.loadingVersion}>Open</Button>
          </form>
        {/if}
      {/if}

      <form novalidate onsubmit={submitKeep}>
        <FormField id="retention-days" label="Versions to keep" hint="0 keeps every version." error={valid ? undefined : "A whole number from 0 to 200."}>
          {#snippet children({ describedBy, invalid })}
            <div class="flex items-center gap-2">
              <Input id="retention-days" type="number" min={0} max={200} class="w-24 tabular-nums" aria-describedby={describedBy} aria-invalid={invalid} disabled={readonly} bind:value={() => keep, (next) => (keepDraft = Number(next))} />
              <Button type="submit" variant="outline" disabled={readonly || !valid || keep === history.keep || history.savingRetention}>Save</Button>
              <SaveState pending={history.savingRetention} saved={history.savedRetention && keepDraft === null} />
            </div>
          {/snippet}
        </FormField>
      </form>
    </div>
  </Sheet.Content>
</Sheet.Root>

<ConfirmDialog
  bind:open={deleteOpen}
  title={asked.deleted === 1 ? "Delete the oldest version?" : `Delete the ${asked.deleted} oldest versions?`}
  description={`${asked.keep === 1 ? "The newest one stays" : `The newest ${asked.keep} stay`}, and what hosts are locked to. This cannot be undone.`}
  confirmLabel={asked.deleted === 1 ? "Delete version" : `Delete ${asked.deleted} versions`}
  destructive
  busy={history.savingRetention}
  onConfirm={saveKeep}
/>
