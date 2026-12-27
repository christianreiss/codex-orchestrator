<script lang="ts" generics="T extends { enabled: boolean }">
  /**
   * One fleet on/off switch whose answer can get lost after the server applied it. A failed save reads
   * the state again: the read confirms the change, or the row says "Not saved" with Try again; while the
   * state stays unknown, "Check again" reads it before it sends anything a second time.
   */
  import { untrack, type Snippet } from "svelte";
  import { createMutation, useQueryClient, type CreateQueryResult } from "@tanstack/svelte-query";
  import { authStore } from "#lib/stores/auth.ts";
  import type { Capability } from "#lib/auth/capabilities.ts";
  import { notLoaded, notSaved, SettingsRow } from "#lib/components/page/index.ts";
  import { Switch } from "#lib/components/ui/switch/index.ts";

  type Props = {
    id: string;
    label: string;
    /** One line: what it does while it is on. */
    description: string;
    readPermission: Capability;
    managePermission: Capability;
    queryKey: readonly unknown[];
    useQuery: () => CreateQueryResult<T, Error>;
    write: (enabled: boolean) => Promise<T>;
    /** A line under the description while it applies; receives the confirmed value. */
    extra?: Snippet<[T]>;
    /** The finer print behind the info mark: limits, and what turning it off does. */
    info: Snippet;
    /** Called once a requested state is confirmed, e.g. to refresh dependent views. */
    onConfirmed?: () => void;
  };
  let { id, label, description, readPermission, managePermission, queryKey, useQuery, write, extra, info, onConfirmed }: Props = $props();

  const query = untrack(() => useQuery());
  const client = useQueryClient();
  const canRead = $derived($authStore.can(readPermission));
  const canManage = $derived($authStore.can(managePermission));
  let attempted = $state<boolean | null>(null);
  let saveError = $state<unknown>(null);
  let checking = $state(false);
  let saved = $state(false);
  const mutation = createMutation<T, Error, boolean>(() => ({ meta: { inlineError: true }, mutationFn: (enabled) => untrack(() => write)(enabled), retry: false }));
  const pending = $derived(mutation.isPending || checking);
  const failure = $derived.by((): { error: string | null; retryLabel?: string } => {
    if (saveError && !pending) return query.isError ? { error: `${notSaved(saveError).replace("Not saved", "Not confirmed")}. The server may have saved the change.`, retryLabel: "Check again" } : { error: notSaved(saveError) };
    return query.isError && !saveError ? { error: notLoaded(query.error), retryLabel: "Retry loading" } : { error: null };
  });

  function confirm() {
    attempted = null; saveError = null; saved = true;
    onConfirmed?.();
  }
  async function reconcile(retry = false) {
    checking = true;
    try {
      const result = await query.refetch({ throwOnError: true });
      if (attempted !== null && result.data?.enabled === attempted) {
        confirm();
      } else if (retry && attempted !== null && canManage) {
        const enabled = attempted;
        checking = false;
        await save(enabled);
      }
    } catch {
      // Keep the original save error and requested value until a read confirms state.
    } finally { checking = false; }
  }
  async function save(enabled: boolean) {
    if (!canManage || pending) return;
    attempted = enabled; saveError = null; saved = false;
    await client.cancelQueries({ queryKey: [...queryKey] });
    try {
      const next = await mutation.mutateAsync(enabled);
      client.setQueryData([...queryKey], next);
      if (next.enabled !== enabled) throw new Error("the server returned a different value");
      confirm();
    } catch (error) {
      saveError = error;
      await reconcile();
    }
  }
</script>

{#if !canRead}
  <SettingsRow {id} {label} {description} value="No access">
    {#snippet note()}<p class="text-body-sm text-muted-foreground">Seeing this needs <code class="font-mono text-caption">{readPermission}</code>.</p>{/snippet}
  </SettingsRow>
{:else}
  {#snippet toggle()}
    <!-- Bound to the confirmed value: a save that is not confirmed never leaves the switch ahead of the server. -->
    <Switch id="{id}-toggle" bind:checked={() => query.data?.enabled ?? false, () => {}} disabled={!canManage || pending || query.isError} aria-describedby="{id}-help" onCheckedChange={(enabled) => void save(enabled)} />
  {/snippet}
  <!-- No switch before the server has said how it stands: a disabled one would read as "off". -->
  <SettingsRow
    {id} {label} {description} {info} labelFor={query.data ? `${id}-toggle` : undefined} descriptionId="{id}-help" {pending} {saved}
    control={query.data ? toggle : undefined} value={query.isPending ? "Loading…" : "Not available"}
    {...failure} onRetry={() => void reconcile(saveError !== null && canManage)}
  >
    {#snippet note()}
      {#if query.data}{@render extra?.(query.data)}{/if}
      {#if !canManage}<p class="text-body-sm text-muted-foreground">Changes need <code class="font-mono text-caption">{managePermission}</code>.</p>{/if}
    {/snippet}
  </SettingsRow>
{/if}
