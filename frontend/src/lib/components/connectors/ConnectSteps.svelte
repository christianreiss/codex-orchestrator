<script lang="ts">
  /** Connecting one chat app: where to add this server, what to enter there, and whether it worked. The last step is what the server saw, not a promise. */
  import { createMutation } from "@tanstack/svelte-query";
  import { untrack } from "svelte";
  import Check from "@lucide/svelte/icons/check";
  import Info from "@lucide/svelte/icons/info";
  import { api } from "#lib/api/client.ts";
  import type { Config, Connection } from "#lib/api/connectors.ts";
  import CopyValue from "#lib/components/access/CopyValue.svelte";
  import { MoreOptions, Timestamp } from "#lib/components/page/index.ts";
  import { Button } from "#lib/components/ui/button/index.ts";
  import { FormField } from "#lib/components/ui/form-field/index.ts";
  import { Input } from "#lib/components/ui/input/index.ts";
  import { InfoTip } from "#lib/components/ui/tooltip/index.ts";
  import type { ChatApp } from "./connector-model.ts";
  import { PRODUCT_NAME } from "#lib/product.ts";

  let { app, c, connections }: { app: ChatApp; c: Config; connections: readonly Connection[] | undefined } = $props();
  const uid = $props.id();
  const kimi = $derived(app.id === "kimi");
  const values = $derived([{ label: "Name", value: PRODUCT_NAME }, ...(kimi ? [] : [{ label: "Description (optional)", value: `Connect to your ${PRODUCT_NAME} fleet` }]), { label: "Server URL", value: c.mcp_url }]);

  // Only a connection that appears while these steps are open answers the third one, so the first list seen is what was there before.
  let before = $state.raw<ReadonlySet<string> | null>(null);
  $effect(() => { if (connections && !untrack(() => before)) before = new Set(connections.map((connection) => connection.id)); });
  const fresh = $derived(before && connections?.find((connection) => connection.provider === app.id && !before!.has(connection.id)));

  let callback = $state("");
  const register = createMutation(() => ({ mutationFn: (redirect_uri: string) => api.post<{ client_id: string }>("/admin/connectors/clients", { provider: app.id, redirect_uri }) }));
  /** An ID belongs to the callback it was made for: another one in the field needs its own. */
  const clientId = $derived(register.data && register.variables === callback ? register.data.client_id : null);
</script>

{#snippet number(n: number)}<span class="grid h-6 w-6 shrink-0 place-items-center rounded-full bg-secondary text-caption tabular-nums" aria-hidden="true">{n}</span>{/snippet}
{#snippet about(label: string, text: string)}
  <InfoTip {label} class="-my-1.5 ml-0.5 min-h-7 min-w-7 justify-center align-middle text-muted-foreground hover:text-foreground"><Info class="h-3.5 w-3.5" aria-hidden="true" />{#snippet content()}<p class="text-body-sm">{text}</p>{/snippet}</InfoTip>
{/snippet}

<ol class="space-y-4 text-body" aria-label="Connect {app.name}">
  <li class="flex gap-3">
    {@render number(1)}
    <p class="min-w-0 pt-0.5">
      {#if app.id === "chatgpt"}In ChatGPT, open Settings → Apps and add a custom MCP server.
      {:else if app.id === "claude"}In Claude, open Customize → Connectors → Add custom connector.
      {:else if app.id === "grok"}Open <a class="link" href="https://grok.com/connectors" target="_blank" rel="noreferrer">grok.com/connectors</a> → New Connector → Custom.
      {:else}Open the <code class="font-mono text-body-sm">mcp.json</code> of Kimi Code and add an MCP server.{/if}
      {@render about("About this step", kimi ? "Hosts of this fleet need nothing: ckx sync sets them up." : `In a workspace, its administrator may have to do this first.${app.id === "chatgpt" ? " Turn on developer mode if ChatGPT asks for it." : ""}`)}
    </p>
  </li>
  <li class="flex gap-3">
    {@render number(2)}
    <div class="min-w-0 flex-1 pt-0.5">
      <p>{kimi ? "Give it this name and address." : "Enter these values and choose OAuth."} {@render about("About the values", `Never enter a host's API key. ${app.name} reaches this server over the internet, so its certificate has to be publicly trusted.`)}</p>
      <div class="mt-1 divide-y">{#each values as value (value.label)}<CopyValue {...value} />{/each}</div>
    </div>
  </li>
  <li class="flex gap-3">
    {@render number(3)}
    <div class="min-w-0 pt-0.5">
      <p>Sign in here and choose what {app.name} may do.</p>
      <p role="status" class="mt-0.5 text-body-sm text-muted-foreground">
        {#if fresh}<Check class="mr-1 inline h-4 w-4 text-live" aria-hidden="true" /><span class="font-medium text-foreground">{app.name} is connected.</span> {#if fresh.last_call_at}First request <Timestamp value={fresh.last_call_at} />.{:else}Ask it to list your hosts to try it.{/if}
        {:else}It shows up on this page once it is connected.{/if}
      </p>
    </div>
  </li>
</ol>
{#if !kimi}
  <MoreOptions label="Set up OAuth by hand">
    <form novalidate onsubmit={(event) => { event.preventDefault(); if (callback) register.mutate(callback); }}>
      <FormField id="{uid}-callback" label="Callback URL" hint="As {app.name} shows it. A client secret is not needed." error={register.error && register.variables === callback ? `Could not create a client ID: ${register.error.message}` : undefined}>
        {#snippet children(f)}
          <div class="flex gap-2">
            <Input id="{uid}-callback" type="url" bind:value={callback} aria-describedby={f.describedBy} aria-invalid={f.invalid} />
            <Button type="submit" variant="outline" class="shrink-0" disabled={register.isPending || !callback}>{register.isPending ? "Creating…" : "Create client ID"}</Button>
          </div>
        {/snippet}
      </FormField>
    </form>
    <div class="divide-y">
      {#if clientId}<div role="status"><CopyValue label="Client ID" value={clientId} /></div>{/if}
      <CopyValue label="Authorization URL" value={`${c.issuer}/oauth/authorize`} />
      <CopyValue label="Token URL" value={`${c.issuer}/oauth/token`} />
      <CopyValue label="Scope" value="connector" />
    </div>
  </MoreOptions>
{/if}
