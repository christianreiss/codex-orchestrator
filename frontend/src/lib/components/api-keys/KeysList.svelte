<script lang="ts">
  /**
   * Every app key in one list: its name, the API it talks to, who answers and when it was last used. Keys
   * that get no answer come first with their way out, keys that are off last. The server keeps the keys
   * per API, so the four lists are merged here and every change goes to its own.
   */
  import { createMutation, createQuery, useQueryClient } from "@tanstack/svelte-query";
  import { toast } from "svelte-sonner";
  import Power from "@lucide/svelte/icons/power";
  import Trash2 from "@lucide/svelte/icons/trash-2";
  import SideSheet from "#lib/components/access/SideSheet.svelte";
  import SortableHead from "#lib/components/data-table/SortableHead.svelte";
  import { DataTable, Fact, FilterMenu, FilterOptions, IconAction, RowFailure, Timestamp, Toolbar } from "#lib/components/page/index.ts";
  import ConfirmDialog from "#lib/components/ui/confirm-dialog.svelte";
  import * as Table from "#lib/components/ui/table/index.ts";
  import { loadFailure } from "#lib/api/access-denied.ts";
  import { isActive, keyQueryKeys, keysApi } from "#lib/api/keys.ts";
  import { apiSurfacesQuery } from "#lib/api/settings.ts";
  import type { AdminApiKey, ApiKeyEngine } from "#lib/api/types.ts";
  import { useFleetEngines } from "#lib/engines/fleet-engines.ts";
  import { authStore } from "#lib/stores/auth.ts";
  import { cn } from "#lib/utils/cn.ts";
  import { relativeTime } from "#lib/utils/format.ts";
  import { UrlFilters } from "#lib/utils/url-filters.svelte.ts";
  import { plural, type Verdict, type VerdictPart } from "#lib/verdict/verdict.ts";
  import AnsweredBy from "./AnsweredBy.svelte";
  import BackendSheet from "./BackendSheet.svelte";
  import BackendWarning from "./BackendWarning.svelte";
  import KeyFacts from "./KeyFacts.svelte";
  import RefusedRequests from "./RefusedRequests.svelte";
  import SetAllBackendsSheet from "./SetAllBackendsSheet.svelte";
  import { summaryContext } from "./connection";
  import { standingRefusal } from "./key-refusals";
  import { GATEWAY_SURFACES, backendSummary, effectiveRoute, engineDraft, keyApiLabel, keyDraft, keySurface, type BackendDraft } from "./gateway-model";

  type KeyRow = AdminApiKey & { format: ApiKeyEngine };
  type Props = {
    /** "Set all to…" is open; its button is in the page's header. */
    setAllOpen: boolean;
    /** Why "Set all to…" cannot be used now; null when it can. */
    setAllReason?: string | null;
    /** The page's one line about the keys; null while they load and when there are none. */
    verdict?: Verdict | null;
  };
  let { setAllOpen = $bindable(false), setAllReason = $bindable(null), verdict = $bindable(null) }: Props = $props();

  const qc = useQueryClient();
  const listOf = (engine: ApiKeyEngine) => createQuery<AdminApiKey[]>(() => ({ queryKey: keyQueryKeys.list(engine), queryFn: () => keysApi.list(engine) }));
  const sources = GATEWAY_SURFACES.map((entry) => ({ engine: entry.keys, query: listOf(entry.keys) }));
  const surfaces = apiSurfacesQuery();
  const fleet = useFleetEngines();
  const canManage = $derived($authStore.can("keys.manage"));

  const filterState = new UrlFilters({ q: "", api: "" });
  const q = $derived(filterState.values.q.trim().toLowerCase());
  const api = $derived(GATEWAY_SURFACES.find((entry) => entry.keys === filterState.values.api) ?? null);

  const scoped = $derived(sources.filter((entry) => !api || entry.engine === api.keys));
  const loading = $derived(scoped.some((entry) => entry.query.isLoading));
  const failure = $derived(scoped.find((entry) => entry.query.isError));
  const error = $derived(failure ? loadFailure(failure.query.error, `Could not load the app keys of the ${keyApiLabel(failure.engine)} API`) : null);
  const everyKey = $derived<KeyRow[]>(sources.flatMap((entry) => (entry.query.data ?? []).map((record) => ({ ...record, format: entry.engine }))));

  // A key whose engine is switched off stays listed: this is where it moves to another one (EX-4).
  const surfaceOf = (key: KeyRow) => surfaces.data?.surfaces.find((row) => row.surface === keySurface(key.format));
  // The sheet names the provider key a route starts with; the list leaves it out.
  const context = $derived(summaryContext($fleet.isEnabled, undefined));
  const summaryOf = (key: KeyRow) => backendSummary(effectiveRoute(key, surfaceOf(key)), surfaceOf(key), context);
  const own = (key: KeyRow) => keyDraft(key, surfaceOf(key)).mode !== "follow";
  /** The usual is quiet: a subscription's logo says enough, and following the API is the rule. */
  const answerDetail = (key: KeyRow) => { const summary = summaryOf(key); return [summary.engine ? "" : summary.detail, own(key) ? "Own choice" : ""].filter(Boolean).join(" · ") || undefined; };

  const DAY = 86_400_000;
  const expires = (key: KeyRow) => (key.expires_at ? Date.parse(key.expires_at) : Number.POSITIVE_INFINITY);
  const expired = (key: KeyRow) => expires(key) < Date.now();
  const works = (key: KeyRow) => isActive(key) && !expired(key);
  /** Only the exception gets a word beside the name. */
  const word = (key: KeyRow) => (expired(key) ? "Expired" : works(key) && expires(key) < Date.now() + 14 * DAY ? `Expires ${relativeTime(new Date(expires(key)))}` : null);

  const GROUPS = { waiting: "Needs you", working: "Working", off: "Off" } as const;
  type Group = keyof typeof GROUPS;
  const groupOf = (key: KeyRow): Group => (!works(key) ? "off" : summaryOf(key).warning || standingRefusal(key) ? "waiting" : "working");
  const RANK: Record<Group, number> = { waiting: 0, working: 1, off: 2 };

  let sort = $state<{ key: "name" | "last_used"; dir: "asc" | "desc" }>({ key: "name", dir: "asc" });
  const sortBy = (key: "name" | "last_used") => { sort = { key, dir: sort.key === key && sort.dir === "asc" ? "desc" : "asc" }; };
  const byName = (a: KeyRow, b: KeyRow) => a.name.localeCompare(b.name, undefined, { sensitivity: "base" }) || a.id - b.id;
  const rows = $derived(everyKey
    .filter((key) => (!api || key.format === api.keys) && (!q || [key.name, key.key_prefix].some((text) => text?.toLowerCase().includes(q))))
    .sort((a, b) => RANK[groupOf(a)] - RANK[groupOf(b)] || (sort.key === "name" ? byName(a, b) : (a.last_used_at ?? "").localeCompare(b.last_used_at ?? "")) * (sort.dir === "asc" ? 1 : -1) || byName(a, b)));
  const grouped = $derived(new Set(rows.map(groupOf)).size > 1 || rows.some((key) => groupOf(key) === "waiting"));

  $effect(() => {
    if (!everyKey.length || !surfaces.data || sources.some((entry) => !entry.query.data)) { verdict = null; return; }
    const count = (group: Group) => everyKey.filter((key) => groupOf(key) === group).length;
    const [waits, working, off] = [count("waiting"), count("working"), count("off")];
    const refused = everyKey.some((key) => standingRefusal(key));
    const parts: VerdictPart[] = [
      ...(waits ? [{ text: plural(waits, "app key needs you", "app keys need you"), tone: refused ? "danger" as const : "warning" as const }] : []),
      ...(working || !waits ? [{ text: plural(working, "app key works", "app keys work"), tone: "muted" as const }] : []),
      ...(off ? [{ text: `${off} off`, tone: "muted" as const }] : []),
    ];
    verdict = { lead: parts[0]!, parts: parts.slice(1) };
  });
  $effect(() => { setAllReason = loading || error || !surfaces.data ? "The keys and their APIs are not loaded." : rows.length === 0 ? "No key is listed." : null; });
  /** "Set all to…" works on the listed keys, so its scope names the filter and the search. */
  const setAllScope = $derived.by(() => {
    const filters = [...(api ? [`API: ${api.label}`] : []), ...(q ? [`search: “${filterState.values.q.trim()}”`] : [])];
    if (filters.length) return `${rows.length} of ${everyKey.length} keys (${filters.join(", ")})`;
    return rows.length === 1 ? "The only key" : `All ${rows.length} keys`;
  });

  let editOpen = $state(false);
  let editing = $state<{ format: ApiKeyEngine; id: number } | null>(null);
  let editDraft = $state.raw<BackendDraft | null>(null);
  const edited = $derived(everyKey.find((key) => key.format === editing?.format && key.id === editing?.id) ?? null);
  function edit(key: KeyRow, draft: BackendDraft | null = null): void { editing = { format: key.format, id: key.id }; editDraft = draft; editOpen = true; }

  type Target = { engine: ApiKeyEngine; id: number };
  const toggleMutation = createMutation<unknown, Error, Target & { active: boolean }, { previous?: number | boolean }>(() => ({
    meta: { inlineError: true },
    mutationFn: ({ engine, id, active }) => keysApi.toggle(engine, id, active),
    onMutate: async ({ engine, id, active }) => {
      const listKey = keyQueryKeys.list(engine);
      await qc.cancelQueries({ queryKey: listKey });
      const previous = qc.getQueryData<AdminApiKey[]>(listKey)?.find((key) => key.id === id)?.is_active;
      qc.setQueryData<AdminApiKey[]>(listKey, (current) => current?.map((key) => (key.id === id ? { ...key, is_active: active ? 1 : 0 } : key)));
      return { previous };
    },
    onError: (_err, { engine, id }, context) => {
      // Patch only the row that failed so a concurrent change to another row survives.
      qc.setQueryData<AdminApiKey[]>(keyQueryKeys.list(engine), (current) => current?.map((key) => (key.id === id && context?.previous !== undefined ? { ...key, is_active: context.previous } : key)));
    },
    onSuccess: (_data, { active }) => toast.success(active ? "Key turned on" : "Key turned off"),
    onSettled: (_data, _error, { engine }) => void qc.invalidateQueries({ queryKey: keyQueryKeys.list(engine) }),
  }));
  const setActive = (key: KeyRow, active: boolean) => toggleMutation.mutate({ engine: key.format, id: key.id, active });
  /** The switch the server refused, said in the key's row. */
  const refused = (key: KeyRow) => { const asked = toggleMutation.isError ? toggleMutation.variables : undefined; return asked?.id === key.id && asked.engine === key.format ? asked : null; };

  let revokeOpen = $state(false);
  let revoking = $state<KeyRow | null>(null);
  let revokeError = $state<string | null>(null);
  function askRevoke(key: KeyRow): void { revoking = key; revokeError = null; revokeOpen = true; }
  const revokeMutation = createMutation<unknown, Error, Target>(() => ({
    mutationFn: ({ engine, id }) => keysApi.remove(engine, id),
    onSuccess: (_data, { engine, id }) => {
      qc.setQueryData<AdminApiKey[]>(keyQueryKeys.list(engine), (current) => current?.filter((key) => key.id !== id));
      toast.success("Key revoked");
      revokeOpen = false;
      editOpen = false;
    },
    onError: (err) => { revokeError = `Could not revoke the key: ${err.message}`; },
    onSettled: (_data, _error, { engine }) => void qc.invalidateQueries({ queryKey: keyQueryKeys.list(engine) }),
  }));
