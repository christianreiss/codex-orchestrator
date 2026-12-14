<script lang="ts">
  import { createMutation, createQuery } from "@tanstack/svelte-query";
  import { resolve } from "$app/paths";
  import { page } from "$app/state";
  import { toast } from "svelte-sonner";
  import { api } from "#lib/api/client.ts";
  import { emptyScope, type Config, type Scope } from "#lib/api/connectors.ts";
  import { Section, StateBlock } from "#lib/components/page/index.ts";
  import { Button } from "#lib/components/ui/button/index.ts";
  import ScopeEditor from "./ScopeEditor.svelte";
  /** The OAuth consent step of a chat app's connection request (`?request=`). */
  let { c }: { c: Config } = $props();
  let approving = $state(true);
  let consentScope = $state(emptyScope());
  let reviewed = $state<{
    scope: Scope;
    operations: string[];
    input: string;
    request: string | null;
  } | null>(null);
  const preview = createMutation(() => ({
    mutationFn: (input: {
      scope: Scope;
      fingerprint: string;
      request: string | null;
    }) =>
      api.post<{ scope: Scope; operations: string[] }>(
        "/admin/connectors/preview",
        input.scope,
      ),
    onSuccess: (data, input) => {
      if (
        input.request === request &&
        input.fingerprint === JSON.stringify(consentScope)
      )
        reviewed = {
          ...data,
          input: input.fingerprint,
          request: input.request,
        };
    },
    onError: (e: Error) => {
      toast.error(e.message);
    },
  }));
  function review() {
    const scope = JSON.parse(JSON.stringify(consentScope)) as Scope;
    preview.mutate({ scope, fingerprint: JSON.stringify(scope), request });
  }
  const request = $derived(page.url.searchParams.get("request"));
  const isReviewed = $derived(!!reviewed && reviewed.request === request && reviewed.input === JSON.stringify(consentScope));
  /** Why "Authorize connection" is disabled, so the button is never silent (check 4). */
  const authorizeBlock = $derived(!c.policy.enabled ? "Connector access is off in the administrator policy." : !isReviewed ? "Review the effective permissions first." : null);
  const consent = createQuery(
    () => {
      const id = request;
      return {
        queryKey: ["connectors", "consent", id],
        enabled: !!id,
        queryFn: () =>
          api.get<{ client: { name: string; provider: string }; csrf: string }>(
            `/admin/connectors/consent/${id}`,
          ),
      };
    },
  );
  const approve = createMutation(() => ({
    mutationFn: (approved: boolean) =>
      api.post<{ redirect: string }>(`/admin/connectors/consent/${request}`, {
        csrf: consent.data?.csrf,
        scope: reviewed?.scope ?? consentScope,
        approve: approved,
      }),
    onSuccess: (data) => window.location.assign(data.redirect),
    onError: (e: Error) => {
      toast.error(e.message);
    },
  }));
</script>

<Section
  title="Authorize connection"
  description="Permissions are limited by your account and the administrator policy. New access always needs fresh consent."
>
  {#if consent.error}<StateBlock state="error" cause={consent.error} message={`Could not load this authorization request: ${consent.error.message}`}>
      {#snippet action()}<Button variant="outline" href={resolve("connectors")}>Return to connectors</Button>{/snippet}
    </StateBlock>
  {:else if consent.data}
    <p class="mb-4">
      Client: <strong>{consent.data.client.name}</strong> ({consent.data
        .client.provider}). This name is supplied by the OAuth client; it
      is not proof of provider identity.
    </p>
    <fieldset disabled={approve.isPending}>
      <legend class="font-medium">Requested permissions</legend>
      <ScopeEditor
        bind:value={consentScope}
        hosts={c.hosts}
        projects={c.projects}
      />
      <Button
        class="mt-4"
        variant="outline"
        disabled={preview.isPending}
        onclick={review}>Review effective permissions</Button
      >
      {#if reviewed && reviewed.request === request && reviewed.input === JSON.stringify(consentScope)}<p
          class="mt-3"
          role="status"
        >
          Effective access: {reviewed.operations.length} tools; {reviewed
            .scope.hosts.length} hosts; {reviewed.scope.projects.length} projects.
          {reviewed.scope.global
            ? "Includes fleet-wide data."
            : "No fleet-wide data."}
        </p>
        <p class="break-words text-body-sm">
          {reviewed.operations.join(", ") ||
            "No tools permitted by the current policy."}
        </p>{/if}
      {#if preview.error}<p class="mt-2 text-destructive" role="alert">
          Permission review failed: {preview.error.message}. Your
          selections are retained; retry the review.
        </p>{/if}
      {#if approve.error}<p class="mt-2 text-destructive" role="alert">
          Authorization failed: {approve.error.message}. Your selections
          are retained.
        </p>{/if}
      <div class="mt-4 flex gap-2">
        <Button
          disabled={approve.isPending || authorizeBlock !== null}
          aria-describedby={authorizeBlock ? "authorize-block" : undefined}
          onclick={() => { approving = true; approve.mutate(true); }}
          >Authorize connection</Button
        ><Button
          variant="outline"
          disabled={approve.isPending}
          onclick={() => { approving = false; approve.mutate(false); }}>Deny</Button
        >
      </div>
      {#if authorizeBlock}<p id="authorize-block" class="mt-2 text-body-sm text-muted-foreground">{authorizeBlock}</p>{/if}
    </fieldset>
    {#if approve.isPending}<p class="mt-2" role="status">
        {approving ? "Authorizing reviewed permissions…" : "Denying connection…"}
      </p>{/if}
  {:else}<StateBlock state="loading" rows={3} message="Loading authorization request" />{/if}
</Section>
