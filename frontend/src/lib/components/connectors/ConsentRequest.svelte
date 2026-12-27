<script lang="ts">
  /**
   * A chat app asks for access (`?request=`): who asks, what it may do, and what that gives it. The server
   * works the answer out for exactly this choice, and only a choice it has answered for can be allowed.
   */
  import { createMutation, createQuery } from "@tanstack/svelte-query";
  import { resolve } from "$app/paths";
  import EngineMark from "#lib/components/engines/EngineMark.svelte";
  import { api } from "#lib/api/client.ts";
  import type { Config, Scope } from "#lib/api/connectors.ts";
  import { PageShell, SettingsGroup, SettingsRow, StateBlock } from "#lib/components/page/index.ts";
  import { Button } from "#lib/components/ui/button/index.ts";
  import { plural } from "#lib/verdict/verdict.ts";
  import { appName, chatApp, firstScope, offered, partValue, PARTS, type PartId } from "./connector-model.ts";
  import ScopeEditor from "./ScopeEditor.svelte";

  let { c, request }: { c: Config; request: string } = $props();

  const consent = createQuery(() => ({
    queryKey: ["connectors", "consent", request],
    queryFn: () => api.get<{ client: { name: string; provider: string }; csrf: string }>(`/admin/connectors/consent/${request}`),
  }));
  const name = $derived(consent.data?.client.name ?? "");
  const provider = $derived(appName(consent.data?.client.provider ?? ""));

  const limit = $derived(c.policy.ceiling);
  const parts = $derived(PARTS.filter((part) => offered(part.id, limit)));
  const totals = $derived({ hosts: limit.hosts.length, projects: limit.projects.length });
  let changed = $state<Scope | null>(null);
  const scope = $derived(changed ?? firstScope(limit));
  let open = $state<Partial<Record<PartId, boolean>>>({ hosts: true, projects: true });

  const choice = $derived(JSON.stringify(scope));
  const review = createQuery(() => ({
    queryKey: ["connectors", "preview", request, choice],
    queryFn: () => api.post<{ scope: Scope; operations: string[] }>("/admin/connectors/preview", JSON.parse(choice)),
    enabled: !!consent.data,
  }));
  /** The answer for what is picked right now; one for an earlier choice never gets here, its key is another. */
  const answer = $derived(review.data ?? null);

  const answering = createMutation(() => ({
    mutationFn: (approve: boolean) => api.post<{ redirect: string }>(`/admin/connectors/consent/${request}`, { csrf: consent.data?.csrf, scope: answer?.scope ?? scope, approve }),
    onSuccess: (data) => window.location.assign(data.redirect),
  }));
  const block = $derived(!c.policy.enabled ? "Connectors are off, so nothing can be connected." : review.isError || !answer ? null : answer.operations.length ? null : "Pick something it may do first.");
</script>

<PageShell title={name ? `Connect ${name}` : "Connect an app"} width="narrow">
  {#if answering.data}
    <!-- The request is gone from the server by now: asking for it again must not look like a failure. -->
    <div role="status">
      <StateBlock state="empty" message={answering.variables ? `${name} is connected` : `${name} gets no access`} description="You go back to the app now.">
        {#snippet action()}<Button variant="outline" href={answering.data?.redirect}>Back to {provider}</Button>{/snippet}
      </StateBlock>
    </div>
  {:else if consent.error}
    <StateBlock state="error" cause={consent.error} message={`Could not load this request: ${consent.error.message}`}>
      {#snippet action()}<Button variant="outline" size="sm" href={resolve("connectors")}>Back to Connectors</Button>{/snippet}
    </StateBlock>
  {:else if !consent.data}
    <StateBlock state="loading" rows={3} message="Loading the request" />
  {:else}
    <div class="flex items-start gap-3">
      <EngineMark engine={chatApp(consent.data.client.provider)?.engine ?? ""} class="mt-0.5 h-5 w-5" />
      <div class="min-w-0">
        <p class="text-body-lg"><strong class="font-semibold">{name}</strong>{name === provider ? "" : ` (${provider})`} wants to use this server with your account.</p>
        <p class="text-body-sm text-muted-foreground">The app chose this name itself: go on only if you started this just now.</p>
      </div>
    </div>
    {#if parts.length === 1}
      <StateBlock state="empty" message="Apps may do nothing yet" description="An administrator has to choose first what they may do." />
    {:else}
      <SettingsGroup title="What it may do" description="Only what an administrator allows is offered.">
        {#each parts as part (part.id)}
          <SettingsRow label={part.label} value={partValue(part.id, scope, totals)} disabled={answering.isPending} bind:open={() => open[part.id] ?? false, (next) => (open[part.id] = next)}>
            <ScopeEditor part={part.id} {scope} onChange={(next) => (changed = next)} {c} {limit} disabled={answering.isPending} />
          </SettingsRow>
        {/each}
      </SettingsGroup>
    {/if}
    <div class="space-y-4">
      <div class="min-h-11 text-body" role="status">
        {#if answering.isPending}{answering.variables ? `Connecting ${name}…` : "Denying…"}
        {:else if block}<span id="consent-block" class="text-muted-foreground">{block}</span>
        {:else if answer}<p>{name} gets {plural(answer.operations.length, "tool", "tools")}.</p><p class="font-mono text-body-sm text-muted-foreground">{answer.operations.join(", ")}</p>
        {:else if !review.isError}<span class="text-muted-foreground">Working out what this gives it…</span>{/if}
      </div>
      {#if review.isError}<StateBlock state="error" cause={review.error} message={`Could not work out what this gives it: ${review.error?.message}`} onRetry={() => void review.refetch()} />{/if}
      {#if answering.error}<StateBlock state="error" message={`Could not ${answering.variables ? "connect it" : "deny it"}: ${answering.error.message}. Your choice is kept.`} />{/if}
      <div class="flex flex-wrap gap-2">
        <Button disabled={answering.isPending || !answer || block !== null} aria-describedby={block ? "consent-block" : undefined} onclick={() => answering.mutate(true)}>Allow access</Button>
        <Button variant="outline" disabled={answering.isPending} onclick={() => answering.mutate(false)}>Deny</Button>
      </div>
    </div>
  {/if}
</PageShell>
