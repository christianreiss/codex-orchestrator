<script lang="ts">
  /** The engine's CLI on the hosts: which version the fleet installs, what the hosts report and the newest release. */
  import { untrack } from "svelte";
  import { useQueryClient } from "@tanstack/svelte-query";
  import RefreshCw from "@lucide/svelte/icons/refresh-cw";
  import { resolve } from "$app/paths";
  import { engineInstallCounts, overviewQuery } from "#lib/api/overview.ts";
  import { autoUpdateQuery, engineVersionMutation, versionsCheckQueryKey, versionsQuery, type VersionEngine } from "#lib/api/settings.ts";
  import type { CodexVersionsCheckResult } from "#lib/api/types.ts";
  import { DraftGuard, EditorForm, IconAction, ListRow, RowList, SegmentedControl, SettingsGroup, SettingsRow, Timestamp } from "#lib/components/page/index.ts";
  import { FormField } from "#lib/components/ui/form-field/index.ts";
  import { Input } from "#lib/components/ui/input/index.ts";
  import { engineLabel } from "#lib/constants/engines.ts";
  import { authStore } from "#lib/stores/auth.ts";
  import { supportsCli } from "#lib/utils/cli-version.ts";
  import { ENGINE_VERSION_CONFIG, versionPolicy } from "./engine-version-config";

  let { engine }: { engine: VersionEngine } = $props();
  // Mounted once per engine; it never changes engine in place.
  const which = untrack(() => engine);
  const cfg = ENGINE_VERSION_CONFIG[which];
  const label = engineLabel(which);
  const canManage = $derived($authStore.can("settings.manage"));
  const qc = useQueryClient();
  const query = versionsQuery(() => canManage);
  const overview = overviewQuery();
  const autoUpdate = autoUpdateQuery();

  const summary = $derived(query.data?.[cfg.summary] ?? null);
  const policy = $derived(summary ? versionPolicy(summary) : null);
  /** What the server holds, as the write takes it: "latest", a version, or nothing chosen. */
  const stored = $derived(policy ? (policy.mode === "exact" ? policy.version : policy.mode ?? "") : null);
  let mode = $state<"latest" | "exact" | null>(null);
  let version = $state("");
  let left = $state(false);
  let baseline = $state<string | null>(null);
  const draft = $derived(mode === "exact" ? version.trim() : mode ?? "");
  const dirty = $derived(baseline !== null && draft !== baseline);
  const valid = $derived(mode !== "exact" || /^\d+\.\d+\.\d+(?:[-+][\w.-]+)?$/.test(draft));
  function adopt(value: string) {
    mode = value === "latest" ? "latest" : value ? "exact" : null;
    version = value === "latest" ? "" : value;
    baseline = value;
    left = false;
  }
  $effect(() => { const next = stored; untrack(() => { if (next !== null && !dirty) adopt(next); }); });

  const save = engineVersionMutation(which, {
    onSuccess: (lock) => {
      // On screen at once: the read that confirms it asks the release sources first and takes a while.
      const pin = lock?.locked_version ?? null;
      qc.setQueryData<CodexVersionsCheckResult>(versionsCheckQueryKey, (data) => data && {
        ...data, [cfg.summary]: { ...data[cfg.summary], client_version_lock: pin, client_version_enforce_exact: pin !== null, ...(pin ? {} : { client_version: "latest" }) },
      });
      adopt(pin ?? "latest");
    },
  });

  const release = $derived.by(() => {
    const checked = query.data?.[cfg.available];
    if (checked?.version) return { version: checked.version, at: checked.fetched_at ?? checked.updated_at as string | null | undefined, failing: Boolean(checked.cached) };
    const known = overview.data?.versions;
    return {
      version: known?.[`${cfg.overview}_version_available`] as string | null | undefined,
      at: known?.[`${cfg.overview}_version_checked_at`] as string | null | undefined,
      failing: Boolean(known?.[`${cfg.overview}_version_stale`]),
    };
  });

  const hosts = (n: number) => `${n} ${n === 1 ? "host" : "hosts"}`;
  /** Hosts that report this CLI, and all hosts, as the server counts them; null while it has not said. */
  const installed = $derived(engineInstallCounts(overview.data?.version_distribution)?.[which] ?? null);
  const total = $derived(overview.data?.totals?.hosts ?? null);
  const coverage = $derived(installed === null || total === null ? (overview.isPending ? "Loading…" : "Not available") : total ? `On ${installed} of ${hosts(total)}` : "No hosts yet");
  /** The versions they report, most hosts first. */
  const reports = $derived(overview.data?.version_distribution?.[which]?.filter((item) => item.version !== "unknown") ?? []);
  const target = $derived(policy?.mode === "latest" ? release.version : policy?.version);
  const behind = (reported: string) => Boolean(target) && (policy?.mode === "exact" ? reported !== target : !supportsCli(reported, target));
  const off = $derived(reports.filter((item) => behind(item.version)).reduce((sum, item) => sum + item.count, 0));
  const word = $derived(policy?.mode === "exact" ? "on another version" : "behind");
