<script lang="ts">
  /**
   * What the server needs before anything can be set up here. A console cannot repair it, so a failing
   * check names the command that does, and "Check again" repeats the shared status check. What passed is
   * folded away.
   */
  import LoaderCircle from "@lucide/svelte/icons/loader-circle";
  import { DangerIcon, SuccessIcon, WarningIcon } from "#lib/verdict/tone-icons.ts";
  import { MoreOptions, Notice, Panel } from "#lib/components/page/index.ts";
  import { Button } from "#lib/components/ui/button/index.ts";
  import { CopyButton } from "#lib/components/ui/copy-button/index.ts";
  import type { SetupCheck } from "#lib/api/setup.ts";

  let { checks, warnings, checking, paused, refreshError, onRecheck }: {
    checks: SetupCheck[];
    warnings: string[];
    checking: boolean;
    paused: boolean;
    refreshError: string | null;
    onRecheck: () => void;
  } = $props();

  const passed = $derived(checks.filter((check) => check.ok));
  const open = $derived(checks.filter((check) => !check.ok));
  const failing = $derived(open.filter((check) => check.critical).length);

  /** Same mapping `bin/install.sh doctor` prints, so both name one fix. */
  const REMEDIES: Record<string, { note?: string; commands?: string[] }> = {
    database: { commands: ["docker compose logs mysql", "bin/install.sh --from datatier"] },
    migrations: { commands: ["bin/install.sh --only schema"] },
    runner: { note: "It needs internet access while it is built.", commands: ["docker compose logs auth-runner"] },
    signer: { commands: ["bin/install.sh --only signer"] },
    wrappers: { commands: ["bin/install.sh --only wrappers --force wrappers"] },
    public_base_url: { commands: ["bin/install.sh --only urls"] },
    capacity: { note: "Turn on Automatic deletion: Settings › Retention" },
    forwarded_headers: { commands: ["bin/install.sh --only tls --tls none --proxy-cidrs <proxy network>", "bin/orchestrator start"] },
  };
  const remedy = (id: string) => REMEDIES[id] ?? { commands: ["docker compose logs api"] };
</script>

{#snippet row(check: SetupCheck)}
  {@const fix = check.ok ? null : remedy(check.id)}
  <li class="flex items-start gap-3 px-4 py-3">
    <span class="mt-0.5 shrink-0">
      {#if check.ok}<SuccessIcon class="h-4 w-4 text-primary" aria-hidden="true" />{:else if check.critical}<DangerIcon class="h-4 w-4 text-destructive" aria-hidden="true" />{:else}<WarningIcon class="h-4 w-4 text-warning" aria-hidden="true" />{/if}
    </span>
    <div class="min-w-0 flex-1">
      <div class="flex flex-wrap items-baseline gap-x-2 text-body">
        <span class="font-medium">{check.label}</span>
        {#if !check.ok}<span class="text-body-sm font-medium {check.critical ? 'text-destructive' : 'text-warning'}">{check.critical ? "Failing" : "Warning"}</span>{/if}
        <span class="min-w-0 text-body-sm text-muted-foreground [overflow-wrap:anywhere] sm:ml-auto sm:max-w-[60%] sm:text-right">{check.detail}</span>
      </div>
      {#if fix}
        <div class="mt-2 space-y-1.5">
          {#if fix.note}<p class="text-body-sm">{fix.note}</p>{/if}
          {#each fix.commands ?? [] as command (command)}
            <div class="flex items-center gap-2 rounded-lg bg-muted py-1 pl-3 pr-1">
              <code class="min-w-0 flex-1 font-mono text-caption [overflow-wrap:anywhere]">{command}</code>
              <CopyButton value={command} subject={command} variant="ghost" size="icon-sm" />
            </div>
          {/each}
        </div>
      {/if}
    </div>
  </li>
{/snippet}

<div class="space-y-5">
  <div class="flex flex-wrap items-center gap-x-3 gap-y-2">
    <div class="min-w-0 flex-1 basis-48">
      <p role="status" class="flex items-center gap-2 text-body-lg">
        {#if checking}<LoaderCircle class="h-5 w-5 shrink-0 animate-spin text-muted-foreground" aria-hidden="true" />Checking infrastructure…
        {:else if paused}Waiting for a network connection…
        {:else if failing > 0}<DangerIcon class="h-5 w-5 shrink-0 text-destructive" aria-hidden="true" />{failing === 1 ? "One check is failing." : `${failing} checks are failing.`}
        {:else if !refreshError}<SuccessIcon class="h-5 w-5 shrink-0 text-primary" aria-hidden="true" />All required checks passed.{/if}
      </p>
      {#if refreshError && !checking && !paused}<p role="alert" class="text-body-sm text-destructive [overflow-wrap:anywhere]">Could not refresh infrastructure checks: {refreshError} Showing the last results.</p>{/if}
    </div>
    <Button variant="outline" aria-disabled={checking || paused} onclick={() => { if (!checking && !paused) onRecheck(); }}>Check again</Button>
  </div>

  {#each warnings as warning (warning)}<Notice tone="warning" title={warning} />{/each}

  {#if open.length > 0}<Panel as="ul" label="Checks that need a fix">{#each open as check (check.id)}{@render row(check)}{/each}</Panel>{/if}
  {#if passed.length > 0}
    <MoreOptions label="Passed checks" summary={passed.map((check) => check.label).join(", ")}>
      <Panel as="ul" label="Passed checks">{#each passed as check (check.id)}{@render row(check)}{/each}</Panel>
    </MoreOptions>
  {/if}
</div>
