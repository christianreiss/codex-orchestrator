<script lang="ts">
  /**
   * Per switched-on engine: how many hosts report its CLI and the latest upstream release. Switches
   * live on Engines. The release lookups run together, so their age is said once under the table
   * (the oldest one); a row names its own check only when that lookup is failing ("stale").
   */
  import * as Table from "#lib/components/ui/table/index.ts";
  import { ENGINE_META, type Engine } from "#lib/constants/engines.ts";
  import { engineInstallCounts, type OverviewResponse } from "#lib/api/overview.ts";
  import { useFleetEngines } from "#lib/engines/fleet-engines.ts";
  import { Skeleton } from "#lib/components/ui/skeleton/index.ts";
  import { StateBlock, Timestamp } from "#lib/components/page/index.ts";
  import { releaseCheck } from "./engine-releases";

  let { overview, loading = false }: { overview: OverviewResponse | undefined; loading?: boolean } = $props();
  const fleet = useFleetEngines();

  const distribution = $derived(overview?.version_distribution);
  const counts = $derived(engineInstallCounts(distribution));
  const total = $derived(overview?.totals?.hosts);
  /** Hosts that reported no CLI version for any engine. */
  const noVersion = $derived(
    distribution?.install_combinations
      ? distribution.install_combinations.filter((item) => item.engines.length === 0).reduce((sum, item) => sum + item.count, 0)
      : counts?.grok == null && counts?.kimi == null ? distribution?.install?.neither : undefined,
  );

  function latest(engine: Engine): { version: string | null; checked: ReturnType<typeof releaseCheck> } {
    const v = overview?.versions;
    const prefix = engine === "codex" ? "cdx" : engine;
    return {
      version: (v?.[`${prefix}_version_available`] as string | null | undefined) ?? null,
      checked: releaseCheck(v?.[`${prefix}_version_checked_at`] as string | null | undefined, Boolean(v?.[`${prefix}_version_stale`])),
    };
  }
  /** The oldest release lookup among the shown engines: the table is only as current as that. */
  const oldestCheck = $derived($fleet.enabled.map((engine) => latest(engine).checked?.at).filter((at): at is string => Boolean(at)).sort()[0] ?? null);
</script>

{#if $fleet.enabled.length === 0}
  <StateBlock state="disabled" message="All engines are disabled fleet-wide" description="Enable an engine under Configure engines to see its installed versions." />
{:else if loading}
  <Skeleton class="h-24 w-full" />
{:else if !overview || !counts || total == null}
  <StateBlock state="empty" message="Engine coverage is unavailable until a fleet snapshot loads." />
{:else if total === 0}
  <StateBlock state="empty" message="Register a host to start building your fleet." description="Engine coverage appears after hosts report their versions." />
{:else}
  <div class="overflow-x-auto rounded-md border">
    <Table.Root>
      <Table.Caption class="sr-only">Engine installs and latest versions</Table.Caption>
      <Table.Header>
        <Table.Row>
          <Table.Head>Engine</Table.Head>
          <Table.Head>Hosts with it installed</Table.Head>
          <Table.Head>Latest version</Table.Head>
        </Table.Row>
      </Table.Header>
      <Table.Body>
        {#each $fleet.enabled as engine (engine)}
          {@const release = latest(engine)}
          {@const count = counts?.[engine]}
          <Table.Row>
            <Table.Cell>
              <span class="flex items-center gap-2 whitespace-nowrap font-medium">
                <span class="h-2 w-2 rounded-full {ENGINE_META[engine].color}" aria-hidden="true"></span>{ENGINE_META[engine].label}
              </span>
            </Table.Cell>
            <Table.Cell class="tabular-nums">
              {#if count != null && total != null}
                {count} of {total}
                <span class="text-body-sm text-muted-foreground">({total ? Math.round((count / total) * 100) : 0}%)</span>
              {:else}<span class="text-muted-foreground">No data</span>{/if}
            </Table.Cell>
            <Table.Cell>
              <span class="font-mono">{release.version ?? "—"}</span>
              {#if release.checked?.stale}<span class="whitespace-nowrap text-body-sm text-muted-foreground max-sm:block sm:ml-2">stale, checked <Timestamp value={release.checked.at} compact /></span>{/if}
            </Table.Cell>
          </Table.Row>
        {/each}
      </Table.Body>
    </Table.Root>
  </div>
  <p class="mt-1 text-body-sm text-muted-foreground">
    Hosts with several engines count towards each.{#if oldestCheck}{" "}Releases checked <Timestamp value={oldestCheck} compact />.{/if}{#if noVersion != null}{" "}No CLI version reported by <span class="tabular-nums">{noVersion}</span> {noVersion === 1 ? "host" : "hosts"}.{/if}
  </p>
{/if}
