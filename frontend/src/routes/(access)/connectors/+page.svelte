<script lang="ts">
  import {
    createMutation,
    createQuery,
    useQueryClient,
  } from "@tanstack/svelte-query";
  import { page } from "$app/state";
  import { Input } from "$lib/components/ui/input";
  import { toast } from "svelte-sonner";
  import { api } from "$lib/api/client";
  import {
    connectorConfig,
    connectorConnections,
    emptyScope,
    type Scope,
    type Policy,
  } from "$lib/api/connectors";
  import { base } from "$app/paths";
  import { PageShell, Section, StateBlock } from "$lib/components/page";
  import { Button } from "$lib/components/ui/button";
  import { Checkbox } from "$lib/components/ui/checkbox";
  import Timestamp from "$lib/components/page/Timestamp.svelte";
  import DraftGuard from "$lib/components/page/DraftGuard.svelte";
  import ScopeEditor from "$lib/components/connectors/ScopeEditor.svelte";
  import { useFleetEngines } from "$lib/engines/fleet-engines";
  import HiddenEngineNote from "$lib/components/engines/HiddenEngineNote.svelte";
  const config = connectorConfig(),
    connections = connectorConnections(),
    client = useQueryClient();
  let approving = $state(true);
  let draft = $state<Policy | null>(null),
    consentScope = $state(emptyScope()),
    chosenApp = $state<"chatgpt" | "claude" | "grok" | "kimi">("chatgpt");
  // A chat app that fronts a switched-off engine is not offered; the policy and existing connections stay as they are.
  const fleet = useFleetEngines();
  const CHAT_APPS = [{ id: "chatgpt", name: "ChatGPT", engine: "codex" }, { id: "claude", name: "Claude", engine: "claude" }, { id: "grok", name: "Grok", engine: "grok" }, { id: "kimi", name: "Kimi Code", engine: "kimi" }] as const;
  const apps = $derived(CHAT_APPS.filter((app) => $fleet.isEnabled(app.engine)));
  const hiddenApps = $derived(CHAT_APPS.length - apps.length);
  const provider = $derived<"chatgpt" | "claude" | "grok" | "kimi">(apps.some((app) => app.id === chosenApp) ? chosenApp : (apps[0]?.id ?? chosenApp));
  let reviewed = $state<{
      scope: Scope;
      operations: string[];
      input: string;
      request: string | null;
    } | null>(null),
    callback = $state(""),
    manualClient = $state<{
      id: string;
      provider: string;
      callback: string;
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
  const register = createMutation(() => ({
    mutationFn: (input: { provider: string; redirect_uri: string }) =>
      api.post<{ client_id: string }>("/admin/connectors/clients", input),
    onSuccess: (data, input) =>
      (manualClient = {
        id: data.client_id,
        provider: input.provider,
        callback: input.redirect_uri,
      }),
    onError: (e: Error) => {
      toast.error(e.message);
    },
  }));
  const request = $derived(page.url.searchParams.get("request"));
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
  const save = createMutation(() => ({
    mutationFn: (policy: Policy) => api.put("/admin/connectors/config", policy),
    onSuccess: async () => {
      await client.invalidateQueries({ queryKey: ["connectors"] });
      draft = null;
      toast.success("Connector policy saved");
    },
    onError: (e: Error) => {
      toast.error(e.message);
    },
  }));
  const revoke = createMutation(() => ({
    mutationFn: (id: string) =>
      api.delete(`/admin/connectors/connections/${id}`),
    onSuccess: () => {
      void client.invalidateQueries({ queryKey: ["connectors"] });
      toast.success("Connection revoked");
    },
    onError: (e: Error) => {
      toast.error(e.message);
    },
  }));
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
  async function copy(value: string) {
    try {
      await navigator.clipboard.writeText(value);
      toast.success("Copied");
    } catch {
      toast.error("Copy failed; select and copy the displayed value.");
    }
  }
</script>

<DraftGuard
  dirty={!!draft &&
    JSON.stringify(draft) !== JSON.stringify(config.data?.policy)}
/>
<PageShell
  title="Connectors"
  description="Connect chat apps with explicit permissions for your account."
>
  {#if config.error}<StateBlock state="error" cause={config.error} message={`Could not load connector settings: ${config.error.message}`} onRetry={() => void config.refetch()} />
  {:else if !config.data}<StateBlock state="loading" rows={4} message="Loading connector settings" />
  {:else}
    {@const c = config.data}
    {#if request}
      <Section
        title="Authorize connection"
        description="Permissions are limited by your account and the administrator policy. New access always needs fresh consent."
      >
        {#if consent.error}<StateBlock state="error" cause={consent.error} message={`Could not load this authorization request: ${consent.error.message}`}>
            {#snippet action()}<Button variant="outline" href={`${base}/connectors`}>Return to connectors</Button>{/snippet}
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
                disabled={approve.isPending ||
                  !c.policy.enabled ||
                  !reviewed ||
                  reviewed.request !== request ||
                  reviewed.input !== JSON.stringify(consentScope)}
                onclick={() => { approving = true; approve.mutate(true); }}
                >Authorize connection</Button
              ><Button
                variant="outline"
                disabled={approve.isPending}
                onclick={() => { approving = false; approve.mutate(false); }}>Deny</Button
              >
            </div>
          </fieldset>
          {#if approve.isPending}<p class="mt-2" role="status">
              {approving ? "Authorizing reviewed permissions…" : "Denying connection…"}
            </p>{/if}
        {:else}<StateBlock state="loading" rows={3} message="Loading authorization request" />{/if}
      </Section>
    {:else}
      <Section title="Set up a chat app">
        <div class="flex flex-wrap gap-2" role="group" aria-label="Choose chat app">
          {#each apps as app (app.id)}
            <Button variant={provider === app.id ? "default" : "outline"} aria-pressed={provider === app.id} onclick={() => { chosenApp = app.id; register.reset(); }}>{app.name}</Button>
          {/each}
        </div>
        <HiddenEngineNote count={hiddenApps} />
        <p class="my-4 text-body-sm" role="status">
          {!c.ready ? "Not ready: an administrator must configure a public HTTPS base URL on the server." : !c.policy.enabled ? "Connector access is off. An administrator can enable it in connector policy." : !c.policy.providers[provider] ? `${provider} connections are disabled. An administrator can enable them in connector policy.` : "Configuration ready. Authorize and make a test call to verify the connection."}
        </p>
        <div class="grid gap-6 lg:grid-cols-2">
          <div class="space-y-4">
            <div>
              <h3 class="font-semibold">1. Open the connector setup</h3>
              <p class="mt-1 text-body-sm text-muted-foreground">{provider === "chatgpt" ? "In ChatGPT, open Settings → Apps and enable developer mode if required. Add a custom MCP server." : provider === "claude" ? "In Claude, open Customize → Connectors → Add custom connector." : provider === "grok" ? "In Grok, open grok.com/connectors → New Connector → Custom." : "For Kimi Code, configure an MCP server in mcp.json. Use the endpoint and authorization scopes below; managed hosts receive the fleet MCP configuration through ckx sync."} Workspace accounts may need an administrator to add it first.</p>
            </div>
            <div>
              <h3 class="font-semibold">2. Copy the connection details</h3>
              <p class="mt-1 text-body-sm text-muted-foreground">Enter the values shown here in {provider === "chatgpt" ? "ChatGPT" : provider === "claude" ? "Claude" : "Grok"}. Choose OAuth; use the published client identity or automatic registration when offered. Never enter a fleet host API key.</p>
            </div>
            <div>
              <h3 class="font-semibold">3. Authorize and test</h3>
              <p class="mt-1 text-body-sm text-muted-foreground">Sign in, choose permitted categories, hosts and projects, and authorize. Then ask the app to list authorized hosts or projects. Authorization alone does not verify a successful tool call.</p>
            </div>
            <p class="text-body-sm text-muted-foreground">The server needs public HTTPS with a publicly trusted certificate; cloud providers do not inherit the fleet's private CA. If permissions change, disconnect and reconnect.</p>
          </div>
          <div class="min-w-0 rounded border border-border bg-card p-4 sm:p-6" aria-label="Connection details to copy">
            <p class="text-body-sm text-muted-foreground">Reference · complete this form in {provider === "chatgpt" ? "ChatGPT" : provider === "claude" ? "Claude" : "Grok"}</p>
            <h3 class="mt-2 text-h2">{provider === "chatgpt" ? "Add custom MCP server" : provider === "claude" ? "Add custom connector" : "Custom MCP connector"}</h3>
            {#if provider === "chatgpt"}<div class="mt-5"><p class="font-medium">Icon <span class="font-normal text-muted-foreground">(optional)</span></p><p class="text-body-sm text-muted-foreground">Add an icon in ChatGPT if you like.</p></div>{/if}
            {#each [{ label: "Name", value: "Orchestrator" }, { label: "Description (optional)", value: "Connect to your Orchestrator fleet" }, { label: provider === "chatgpt" ? "Connection · Server URL" : "Server URL", value: c.mcp_url }] as field}
              <div class="mt-4 min-w-0">
                <p class="mb-1 font-medium">{field.label}</p>
                <div class="flex min-w-0 items-center gap-2 rounded border border-input bg-background p-2">
                  <code class="min-w-0 flex-1 select-all break-all text-body-sm">{field.value}</code>
                  <Button variant="outline" onclick={() => copy(field.value)} aria-label={`Copy ${field.label}`}>Copy</Button>
                </div>
              </div>
            {/each}
            <div class="mt-4"><p class="mb-1 font-medium">Authentication</p><p class="rounded border border-input bg-background p-2">OAuth</p></div>
            {#if provider === "chatgpt"}<div class="mt-4 rounded border border-border bg-muted p-3"><p class="font-medium">Advanced OAuth settings</p><p class="text-body-sm text-muted-foreground">Use discovered settings or automatic registration when offered. Manual setup is available below.</p></div><p class="mt-4 text-body-sm text-muted-foreground">Review ChatGPT's warning and confirm it in ChatGPT before creating the plugin.</p>{/if}
          </div>
        </div>
        <details class="mt-4">
          <summary class="cursor-pointer py-2"
            >Manual OAuth client setup</summary
          >
          <p>
            Copy the exact callback URL shown by {provider}. Client secrets are
            not required; PKCE protects the code exchange.
          </p>
          <label class="mt-2 block"
            >Callback URL<Input
              class="mt-1"
              type="url"
              bind:value={callback}
              onchange={() => register.reset()}
            /></label
          ><Button
            class="mt-2"
            disabled={register.isPending ||
              !callback ||
              !c.policy.enabled ||
              !c.policy.providers[provider]}
            onclick={() =>
              register.mutate({ provider, redirect_uri: callback })}
            >{register.isPending ? "Creating client ID…" : "Create client ID"}</Button
          >{#if manualClient && manualClient.provider === provider && manualClient.callback === callback}<p
              class="mt-2 break-all" role="status"
            >
              Client ID created: <code>{manualClient.id}</code>
              <Button
                variant="outline"
                onclick={() => manualClient && copy(manualClient.id)}
                >Copy client ID</Button
              >
            </p>{/if}
          <p class="mt-2 break-all">
            Authorization: <code>{c.issuer}/oauth/authorize</code><br />Token:
            <code>{c.issuer}/oauth/token</code><br />Scope:
            <code>connector</code>
          </p>
          {#if register.error}<p class="mt-2 text-destructive" role="alert">
              Client creation failed: {register.error.message}. Check the
              callback and retry.
            </p>{/if}
        </details>
      </Section>
      <Section
        title="Connections"
        description="Revoke access here immediately. Enabling a disabled connector does not restore revoked grants."
      >
        {#if connections.error}<StateBlock state={connections.data ? "stale" : "error"} cause={connections.error} message={`Could not load connections: ${connections.error.message}.`} onRetry={connections.isFetching ? undefined : () => void connections.refetch()} />{/if}
        {#if !connections.data}{#if !connections.error}<StateBlock state="loading" rows={2} message="Loading connections" />{/if}{:else if !connections.data.connections.length}<StateBlock state="empty" message="No authorized connections yet" description="A chat app appears here once someone authorizes it." />{:else}
          <ul class="divide-y">
            {#each connections.data.connections as connection}<li
                class="flex flex-wrap items-center justify-between gap-3 py-3"
              >
                <div>
                  <strong>{connection.provider}</strong>
                  <p class="break-all text-body-sm">
                    {connection.id} · {connection.operations.length} tools · user
                    {connection.userId}<br />{#if connection.last_call_at}Last
                      successful tool call: <Timestamp
                        value={connection.last_call_at}
                      />{:else}Authorized; no successful tool call recorded yet.{/if}
                  </p>
                </div>
                <Button
                  variant="outline"
                  disabled={revoke.isPending}
                  onclick={() => revoke.mutate(connection.id)}>Revoke</Button
                >
              </li>{/each}
          </ul>
        {/if}
        {#if revoke.error}<p class="text-destructive" role="alert">
            Revocation failed: {revoke.error.message}. Access may still be
            active; retry.
          </p>{/if}
      </Section>
      {#if c.can_manage}
        <Section
          title="Administrator policy"
          description="Set the maximum permissions. Saving broader policy never expands existing grants."
        >
          {#if !draft}<p>
              Connector access is {c.policy.enabled ? "on" : "off"}.
            </p>
            <Button
              class="mt-2"
              variant="outline"
              onclick={() => {
                save.reset();
                draft = structuredClone(c.policy);
              }}>Edit policy</Button
            >{:else}
            <fieldset disabled={save.isPending} class="space-y-4">
              <legend class="font-medium">Policy permissions</legend>
              <label class="flex min-h-10 items-center gap-2"
                ><Checkbox bind:checked={draft.enabled} />Enable
                connector access (switching off revokes all connections)</label
              >
              {#each ["chatgpt", "claude", "grok", "kimi"] as p}<label
                  class="flex min-h-10 items-center gap-2"
                  ><Checkbox
                    bind:checked={
                      draft.providers[p as keyof typeof draft.providers]
                    }
                  />Enable {p}</label
                >{/each}
              <ScopeEditor
                bind:value={draft.ceiling}
                hosts={c.hosts}
                projects={c.projects}
              />
              <div class="mt-4 flex gap-2">
                <Button
                  disabled={save.isPending}
                  onclick={() =>
                    draft && save.mutate(JSON.parse(JSON.stringify(draft)))}
                  >{save.isPending ? "Saving policy…" : "Save policy"}</Button
                ><Button
                  variant="outline"
                  disabled={save.isPending}
                  onclick={() => (draft = null)}>Cancel</Button
                >
              </div>
            </fieldset>
            {#if save.error}<p class="text-destructive" role="alert">
                Policy save failed: {save.error.message}. Your draft is
                retained; retry saving.
              </p>{/if}
          {/if}
          {#if save.isSuccess}<p role="status">
              Policy saved and confirmed by the server.
            </p>{/if}
        </Section>
      {/if}
    {/if}
  {/if}
</PageShell>
