<script lang="ts">
  /** Access: is this host trusted, and is temporary access open. */
  import { useQueryClient } from "@tanstack/svelte-query";
  import { Section } from "#lib/components/page/index.ts";
  import { Button } from "#lib/components/ui/button/index.ts";
  import { createSecureToggleMutation, isInsecureWindowActive } from "#lib/api/hosts.ts";
  import { createEnableInsecureMutation, createDisableInsecureMutation } from "#lib/api/insecure.ts";
  import type { HostDetail } from "#lib/api/types.ts";
  import InsecureCountdown from "../InsecureCountdown.svelte";
  import InsecureWindowPopover from "../InsecureWindowPopover.svelte";
  import ToggleRow from "../ToggleRow.svelte";
  import { run, runQuiet } from "./actions";

  type Props = { host: HostDetail; id: string };
  let { host, id }: Props = $props();

  const qc = useQueryClient();
  const secure = createSecureToggleMutation(qc);
  const enable = createEnableInsecureMutation(qc);
  const disable = createDisableInsecureMutation(qc);
  const windowOpen = $derived(isInsecureWindowActive(host));
</script>

<Section title="Access">
  <ToggleRow
    label="Trusted host"
    note="Secure: may fetch credentials at any time. An untrusted host can only do so while its access is open."
    checked={host.secure}
    onchange={(v) => runQuiet(secure.mutateAsync({ id, value: v }))}
  />
  {#if windowOpen || host.secure === false}
    <div class="flex flex-wrap items-center justify-between gap-2 py-2.5">
      <div class="min-w-0">
        <span class="block text-body">Access</span>
        <span class="block text-body-sm text-muted-foreground">{windowOpen ? "Open, closes by itself" : "Closed until a request is allowed or you open it"}</span>
      </div>
      <div class="flex flex-wrap items-center gap-2">
        {#if windowOpen}
          <InsecureCountdown until={host.insecure_enabled_until} />
          <InsecureWindowPopover
            label="Extend"
            variant="outline"
            heading="Extend open access"
            confirmLabel="Extend"
            onConfirm={(duration_minutes) => run("Access extended", enable.mutateAsync({ id, duration_minutes }))}
          />
          <Button variant="ghost" disabled={disable.isPending} onclick={() => run("Access closed", disable.mutateAsync({ id }))}>{disable.isPending ? "Closing…" : "Close now"}</Button>
        {:else}
          <InsecureWindowPopover
            label="Open access"
            heading="Open access"
            confirmLabel="Open"
            onConfirm={(duration_minutes) => run("Access opened", enable.mutateAsync({ id, duration_minutes }))}
          />
        {/if}
      </div>
    </div>
  {/if}
</Section>
