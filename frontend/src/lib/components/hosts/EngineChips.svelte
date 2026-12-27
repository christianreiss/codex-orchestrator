<script lang="ts">
  /**
   * The engines a host runs, as their logos (`names` writes them out). No chip, dot or warning colour:
   * drift, missing credentials and old versions repair themselves on the host's
   * next run and are not calls to action. The readiness state and versions stay
   * in the accessible label and `title` (role=img, `data-state`) so keyboard
   * users and tests can still reach them.
   */
  import { ENGINE_META } from "#lib/constants/engines.ts";
  import EngineMark from "#lib/components/engines/EngineMark.svelte";
  import { useFleetEngines } from "#lib/engines/fleet-engines.ts";
  import type { HostDetail, HostListItem, HostEngineReadinessReason } from "#lib/api/types.ts";
  import { hostEngines } from "#lib/api/hosts.ts";

  let { host, names = false }: { host: HostListItem | HostDetail; names?: boolean } = $props();
  const fleet = useFleetEngines();
  // A switched-off engine is not part of the fleet: it is left out even
  // though the host keeps the assignment for a later re-enable.
  const assigned = $derived(hostEngines(host).filter((engine): engine is keyof typeof ENGINE_META => engine in ENGINE_META && $fleet.isEnabled(engine)));

  const reasons: Record<HostEngineReadinessReason, string> = {
    not_assigned: "not assigned", fleet_disabled: "disabled fleet-wide", auth_missing: "auth missing",
    cli_unknown: "CLI version or target unknown", cli_outdated: "CLI not at target version",
    wrapper_unknown: "wrapper version or target unknown", wrapper_outdated: "wrapper not at target version",
  };

  function describe(engine: keyof typeof ENGINE_META) {
    const readiness = host.engine_readiness?.[engine];
    const description = !readiness ? "status unknown"
      : readiness.state === "ready" ? "ready"
      : readiness.reasons.map((reason) => reasons[reason] ?? reason).join(", ");
    const versions = readiness
      ? ` · CLI ${readiness.cli_version ?? "unknown"} / target ${readiness.cli_target ?? "unknown"} · cxx ${readiness.wrapper_version ?? "unknown"} / target ${readiness.wrapper_target ?? "unknown"}`
      : "";
    return { state: readiness?.state ?? "attention", label: `${ENGINE_META[engine].label}: ${description}${versions}` };
  }
</script>

<span class={names ? "inline-flex flex-wrap items-center gap-x-3 gap-y-1" : "inline-flex items-center gap-2"}>
  {#each assigned as engine (engine)}
    {@const info = describe(engine)}
    <span role="img" aria-label={info.label} title={info.label} data-engine={engine} data-state={info.state} class="inline-flex items-center gap-1.5 text-body-sm"><EngineMark {engine} class="h-4 w-4" />{#if names}{ENGINE_META[engine].label}{/if}</span>
  {:else}
    <span class="text-body-sm text-muted-foreground">None</span>
  {/each}
</span>
