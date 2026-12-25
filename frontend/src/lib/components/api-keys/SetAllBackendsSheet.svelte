<script lang="ts">
  /**
   * "Set all to…": one backend for every key the list shows. It previews each
   * key's change, writes only the ticked ones (one PATCH per key, so each keeps
   * its own check and audit row) and stays open with the reason when a key was
   * refused; saving again then tries only what is left.
   */
  import { untrack } from "svelte";
  import { useQueryClient } from "@tanstack/svelte-query";
  import { toast } from "svelte-sonner";
  import ArrowRight from "@lucide/svelte/icons/arrow-right";
  import * as Sheet from "#lib/components/ui/sheet/index.ts";
  import { Button } from "#lib/components/ui/button/index.ts";
  import { Checkbox } from "#lib/components/ui/checkbox/index.ts";
  import { ChoiceCard } from "#lib/components/ui/choice-card/index.ts";
  import DraftGuard from "#lib/components/page/DraftGuard.svelte";
  import { ApiError } from "#lib/api/client.ts";
  import { keysApi, keyQueryKeys } from "#lib/api/keys.ts";
  import { providerKeysQuery } from "#lib/api/provider-keys.ts";
  import { apiSurfacesQueryKey } from "#lib/api/settings.ts";
  import type { AdminApiKey, ApiBackendEngine, ApiKeyEngine, ApiSurfaceRow } from "#lib/api/types.ts";
  import { useFleetEngines } from "#lib/engines/fleet-engines.ts";
  import { BACKEND_LABEL, summaryContext } from "./connection";
  import { FOLLOW_API, bulkBackendPlan, engineDraft, keyApiLabel, keyDraftPatch, routingErrorText, type BackendDraft } from "./gateway-model";

  type KeyRow = AdminApiKey & { format: ApiKeyEngine };
  type Props = {
    open: boolean;
    /** The keys the list shows. */
    keys: KeyRow[];
    /** Which keys those are, in words ("All 12 keys"). */
    scope: string;
    surfaceOf: (key: KeyRow) => ApiSurfaceRow | undefined;
  };
  let { open = $bindable(false), keys, scope, surfaceOf }: Props = $props();

  const qc = useQueryClient();
  const fleet = useFleetEngines();
  const keysQuery = providerKeysQuery();
  const idOf = (key: KeyRow) => `${key.format}:${key.id}`;

  /** Null until picked: the first engine that is on. */
  let target = $state.raw<ApiBackendEngine | "follow" | null>(null);
  let skipped = $state.raw<ReadonlySet<string>>(new Set());
  let failures = $state.raw<ReadonlyMap<string, string>>(new Map());
  let progress = $state.raw<{ done: number; total: number } | null>(null);
  let result = $state<string | null>(null);

  $effect(() => {
    if (!open) return;
    untrack(() => {
      target = null;
      skipped = new Set();
      failures = new Map();
      progress = null;
      result = null;
    });
  });

  const saving = $derived(progress !== null);
  const choice = $derived(target ?? $fleet.enabled[0] ?? "follow");
  const draft = $derived<BackendDraft>(choice === "follow" ? FOLLOW_API : engineDraft(choice));
  const targetLabel = $derived(choice === "follow" ? "follow their API" : BACKEND_LABEL[choice]);
  const plan = $derived(bulkBackendPlan(keys, surfaceOf, draft, summaryContext($fleet.isEnabled, keysQuery.data?.keys)));
  const affected = $derived(plan.filter((item) => item.state !== "same"));
  const unchanged = $derived(plan.filter((item) => item.state === "same"));
  const chosen = $derived(plan.filter((item) => item.state === "change" && !skipped.has(idOf(item.key))));
  const billed = $derived(chosen.filter((item) => item.bills).length);
  const count = (n: number) => `${n} ${n === 1 ? "key" : "keys"}`;
  const saveLabel = $derived(
    progress ? `Saving ${Math.min(progress.done + 1, progress.total)} of ${progress.total}…`
      : `${choice === "follow" ? `Let ${count(chosen.length)} follow ${chosen.length === 1 ? "its" : "their"} API` : `Set ${count(chosen.length)} to ${targetLabel}`}${billed ? " and start billing" : ""}`,
  );

  function choose(next: ApiBackendEngine | "follow"): void {
    target = next;
    failures = new Map();
    result = null;
  }

  function tick(key: KeyRow, on: boolean): void {
    const next = new Set(skipped);
    if (on) next.delete(idOf(key));
    else next.add(idOf(key));
    skipped = next;
  }

  function errorText(err: unknown): string {
    const error = err instanceof ApiError ? err : { message: err instanceof Error ? err.message : undefined };
    return routingErrorText(error, choice === "follow" ? undefined : BACKEND_LABEL[choice]);
  }

  async function submit(event: SubmitEvent): Promise<void> {
    event.preventDefault();
    if (saving || chosen.length === 0) return;
    // Fixed for the whole run: the plan itself shrinks as the keys change.
    const todo = chosen.map((item) => item.key);
    const patch = keyDraftPatch(draft);
    const failed = new Map<string, string>();
    failures = new Map();
    result = null;
    progress = { done: 0, total: todo.length };
    for (const key of todo) {
      try {
        const updated = await keysApi.update(key.format, key.id, patch);
        qc.setQueryData<AdminApiKey[]>(keyQueryKeys.list(key.format), (current) => current?.map((row) => (row.id === updated.id ? { ...row, ...updated } : row)));
      } catch (err) {
        failed.set(idOf(key), errorText(err));
      }
      progress = { done: progress.done + 1, total: todo.length };
    }
    for (const format of new Set(todo.map((key) => key.format))) void qc.invalidateQueries({ queryKey: keyQueryKeys.list(format) });
    void qc.invalidateQueries({ queryKey: apiSurfacesQueryKey });
    progress = null;
    failures = failed;
    const changed = todo.length - failed.size;
    if (failed.size > 0) {
      result = `${changed} of ${count(todo.length)} changed. ${count(failed.size)} could not be changed; the reason is beside each.`;
      return;
    }
    toast.success(choice === "follow" ? `${count(changed)} now ${changed === 1 ? "follows its" : "follow their"} API` : `${count(changed)} now answered by ${targetLabel}`);
    open = false;
  }
