<script lang="ts">
  import { createMutation } from "@tanstack/svelte-query";
  import { page } from "$app/state";
  import { Input } from "#lib/components/ui/input/index.ts";
  import { toast } from "svelte-sonner";
  import { api } from "#lib/api/client.ts";
  import { connectorConfig, type Policy } from "#lib/api/connectors.ts";
  import { PageShell, Section, StateBlock } from "#lib/components/page/index.ts";
  import { Button } from "#lib/components/ui/button/index.ts";
  import DraftGuard from "#lib/components/page/DraftGuard.svelte";
  import ConsentRequest from "#lib/components/connectors/ConsentRequest.svelte";
  import ConnectionsList from "#lib/components/connectors/ConnectionsList.svelte";
  import ConnectorPolicy from "#lib/components/connectors/ConnectorPolicy.svelte";
  import { useFleetEngines } from "#lib/engines/fleet-engines.ts";
  import HiddenEngineNote from "#lib/components/engines/HiddenEngineNote.svelte";
  const config = connectorConfig();
  let draft = $state<Policy | null>(null),
    chosenApp = $state<"chatgpt" | "claude" | "grok" | "kimi">("chatgpt");
  // A chat app that fronts a switched-off engine is not offered; the policy and existing connections stay as they are.
  const fleet = useFleetEngines();
  const CHAT_APPS = [{ id: "chatgpt", name: "ChatGPT", engine: "codex" }, { id: "claude", name: "Claude", engine: "claude" }, { id: "grok", name: "Grok", engine: "grok" }, { id: "kimi", name: "Kimi Code", engine: "kimi" }] as const;
  const apps = $derived(CHAT_APPS.filter((app) => $fleet.isEnabled(app.engine)));
  const hiddenApps = $derived(CHAT_APPS.length - apps.length);
  const provider = $derived<"chatgpt" | "claude" | "grok" | "kimi">(apps.some((app) => app.id === chosenApp) ? chosenApp : (apps[0]?.id ?? chosenApp));
  const APP_NAMES = { chatgpt: "ChatGPT", claude: "Claude", grok: "Grok", kimi: "Kimi Code" } as const;
  const appName = $derived(APP_NAMES[provider]);
  let callback = $state(""),
    manualClient = $state<{
      id: string;
      provider: string;
      callback: string;
    } | null>(null);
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
  /** The copied field whose copy failed; the failure stays beside it (INT-5). */
  let copyFailed = $state<string | null>(null);
  async function copy(value: string, field: string) {
    try {
      await navigator.clipboard.writeText(value);
      copyFailed = null;
      toast.success("Copied");
    } catch {
      copyFailed = field;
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
      <ConsentRequest {c} />
    {:else}
      <Section title="Set up a chat app">
        <div class="flex flex-wrap gap-2" role="group" aria-label="Choose chat app">
          {#each apps as app (app.id)}
            <Button variant={provider === app.id ? "default" : "outline"} aria-pressed={provider === app.id} onclick={() => { chosenApp = app.id; register.reset(); }}>{app.name}</Button>
          {/each}
        </div>
        <HiddenEngineNote count={hiddenApps} />
        <p class="my-4 text-body-sm" role="status">
          {!c.ready ? "Not ready: an administrator must configure a public HTTPS base URL on the server." : !c.policy.enabled ? "Connector access is off. An administrator can enable it in connector policy." : !c.policy.providers[provider] ? `${appName} connections are disabled. An administrator can enable them in connector policy.` : "Configuration ready. Authorize and make a test call to verify the connection."}
        </p>
        <div class="grid gap-6 lg:grid-cols-2">
          <div class="space-y-4">
            <div>
              <h3 class="font-semibold">1. Open the connector setup</h3>
              <p class="mt-1 text-body-sm text-muted-foreground">{provider === "chatgpt" ? "In ChatGPT, open Settings → Apps and enable developer mode if required. Add a custom MCP server." : provider === "claude" ? "In Claude, open Customize → Connectors → Add custom connector." : provider === "grok" ? "In Grok, open grok.com/connectors → New Connector → Custom." : "For Kimi Code, configure an MCP server in mcp.json. Use the endpoint and authorization scopes below; managed hosts receive the fleet MCP configuration through ckx sync."} Workspace accounts may need an administrator to add it first.</p>
            </div>
            <div>
              <h3 class="font-semibold">2. Copy the connection details</h3>
              <p class="mt-1 text-body-sm text-muted-foreground">{#if provider === "kimi"}Copy the Server URL into the mcp.json entry for the Kimi Code MCP server. The OAuth fields below do not apply.{:else}Enter the values shown here in {appName}. Choose OAuth; use the published client identity or automatic registration when offered.{/if} Never enter a fleet host API key.</p>
            </div>
            <div>
              <h3 class="font-semibold">3. Authorize and test</h3>
              <p class="mt-1 text-body-sm text-muted-foreground">Sign in, choose permitted categories, hosts and projects, and authorize. Then ask the app to list authorized hosts or projects. Authorization alone does not verify a successful tool call.</p>
            </div>
            <p class="text-body-sm text-muted-foreground">The server needs public HTTPS with a publicly trusted certificate; cloud providers do not inherit the fleet's private CA. If permissions change, disconnect and reconnect.</p>
          </div>
          <div class="min-w-0 rounded border border-border bg-card p-4 sm:p-6" aria-label="Connection details to copy">
            <p class="text-body-sm text-muted-foreground">Reference · {provider === "kimi" ? "values for mcp.json in" : "complete this form in"} {appName}</p>
            <h3 class="mt-2 text-h2">{provider === "chatgpt" ? "Add custom MCP server" : provider === "claude" ? "Add custom connector" : provider === "kimi" ? "Kimi Code MCP server" : "Custom MCP connector"}</h3>
            {#if provider === "chatgpt"}<div class="mt-5"><p class="font-medium">Icon <span class="font-normal text-muted-foreground">(optional)</span></p><p class="text-body-sm text-muted-foreground">Add an icon in ChatGPT if you like.</p></div>{/if}
            {#each [{ label: "Name", value: "Orchestrator" }, { label: "Description (optional)", value: "Connect to your Orchestrator fleet" }, { label: provider === "chatgpt" ? "Connection · Server URL" : "Server URL", value: c.mcp_url }] as field}
              <div class="mt-4 min-w-0">
                <p class="mb-1 font-medium">{field.label}</p>
                <div class="flex min-w-0 items-center gap-2 rounded border border-input bg-background p-2">
                  <code class="min-w-0 flex-1 select-all break-all text-body-sm">{field.value}</code>
                  <Button variant="outline" onclick={() => copy(field.value, field.label)} aria-label={`Copy ${field.label}`}>Copy</Button>
                </div>
                {#if copyFailed === field.label}<p class="mt-1 text-body-sm text-destructive" role="alert">Copy failed; select and copy the displayed value.</p>{/if}
              </div>
            {/each}
            {#if provider !== "kimi"}<div class="mt-4"><p class="mb-1 font-medium">Authentication</p><p class="rounded border border-input bg-background p-2">OAuth</p></div>{/if}
            {#if provider === "chatgpt"}<div class="mt-4 rounded border border-border bg-muted p-3"><p class="font-medium">Advanced OAuth settings</p><p class="text-body-sm text-muted-foreground">Use discovered settings or automatic registration when offered. Manual setup is available below.</p></div><p class="mt-4 text-body-sm text-muted-foreground">Review ChatGPT's warning and confirm it in ChatGPT before creating the plugin.</p>{/if}
          </div>
        </div>
        {#if provider === "kimi"}<p class="mt-4 text-body-sm text-muted-foreground">Manual OAuth client setup does not apply to Kimi Code; it connects through mcp.json.</p>{:else}
        <details class="mt-4">
          <summary class="cursor-pointer py-2"
            >Manual OAuth client setup</summary
          >
          <p>
            Copy the exact callback URL shown by {appName}. Client secrets are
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
                onclick={() => manualClient && copy(manualClient.id, "client ID")}
                >Copy client ID</Button
              >
            </p>
            {#if copyFailed === "client ID"}<p class="mt-1 text-body-sm text-destructive" role="alert">Copy failed; select and copy the displayed value.</p>{/if}{/if}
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
        {/if}
      </Section>
      <ConnectionsList />
      {#if c.can_manage}
        <ConnectorPolicy {c} bind:draft />
      {/if}
    {/if}
  {/if}
</PageShell>
