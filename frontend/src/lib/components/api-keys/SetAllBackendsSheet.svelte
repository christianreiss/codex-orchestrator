<script lang="ts">
  /**
   * "Set all to…": one answer for every app key the list shows. It previews each key's change, writes only
   * the ticked ones, one after the other, and stays open with the reason when a key was refused; saving
   * again then tries only what is left.
   */
  import { untrack } from "svelte";
  import { useQueryClient } from "@tanstack/svelte-query";
  import { toast } from "svelte-sonner";
  import ArrowRight from "@lucide/svelte/icons/arrow-right";
  import ChoiceList from "#lib/components/access/ChoiceList.svelte";
  import SideSheet from "#lib/components/access/SideSheet.svelte";
  import { DraftGuard, MoreOptions } from "#lib/components/page/index.ts";
  import { Button } from "#lib/components/ui/button/index.ts";
  import { Checkbox } from "#lib/components/ui/checkbox/index.ts";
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
  const choices = $derived([
    { value: "follow" as const, label: "Follow the API", description: "Whoever answers the API answers its keys, also when that changes." },
    ...$fleet.enabled.map((engine) => ({ value: engine, engine, label: BACKEND_LABEL[engine], aside: "Subscription" })),
  ]);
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

  async function submit(): Promise<void> {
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
<SideSheet {open} onOpenChange={(next) => { if (next || !saving) open = next; }} title="Set all to…" description={`${scope}, as listed.`} onsubmit={() => void submit()}>
  <ChoiceList label="Who answers" {choices} value={choice} onChange={choose} disabled={saving} />

  <section aria-labelledby="set-all-keys" class="space-y-1.5">
    <h3 id="set-all-keys" class="text-body font-medium">Keys that change</h3>
    {#if affected.length === 0}
      <p class="text-body-sm text-muted-foreground">None. Every listed key already {choice === "follow" ? "follows its API" : `answers with ${targetLabel}`}.</p>
    {:else}
      <ul class="divide-y">
        {#each affected as item (idOf(item.key))}
          {@const id = `set-all-${item.key.format}-${item.key.id}`}
          {@const failure = failures.get(idOf(item.key))}
          <li class="flex items-start gap-3 py-2.5">
            <Checkbox {id} class="mt-0.5" checked={item.state === "change" && !skipped.has(idOf(item.key))} disabled={saving || item.state === "blocked"} aria-describedby={`${id}-hint`} onCheckedChange={(on) => tick(item.key, on === true)} />
            <div class="min-w-0 flex-1">
              <label for={id} class="block text-body font-medium [overflow-wrap:anywhere]">{item.key.name}</label>
              <div id={`${id}-hint`} class="text-body-sm text-muted-foreground">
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
      {#if unchanged.length > 0}
        <MoreOptions label={`No change for ${count(unchanged.length)}`}><p class="text-body-sm text-muted-foreground [overflow-wrap:anywhere]">{unchanged.map((item) => item.key.name).join(", ")}</p></MoreOptions>
      {/if}
    {/if}
  </section>

  {#if billed}<p role="status" class="rounded-lg bg-muted px-4 py-3 text-body-sm">{count(billed)} would be billed to a provider account, because an API key answers {billed === 1 ? "its API" : "their APIs"}.</p>{/if}
  {#if result}<p role="alert" class="rounded-lg bg-destructive-muted px-4 py-3 text-body-sm text-destructive-muted-foreground">{result}</p>{/if}

  {#snippet footer()}
    <Button variant="outline" disabled={saving} onclick={() => (open = false)}>Cancel</Button>
    <Button type="submit" disabled={saving || chosen.length === 0}>{saveLabel}</Button>
  {/snippet}
</SideSheet>
