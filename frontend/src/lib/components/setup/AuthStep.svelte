<script lang="ts">
  import { engineLabel } from "#lib/constants/engines.ts";
  /**
   * Provider auth for whichever engines the previous step selected.
   *
   * With both engines chosen this shows one panel per engine, each with its own
   * verified/pending state, because they are independent credentials with
   * independent failure modes.
   *
   * The panels' own Upload buttons are hidden: the wizard footer calls
   * `submit()`, which uploads whatever has been pasted and holds position on a
   * failure so the operator sees it.
   */
  import { Alert, AlertDescription, AlertTitle } from "#lib/components/ui/alert/index.ts";
  import { Badge } from "#lib/components/ui/badge/index.ts";
  import SeedAuthPanel from "./SeedAuthPanel.svelte";
  import type { AuthEngine } from "#lib/api/auth.ts";
  import { useFleetEngines } from "#lib/engines/fleet-engines.ts";

  type Props = {
    engines: AuthEngine[];
    canonical: { codex: boolean; claude: boolean; grok?: boolean; kimi?: boolean };
    runnerHealthy: boolean;
  };

  let { engines: chosen, canonical, runnerHealthy }: Props = $props();

  // Seeding a fleet-disabled engine is refused by the server, so only engines
  // still on get a panel; the rest are named below instead.
  const fleet = useFleetEngines();
  const engines = $derived(chosen.filter((engine) => $fleet.isEnabled(engine)));
  const skipped = $derived(chosen.filter((engine) => !$fleet.isEnabled(engine)));

  let panels = $state<Record<AuthEngine, SeedAuthPanel | null>>({ codex: null, claude: null, grok: null, kimi: null });

  export function isBusy(): boolean {
    return engines.some((engine) => panels[engine]?.isBusy() ?? false);
  }

  /** Whether Continue will upload something. */
  export function hasPendingInput(): boolean {
    return engines.some((engine) => panels[engine]?.hasPendingInput() ?? false);
  }

  /** Uploads every panel with pasted content. False holds the wizard in place. */
  export async function submit(): Promise<boolean> {
    let ok = true;
    for (const engine of engines) {
      const panel = panels[engine];
      if (!panel?.hasPendingInput()) continue;
      const outcome = await panel.submit();
      if (outcome === "failed" || outcome === "error") ok = false;
    }
    return ok;
  }

  const label = (engine: AuthEngine) => engineLabel(engine);
  const verified = (engine: AuthEngine) => Boolean(canonical[engine]);
</script>

{#if skipped.length > 0}
  <Alert variant="warning" class="mb-4">
    <AlertTitle>{skipped.map(label).join(" and ")} {skipped.length === 1 ? "is" : "are"} disabled fleet-wide</AlertTitle>
    <AlertDescription>
      Credentials cannot be seeded while an engine is off. Turn it back on under Engines, then seed it
      from Providers › Accounts.
    </AlertDescription>
  </Alert>
{/if}

{#if engines.length === 0}
  <Alert>
    <AlertTitle>No engines selected</AlertTitle>
    <AlertDescription>
      Nothing to seed. Everything else still gets configured, and you can add credentials
      later from Providers → Accounts → Add account.
    </AlertDescription>
  </Alert>
{:else}
  <div class="space-y-6">
    <p class="text-body text-muted-foreground">
      One credential per engine serves the whole fleet. Each is checked with the provider
      before it is stored, so a bad value fails here instead of on a host later. Paste it
      below and press <strong>Save and continue</strong>.
    </p>

    {#each engines as engine (engine)}
      <section class="rounded-md border p-4">
        <header class="mb-3 flex items-center justify-between gap-2">
          <h3 class="text-body font-medium">{label(engine)}</h3>
          {#if verified(engine)}
            <Badge variant="success">Verified</Badge>
          {:else}
            <Badge variant="outline">Not seeded</Badge>
          {/if}
        </header>

        {#if verified(engine)}
          <p class="text-body text-muted-foreground">
            A verified canonical credential is already stored. Upload again only to replace
            it.
          </p>
          <details class="mt-3">
            <summary class="cursor-pointer text-body-sm text-muted-foreground hover:text-foreground">
              Replace {label(engine)} credentials
            </summary>
            <div class="pt-3">
              <SeedAuthPanel
                bind:this={panels[engine]}
                allowedEngines={[engine]}
                defaultEngine={engine}
                {runnerHealthy}
                hideActions
              />
            </div>
          </details>
        {:else}
          <SeedAuthPanel
            bind:this={panels[engine]}
            allowedEngines={[engine]}
            defaultEngine={engine}
            {runnerHealthy}
            hideActions
          />
        {/if}
      </section>
    {/each}
  </div>
{/if}