</script>

{#snippet versions()}
  <RowList label="Installed {label} versions" class="mx-0">
    {#each reports as item (item.version)}
      <ListRow title={item.version} mono href={resolve(`hosts?q=${encodeURIComponent(item.version)}`)} class="min-h-10 py-2">
        {#snippet after()}{#if behind(item.version)}<span class="text-body-sm text-muted-foreground">{word}</span>{/if}{/snippet}
        {#snippet trailing()}{hosts(item.count)}{/snippet}
      </ListRow>
    {/each}
  </RowList>
{/snippet}

{#snippet editor()}
  {#if policy}
    <EditorForm label="{label} fleet version" onSave={() => save.mutate(draft)} onReset={() => { adopt(stored ?? ""); save.reset(); }} {dirty} {valid} conflict={dirty && stored !== baseline}
      disabled={!canManage} pending={save.isPending} saved={save.isSuccess} error={save.error}>
      <SegmentedControl label="Fleet version" value={mode ?? ""} options={[{ value: "latest", label: "Latest" }, { value: "exact", label: "Pinned" }]}
        disabled={!canManage || save.isPending} onChange={(value) => { mode = value === "exact" ? "exact" : "latest"; }} />
      {#if mode === "exact"}
        <FormField id="{which}-version-exact" label="Version" hint={cfg.minVersion && `${cfg.minVersion} or newer`} error={left && !valid ? `Enter a version like ${cfg.example}.` : undefined}>
          {#snippet children(f)}<Input id="{which}-version-exact" class="w-40 font-mono" bind:value={version} placeholder={cfg.example} autocomplete="off" spellcheck={false} disabled={!canManage || save.isPending} onblur={() => (left = true)} aria-invalid={f.invalid} aria-describedby={f.describedBy} />{/snippet}
        </FormField>
      {/if}
    </EditorForm>
  {/if}
{/snippet}

<DraftGuard {dirty} preserveOnSamePath />
<SettingsGroup id="{which}-version" title="Version">
  <SettingsRow
    label="Fleet version" value={policy?.text ?? (!canManage ? "No access" : query.isLoading ? "Loading…" : "Not available")} {dirty} disabled={!policy}
    error={query.isError && !policy ? `Could not load the fleet version: ${query.error.message}` : null} onRetry={() => void query.refetch()} retryLabel="Retry version selection"
    children={canManage || policy ? editor : undefined}
  >
    {#snippet info()}
      <p>Latest installs every new release. A pinned version is installed exactly, also over a newer one.</p>
      <p>A host can keep its own version.</p>
    {/snippet}
    {#snippet note()}
      {#if autoUpdate.data?.enabled === false}<p class="text-body-sm text-muted-foreground">Automatic updates are off, so hosts change only when someone updates them.</p>{/if}
    {/snippet}
  </SettingsRow>

  <SettingsRow
    label="Installed" value={coverage} description={!reports.length || !target ? undefined : off ? `${hosts(off)} ${word}` : policy?.mode === "exact" ? "All on the pinned version" : "All up to date"}
    error={overview.isError ? `${overview.data ? "Could not refresh" : "Could not load"} the installed versions: ${overview.error.message}` : null} onRetry={() => void overview.refetch()} retryLabel="Retry installed versions"
    children={reports.length ? versions : undefined}
  />

  <SettingsRow label="Newest release" error={query.isError && policy ? `The check failed: ${query.error.message}` : null}>
    {#snippet note()}
      <p class="text-body-sm text-muted-foreground" aria-live="polite">
        {#if query.isFetching}Checking…{:else if release.at}{release.failing ? "Found" : "Checked"} <Timestamp value={release.at} live />{release.failing ? "; the last check got no answer" : ""}{:else if !overview.isPending}Not checked yet{/if}
      </p>
    {/snippet}
    {#snippet control()}
      <span class="font-mono text-body-sm text-muted-foreground">{release.version ?? "—"}</span>
      {#if canManage}
        <IconAction label="Check for updates" size="sm" onclick={() => { if (!query.isFetching) void query.refetch(); }}><RefreshCw class={query.isFetching ? "animate-spin" : ""} aria-hidden="true" /></IconAction>
      {/if}
    {/snippet}
  </SettingsRow>
</SettingsGroup>