</script>

{#snippet name(key: KeyRow, cover: boolean)}
  <span class="flex min-w-0 flex-wrap items-baseline gap-x-2">
    <button type="button" class={cn("min-h-6 min-w-0 rounded-sm text-left text-body font-medium outline-hidden [overflow-wrap:anywhere] focus-visible:ring-2 focus-visible:ring-ring", cover && "after:absolute after:inset-0 focus-visible:ring-0 focus-visible:after:ring-2 focus-visible:after:ring-inset focus-visible:after:ring-ring")} onclick={() => edit(key)}>{key.name}</button>
    {#if word(key)}<span class="text-body-sm text-muted-foreground">{word(key)}</span>{/if}
  </span>
{/snippet}
{#snippet refusal(key: KeyRow)}{@const asked = refused(key)}{#if asked}<RowFailure class="relative z-10 mt-1" text={`Could not turn the key ${asked.active ? "on" : "off"}: ${toggleMutation.error?.message}`} onRetry={() => toggleMutation.mutate(asked)} />{/if}{/snippet}
{#snippet lastUsed(key: KeyRow)}{#if key.last_used_at}<Timestamp value={key.last_used_at} />{:else}Never used{/if}{/snippet}

{#snippet wayOut(key: KeyRow, space: string)}<BackendWarning class={space} target={key.name} summary={summaryOf(key)} surface={surfaceOf(key)} alternative={$fleet.enabled[0]} onAnswerWith={canManage ? (engine) => edit(key, engineDraft(engine)) : undefined} />{/snippet}

{#snippet refusedRequests(key: KeyRow, space: string)}{@const standing = standingRefusal(key)}{#if standing}<RefusedRequests refusal={standing} class={space} />{/if}{/snippet}

{#if everyKey.length}
  <Toolbar bind:search={filterState.values.q} searchPlaceholder="Search app keys" count={q || api ? `${rows.length} of ${everyKey.length}` : undefined}>
    {#snippet filters()}
      <FilterMenu active={api ? 1 : 0} onClear={() => (filterState.values.api = "")}>
        <FilterOptions label="API" options={[{ value: "", label: "Any" }, ...GATEWAY_SURFACES.map((entry) => ({ value: entry.keys as string, label: entry.label, amount: everyKey.filter((key) => key.format === entry.keys).length }))]} value={api?.keys ?? ""} onChange={(next) => (filterState.values.api = next)} />
      </FilterMenu>
    {/snippet}
  </Toolbar>
{/if}

<DataTable
  items={rows} {loading} {error}
  onRetry={() => { for (const entry of sources) void entry.query.refetch(); }}
  key={(key) => `${key.format}:${key.id}`}
  group={grouped ? (key) => ({ id: groupOf(key), label: GROUPS[groupOf(key)] }) : undefined}
  columns={canManage ? 5 : 4}
  filtered={q !== "" || api !== null}
  onClearFilters={() => filterState.clear()}
  emptyTitle="No app keys yet"
  emptyDescription="An app needs one to use AI through this server."
  caption="App keys"
>
  {#snippet head()}
    <SortableHead label="Name" active={sort.key === "name"} dir={sort.dir} onclick={() => sortBy("name")} />
    <Table.Head>API</Table.Head>
    <Table.Head>Answered by</Table.Head>
    <SortableHead label="Last used" active={sort.key === "last_used"} dir={sort.dir} onclick={() => sortBy("last_used")} />
    {#if canManage}<Table.Head class="w-20"><span class="sr-only">Actions</span></Table.Head>{/if}
  {/snippet}
  {#snippet row(key)}
    {@const summary = summaryOf(key)}
    {@const off = groupOf(key) === "off"}
    <Table.Row class="cursor-pointer" onclick={(event: MouseEvent) => { if (!(event.target as HTMLElement).closest("a,button")) edit(key); }}>
      <Table.Cell class="whitespace-normal py-2">{@render name(key, false)}<code class="block font-mono text-caption text-muted-foreground">{key.key_prefix}…</code>{@render refusal(key)}</Table.Cell>
      <Table.Cell class={cn("whitespace-nowrap", off && "text-muted-foreground")}>{keyApiLabel(key.format)}</Table.Cell>
      <Table.Cell id={`key-backend-${key.format}-${key.id}`} class={cn("max-w-sm whitespace-normal", off && "text-muted-foreground")}>
        <AnsweredBy engine={summary.engine} title={summary.title} detail={answerDetail(key)} />
        {#if !off}{@render refusedRequests(key, "mt-1")}{@render wayOut(key, "mt-1 pl-6")}{/if}
      </Table.Cell>
      <Table.Cell class="whitespace-nowrap text-body-sm text-muted-foreground">{@render lastUsed(key)}</Table.Cell>
      {#if canManage}
        <Table.Cell class="py-0">
          <span class="row-actions justify-end">
            {#if !expired(key)}<IconAction size="sm" label={`Turn ${isActive(key) ? "off" : "on"} ${key.name}`} disabled={toggleMutation.isPending} onclick={() => setActive(key, !isActive(key))}><Power aria-hidden="true" /></IconAction>{/if}
            <IconAction size="sm" label={`Revoke ${key.name}`} onclick={() => askRevoke(key)}><Trash2 aria-hidden="true" /></IconAction>
          </span>
        </Table.Cell>
      {/if}
    </Table.Row>
  {/snippet}
  {#snippet phone(key)}
    {@const summary = summaryOf(key)}
    {@render name(key, true)}
    <p class="text-body-sm text-muted-foreground">{keyApiLabel(key.format)}{#if summary.title !== keyApiLabel(key.format)}{" · "}{summary.title}{/if} · {@render lastUsed(key)}</p>
    {#if groupOf(key) === "waiting"}{@render refusedRequests(key, "mt-1")}{@render wayOut(key, "mt-1")}{/if}
    {@render refusal(key)}
  {/snippet}
</DataTable>

<ConfirmDialog
  bind:open={revokeOpen}
  title={`Revoke ${revoking?.name ?? "this key"}?`}
  description="Every app that uses this key loses access at once. This cannot be undone."
  confirmLabel="Revoke key"
  busyLabel="Revoking…"
  destructive
  busy={revokeMutation.isPending}
  error={revokeError}
  onConfirm={() => { if (revoking) revokeMutation.mutate({ engine: revoking.format, id: revoking.id }); }}
/>
{#if canManage}
  <BackendSheet bind:open={editOpen} record={edited} surface={edited ? surfaceOf(edited) : undefined} initialDraft={editDraft} onRevoke={askRevoke} />
  <SetAllBackendsSheet bind:open={setAllOpen} keys={rows} scope={setAllScope} {surfaceOf} />
{:else if edited}
  {@const summary = summaryOf(edited)}
  <SideSheet open={editOpen} onOpenChange={(next) => (editOpen = next)} title={edited.name} description={`${keyApiLabel(edited.format)} API · ${edited.key_prefix}…`}>
    {@const standing = standingRefusal(edited)}
    {#if standing}<RefusedRequests refusal={standing} full />{/if}
    <KeyFacts record={edited}><Fact label="Answered by"><AnsweredBy engine={summary.engine} title={summary.title} detail={answerDetail(edited)} /></Fact></KeyFacts>
  </SideSheet>
{/if}