</script>

<DraftGuard dirty={open && saving} />
<Sheet.Root bind:open={() => open, (next) => { if (next || !saving) open = next; }}>
  <Sheet.Content side="right" class="w-full scroll-pb-24 sm:max-w-md">
    <form onsubmit={submit} class="flex min-h-full min-w-0 flex-col gap-5" novalidate>
      <Sheet.Header>
        <Sheet.Title class="pr-8">Set all to…</Sheet.Title>
        <Sheet.Description class="[overflow-wrap:anywhere]">{scope}, as listed. The keys themselves do not change, and no API changes who answers it.</Sheet.Description>
      </Sheet.Header>

      <div class="grid gap-2">
        <h3 id="set-all-target" class="text-body-sm font-medium">Who answers</h3>
        <div role="radiogroup" aria-labelledby="set-all-target" class="grid gap-2">
          {#each $fleet.enabled as engine (engine)}
            <ChoiceCard size="sm" title={BACKEND_LABEL[engine]} description="Answers and spends its subscription quota." checked={choice === engine} disabled={saving} onSelect={() => choose(engine)}>
              {#snippet badge()}<span class="h-2.5 w-2.5 shrink-0 rounded-full" style:background-color={`hsl(var(--persona-${engine}))`} aria-hidden="true"></span>{/snippet}
            </ChoiceCard>
          {/each}
          <ChoiceCard size="sm" title="Follow the API" description="Whoever answers the API answers its keys, also when that changes." checked={choice === "follow"} disabled={saving} onSelect={() => choose("follow")} />
        </div>
      </div>

      <section aria-labelledby="set-all-keys" class="grid gap-2">
        <h3 id="set-all-keys" class="text-body-sm font-medium">Keys that change</h3>
        {#if affected.length === 0}
          <p class="text-body-sm text-muted-foreground">None. Every listed key already {choice === "follow" ? "follows its API" : `answers with ${targetLabel}`}.</p>
        {:else}
          <ul class="divide-y rounded-md border">
            {#each affected as item (idOf(item.key))}
              {@const id = idOf(item.key)}
              {@const failure = failures.get(id)}
              <li class="flex items-start gap-3 p-3">
                <Checkbox
                  id={`set-all-${item.key.format}-${item.key.id}`}
                  class="mt-0.5"
                  checked={item.state === "change" && !skipped.has(id)}
                  disabled={saving || item.state === "blocked"}
                  aria-describedby={`set-all-${item.key.format}-${item.key.id}-hint`}
                  onCheckedChange={(on) => tick(item.key, on === true)}
                />
                <div class="min-w-0 flex-1">
                  <label for={`set-all-${item.key.format}-${item.key.id}`} class="block text-body-sm font-medium [overflow-wrap:anywhere]">{item.key.name}</label>
                  <div id={`set-all-${item.key.format}-${item.key.id}-hint`} class="text-caption text-muted-foreground">
                    <p class="flex flex-wrap items-center gap-x-1.5">
                      <span>{keyApiLabel(item.key.format)}:</span>
                      <span>{item.now.title}{item.now.engine ? "" : ` (${item.now.detail})`}</span>
                      <ArrowRight class="h-3 w-3 shrink-0" aria-hidden="true" /><span class="sr-only">to</span>
                      <span class="font-medium text-foreground">{item.next.title}{item.next.engine ? "" : ` (${item.next.detail})`}</span>
                    </p>
                    {#if item.reason}<p class="text-warning">{item.reason}</p>{/if}
                    {#if failure}<p class="text-destructive">{failure}</p>{/if}
                  </div>
                </div>
              </li>
            {/each}
          </ul>
        {/if}
        {#if unchanged.length > 0 && affected.length > 0}
          <details class="text-caption text-muted-foreground">
            <summary class="cursor-pointer">No change for {count(unchanged.length)}</summary>
            <p class="mt-1 [overflow-wrap:anywhere]">{unchanged.map((item) => item.key.name).join(", ")}</p>
          </details>
        {/if}
      </section>

      {#if billed}<p role="status" class="text-body-sm">{count(billed)} would be billed to a provider account, because the API is answered with its provider key.</p>{/if}
      {#if result}<p role="alert" class="text-body-sm text-destructive">{result}</p>{/if}

      <Sheet.Footer class="sticky -bottom-6 -mx-6 -mb-6 mt-auto gap-2 border-t bg-background px-6 py-4 sm:space-x-0">
        <Button type="button" variant="outline" disabled={saving} onclick={() => (open = false)}>Cancel</Button>
        <Button type="submit" disabled={saving || chosen.length === 0}>{saveLabel}</Button>
      </Sheet.Footer>
    </form>
  </Sheet.Content>
</Sheet.Root>
