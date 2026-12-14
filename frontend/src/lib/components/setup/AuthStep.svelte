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
  import { credentialStateOf, runnerHealthyFor, type CredentialState, type SetupStatus } from "#lib/api/setup.ts";
  import { useFleetEngines } from "#lib/engines/fleet-engines.ts";

  type Props = {
    engines: AuthEngine[];
    status: SetupStatus;
  };

  let { engines: chosen, status }: Props = $props();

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
  const stateOf = (engine: AuthEngine): CredentialState => credentialStateOf(status, engine);
  // The runner's health for this engine only, never a credential's verdict (SETUP-01).
  const runnerHealthy = (engine: AuthEngine): boolean => runnerHealthyFor(status, engine);

  /** One badge per stored-credential state (SETUP-06); only a failure needs the operator. */
  const BADGES: Record<CredentialState, { label: string; variant: "success" | "outline" | "secondary" | "danger" }> = {
    verified: { label: "Verified", variant: "success" },
    pending: { label: "Waiting for check", variant: "secondary" },
    failed: { label: "Sign-in failed", variant: "danger" },
    none: { label: "Not connected yet", variant: "outline" },
  };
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
      Each credential is checked with the provider before it is stored, so a bad value fails
      here instead of on a host later. Paste or upload one below, then continue.
    </p>

    {#each engines as engine (engine)}
      {@const state = stateOf(engine)}
      <section class="rounded-md border p-[min(1rem,5vw)]" data-testid="setup-auth-{engine}">
        <header class="mb-3 flex flex-wrap items-center justify-between gap-2">
          <h3 class="text-body font-medium">{label(engine)}</h3>
          <Badge variant={BADGES[state].variant}>{BADGES[state].label}</Badge>
        </header>

        {#if state === "verified"}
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
                runnerHealthy={runnerHealthy(engine)}
                hideActions
              />
            </div>
          </details>
        {:else}
          {#if state === "pending"}
            <p class="mb-3 text-body text-muted-foreground">
              A {label(engine)} credential is stored and waits for its check with the provider. Nothing
              to do unless you want to replace it.
            </p>
          {:else if state === "failed"}
            <p class="mb-3 text-body text-muted-foreground">
              The stored {label(engine)} credential failed its check with the provider, usually because
              the sign-in expired or was revoked. Sign in again to replace it.
            </p>
          {/if}
          <SeedAuthPanel
            bind:this={panels[engine]}
            allowedEngines={[engine]}
            defaultEngine={engine}
            runnerHealthy={runnerHealthy(engine)}
            preferSignIn={state === "failed"}
            hideActions
          />
        {/if}
      </section>
    {/each}
  </div>
{/if}
