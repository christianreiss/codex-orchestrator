<script lang="ts">
  /**
   * After a host is registered: the command to run there, and live steps (`LiveSteps`) of the install
   * actually landing. Shared by Add host, the host's page and the setup wizard.
   *
   * The live connection refreshes the host whenever it reports in, so the steps move by themselves.
   * Recovery stays on the same host: a used or expired command is replaced through the host's installer
   * endpoint, never by a second registration.
   */
  import { onMount, untrack } from "svelte";
  import { useQueryClient } from "@tanstack/svelte-query";
  import { toast } from "svelte-sonner";
  import { createMintInstallerMutation, hostDetailQuery, hostEngines } from "#lib/api/hosts.ts";
  import { setupStatusQuery } from "#lib/api/setup.ts";
  import type { AuthEngine } from "#lib/api/auth.ts";
  import type { HostDetail, InstallerInfo } from "#lib/api/types.ts";
  import { LiveSteps, Notice, stepsFromMilestones } from "#lib/components/page/index.ts";
  import { Button } from "#lib/components/ui/button/index.ts";
  import { ReadonlyCodeBlock } from "#lib/components/ui/code-block/index.ts";
  import { engineLabel } from "#lib/constants/engines.ts";
  import { useFleetEngines } from "#lib/engines/fleet-engines.ts";
  import { autoCopyText } from "#lib/utils/clipboard.ts";
  import { formatDateTime } from "#lib/utils/format.ts";
  import SeedAuthDialog from "./SeedAuthDialog.svelte";

  type Props = {
    hostId: number;
    fqdn: string;
    /** The installer from the register response; replaced when a new command is made. */
    installer: InstallerInfo;
    /** Engines requested at registration, until the detail query lands. */
    engines?: string[];
  };
  let { hostId, fqdn, installer, engines: requestedEngines = [] }: Props = $props();

  const syncedAt = (host: HostDetail | undefined): string | null => host?.last_refresh || host?.claude_last_refresh || host?.grok_last_refresh || host?.kimi_last_refresh || null;

  // The host is fixed for this instance; containers remount for a new one.
  const detail = hostDetailQuery(untrack(() => hostId));
  const setup = setupStatusQuery();
  const mint = createMintInstallerMutation(useQueryClient());
  const fleet = useFleetEngines();

  let reminted = $state<InstallerInfo | null>(null);
  let seedOpen = $state(false);
  let now = $state(Date.now());
  onMount(() => {
    const timer = window.setInterval(() => (now = Date.now()), 15_000);
    return () => window.clearInterval(timer);
  });

  const host = $derived(detail.data?.host);
  const current = $derived(reminted ?? installer);
  // A command made here wins until the detail refetch catches up; otherwise the detail row tracks the
  // newest one, including those made elsewhere.
  const expiresAt = $derived(reminted?.expires_at ?? host?.installer_expires_at ?? installer.expires_at ?? null);
  const expired = $derived(expiresAt !== null && Date.parse(expiresAt) <= now);
  const usedAt = $derived(host?.installer_used_at ?? null);
  const synced = $derived(syncedAt(host));
  const canRemint = $derived(!synced && (Boolean(usedAt) || expired));

  const engines = $derived(host ? hostEngines(host) : requestedEngines);
  const missingAuth = $derived.by((): AuthEngine[] => {
    const canonical = setup.data?.canonical_auth;
    if (!canonical) return [];
    return engines.filter((engine): engine is AuthEngine => (engine === "codex" || engine === "claude" || engine === "grok" || engine === "kimi") && !canonical[engine] && $fleet.isEnabled(engine));
  });

  const steps = $derived(stepsFromMilestones([
    { id: "fetched", label: "Installer fetched", at: usedAt, hint: "Run the command above on the host." },
    { id: "installed", label: "Host agent installed", at: host?.last_cron_check ?? null, hint: "It reports in by itself." },
    { id: "synced", label: "First sync", at: synced, hint: "Fetches the sign-ins; takes a moment." },
  ]));

  async function remint(): Promise<void> {
    try {
      const res = await mint.mutateAsync({ id: hostId });
      reminted = res.installer;
      now = Date.now();
      await autoCopyText(res.installer.command, "New install command copied", "New install command ready");
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Could not create a new install command");
    }
  }
</script>

<div class="space-y-5">
  <div class="space-y-1.5">
    <ReadonlyCodeBlock label="Run this on {fqdn}" value={current.command} wrap rows={3} class={expired && !usedAt ? "opacity-60" : undefined} />
    {#if !(expired && !usedAt)}<p class="text-body-sm text-muted-foreground">Works once{#if expiresAt}, until {formatDateTime(expiresAt)}{/if}.</p>{/if}
  </div>
  {#if canRemint}
    <Notice title={expired && !usedAt ? "This command has expired" : "Did the install not finish?"} description="A new command for the same host changes nothing else." tone={expired && !usedAt ? "warning" : "neutral"}>
      {#snippet action()}<Button variant="outline" size="sm" onclick={remint} disabled={mint.isPending}>{mint.isPending ? "Working…" : "New command"}</Button>{/snippet}
    </Notice>
  {/if}

  <LiveSteps {steps} label="Install progress" ready={detail.data !== undefined} />
  <p class="text-body-sm text-muted-foreground empty:hidden" aria-live="polite">{#if synced}{fqdn} is set up and syncing.{:else if detail.isError}Could not check progress: {detail.error.message}{/if}</p>

  {#if missingAuth.length > 0}
    <Notice tone="warning" title="No {missingAuth.map(engineLabel).join(" or ")} account yet" description="The host can sync once the fleet has one.">
      {#snippet action()}<Button size="sm" onclick={() => (seedOpen = true)}>Add {engineLabel(missingAuth[0])} sign-in</Button>{/snippet}
    </Notice>
  {/if}
</div>

<SeedAuthDialog bind:open={seedOpen} defaultEngine={missingAuth[0] ?? "codex"} />
