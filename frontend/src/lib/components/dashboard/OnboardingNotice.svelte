<script lang="ts">
  /**
   * Resume entry point for the first-run wizard, shown only while setup is
   * incomplete.
   *
   * Hidden once the wizard is completed or explicitly dismissed, so declining
   * every optional module does not leave a permanent nag: half the wizard is
   * opt-ins, and "no" is a finished answer. The one exception is fleet
   * defaults: until that row exists skills, memory, projects and secrets are
   * all dark, so the notice stays until it is saved. It carries no Dismiss then,
   * and once the wizard is finished it shrinks to that one item.
   *
   * Every item links to where it gets done; Resume opens the earliest wizard
   * step that still has something open.
   */
  import { Button } from "#lib/components/ui/button/index.ts";
  import { Notice } from "#lib/components/page/index.ts";
  import ListChecks from "@lucide/svelte/icons/list-checks";
  import { resolve } from "$app/paths";
  import { useQueryClient } from "@tanstack/svelte-query";
  import { SETUP_STEPS, createSetupWizardMutation, setupStatusQuery, stepForAction } from "#lib/api/setup.ts";

  const qc = useQueryClient();
  const setup = setupStatusQuery();
  const dismiss = createSetupWizardMutation(qc);

  const wizard = $derived(setup.data?.wizard ?? null);
  const finished = $derived(Boolean(wizard?.completed_at || wizard?.dismissed_at));
  const pending = $derived(setup.data?.next_actions.filter((action) => !action.complete) ?? []);
  const defaultsOpen = $derived(pending.some((action) => action.id === "fleet_defaults"));
  const visible = $derived((!finished && pending.length > 0) || defaultsOpen);
  const defaultsOnly = $derived(finished && defaultsOpen);
  const shown = $derived(defaultsOnly ? pending.filter((action) => action.id === "fleet_defaults") : pending);
  const started = $derived(Boolean(wizard?.last_step));

  /**
   * Server hrefs are absolute and already carry the SPA base (`/admin/...`).
   * Re-root them on `paths.base` so a different base still resolves.
   */
  function toAppHref(href: string): string {
    if (/^https?:\/\//i.test(href)) return href;
    const relative = href.startsWith("/admin/") || href === "/admin" ? href.slice("/admin".length) : href;
    return resolve(`${(relative.startsWith("/") ? relative : `/${relative}`).slice(1)}`);
  }

  const resumeStep = $derived.by(() => {
    const steps = pending
      .map((action) => stepForAction(action.id))
      .filter((step) => step !== null)
      .sort((a, b) => SETUP_STEPS.indexOf(a) - SETUP_STEPS.indexOf(b));
    return steps[0] ?? wizard?.last_step ?? null;
  });
  const resumeHref = $derived(resumeStep ? resolve(`setup?step=${resumeStep}`) : resolve("setup"));
</script>

{#if visible}
  <Notice icon={ListChecks} title={defaultsOnly ? "Save fleet defaults" : started ? "Resume setup" : "Finish setting up"} description={defaultsOnly ? "Skills, memory, projects and secrets stay off until this is saved." : "The console works, but these are still open."}>
    {#snippet action()}
      {#if !finished && !defaultsOpen}<Button variant="ghost" size="sm" disabled={dismiss.isPending} onclick={() => dismiss.mutate({ dismissed: true })}>Dismiss</Button>{/if}
      {#if defaultsOnly}<Button variant="outline" size="sm" href={resolve("setup?step=defaults")}>Save fleet defaults</Button>
      {:else}<Button variant="outline" size="sm" href={resumeHref}>{started ? "Resume setup" : "Open the setup wizard"}</Button>{/if}
    {/snippet}
    <ul class="mt-1.5 flex flex-wrap gap-x-4 gap-y-1 text-body-sm">
      {#each shown as action (action.id)}<li><a href={toAppHref(action.href)} class="rounded-sm underline decoration-border underline-offset-4 outline-hidden hover:decoration-current focus-visible:ring-2 focus-visible:ring-ring">{action.label}</a></li>{/each}
    </ul>
  </Notice>
{/if}
