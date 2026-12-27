<script lang="ts">
  /**
   * One sign-in per chosen engine, each a row that says where it stands and opens its panel. One panel is
   * open at a time; a folded one keeps what was typed, and Continue uploads whatever is pasted in any of
   * them. A failed upload holds the wizard on the step.
   */
  import { untrack } from "svelte";
  import { createQuery } from "@tanstack/svelte-query";
  import Check from "@lucide/svelte/icons/check";
  import ChevronDown from "@lucide/svelte/icons/chevron-down";
  import type { AuthEngine } from "#lib/api/auth.ts";
  import { loginKeys, loginsApi } from "#lib/api/logins.ts";
  import { credentialStateOf, runnerHealthyFor, type CredentialState, type SetupStatus } from "#lib/api/setup.ts";
  import EngineMark from "#lib/components/engines/EngineMark.svelte";
  import { Notice, Panel, StateBlock } from "#lib/components/page/index.ts";
  import { engineLabel } from "#lib/constants/engines.ts";
  import { useFleetEngines } from "#lib/engines/fleet-engines.ts";
  import { cn } from "#lib/utils/cn.ts";
  import SeedAuthPanel from "./SeedAuthPanel.svelte";

  type Props = { engines: AuthEngine[]; status: SetupStatus };
  let { engines: chosen, status }: Props = $props();

  // The server refuses a sign-in for an engine that is off, so only the others get a row.
  const fleet = useFleetEngines();
  const engines = $derived(chosen.filter((engine) => $fleet.isEnabled(engine)));
  const off = $derived(chosen.filter((engine) => !$fleet.isEnabled(engine)));
  // The panels put "Sign in here" first when the server offers it, judged once when they appear.
  const logins = createQuery(() => ({ queryKey: loginKeys.overview(), queryFn: loginsApi.overview, retry: false }));

  let panels = $state<Record<AuthEngine, SeedAuthPanel | null>>({ codex: null, claude: null, grok: null, kimi: null });

  export function isBusy(): boolean {
    return engines.some((engine) => panels[engine]?.isBusy() ?? false);
  }
  /** Whether Continue will upload something. */
  export function hasPendingInput(): boolean {
    return engines.some((engine) => panels[engine]?.hasPendingInput() ?? false);
  }
  /** Uploads every panel with pasted content. False holds the wizard in place, at the panel that failed. */
  export async function submit(): Promise<boolean> {
    let ok = true;
    for (const engine of engines) {
      const panel = panels[engine];
      if (!panel?.hasPendingInput()) continue;
      const outcome = await panel.submit();
      if (outcome !== "failed" && outcome !== "error") continue;
      if (ok) open = engine;
      ok = false;
    }
    return ok;
  }

  const stateOf = (engine: AuthEngine): CredentialState => credentialStateOf(status, engine);
  const wanting = (engine: AuthEngine): boolean => stateOf(engine) === "none" || stateOf(engine) === "failed";
  const WORDS: Record<CredentialState, string> = { verified: "Verified", pending: "Waiting for check", failed: "Sign-in failed", none: "Not connected yet" };

  let open = $state<AuthEngine | null>(untrack(() => engines.find(wanting) ?? null));
  // Once an engine is connected, the next one that still needs a sign-in opens.
  let seen = untrack(() => new Set(engines.filter((engine) => !wanting(engine))));
  $effect(() => {
    const done = new Set(engines.filter((engine) => !wanting(engine)));
    untrack(() => {
      if (open && done.has(open) && !seen.has(open) && !panels[open]?.hasPendingInput()) open = engines.find(wanting) ?? open;
      seen = done;
    });
  });
</script>

{#if off.length > 0}
  <div class="mb-4"><Notice title="{off.map(engineLabel).join(' and ')} {off.length === 1 ? 'is' : 'are'} switched off" description="Switch it on under Settings › Engines, then sign in under Accounts." /></div>
{/if}

{#if engines.length === 0}
  <p class="text-body text-muted-foreground">Nothing to connect. Accounts takes a sign-in at any time.</p>
{:else if logins.isLoading}
  <StateBlock state="loading" rows={engines.length} message="Loading sign-ins" />
{:else}
  <Panel>
    {#each engines as engine (engine)}
      {@const credential = stateOf(engine)}
      {@const shown = open === engine}
      <section data-testid="setup-auth-{engine}" aria-labelledby="setup-auth-{engine}-name">
        <div class="relative flex min-h-14 flex-wrap items-center gap-x-3 gap-y-0.5 px-4 py-3 transition-colors hover:bg-muted">
          <EngineMark {engine} class="h-5 w-5" />
          <h3 id="setup-auth-{engine}-name" class="min-w-fit flex-1 text-body font-medium">
            <button type="button" class="rounded-sm text-left outline-hidden after:absolute after:inset-0 focus-visible:after:ring-2 focus-visible:after:ring-inset focus-visible:after:ring-ring" aria-expanded={shown} aria-controls="setup-auth-{engine}-panel" onclick={() => (open = shown ? null : engine)}>{engineLabel(engine)}</button>
          </h3>
          <span class={cn("flex items-center gap-1.5 text-body-sm", credential === "failed" ? "font-medium text-destructive" : credential === "verified" ? "text-foreground" : "text-muted-foreground")}>
            {#if credential === "verified"}<Check class="h-4 w-4 animate-in text-primary zoom-in-50 duration-200" aria-hidden="true" />{/if}<span>{WORDS[credential]}</span>
          </span>
          <ChevronDown class={cn("h-4 w-4 shrink-0 text-muted-foreground transition-transform duration-200 ease-operator", shown && "rotate-180")} aria-hidden="true" />
          {#if credential === "failed"}<p class="basis-full pl-8 text-body-sm text-muted-foreground">The stored sign-in failed its check with the provider. Sign in again to replace it.</p>{/if}
          <!-- The runner's own health for this engine, never a stored credential's verdict (SETUP-01). -->
          {#if !runnerHealthyFor(status, engine)}<p class="basis-full pl-8 text-body-sm text-warning">The auth runner cannot check {engineLabel(engine)} credentials, so none can be stored. Repair it under Infrastructure first.</p>{/if}
        </div>
        <!-- Folded, not removed: a pasted credential survives a look at another engine. -->
        <div id="setup-auth-{engine}-panel" class={cn("grid transition-[grid-template-rows] duration-200 ease-operator", shown ? "grid-rows-[1fr]" : "grid-rows-[0fr]")}>
          <div class={cn("min-h-0 overflow-hidden transition-[visibility] duration-200", !shown && "invisible")}>
            <div class="px-4 pb-5 pt-1">
              {#if credential === "verified"}<p class="mb-3 text-body-sm text-muted-foreground">A new sign-in replaces the stored one.</p>{/if}
              <SeedAuthPanel bind:this={panels[engine]} allowedEngines={[engine]} defaultEngine={engine} preferSignIn={credential === "failed"} hideActions />
            </div>
          </div>
        </div>
      </section>
    {/each}
  </Panel>
{/if}
