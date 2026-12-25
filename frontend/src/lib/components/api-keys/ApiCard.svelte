<script lang="ts">
  /**
   * One API of the Routing tab, readable without knowing the terms: which apps
   * it is for, who answers and what that costs, the address to enter in the app
   * and its switch. `BackendSheet` changes who answers.
   */
  import KeyRound from "@lucide/svelte/icons/key-round";
  import type { ApiSurfaceId, ApiSurfaceRow } from "#lib/api/types.ts";
  import { Button } from "#lib/components/ui/button/index.ts";
  import { Card } from "#lib/components/ui/card/index.ts";
  import { CopyButton } from "#lib/components/ui/copy-button/index.ts";
  import { Switch } from "#lib/components/ui/switch/index.ts";
  import BackendWarning from "./BackendWarning.svelte";
  import { surfaceLabel, type AnswerStep, type BackendSummary } from "./gateway-model";

  type Props = {
    row: ApiSurfaceRow;
    steps: AnswerStep[];
    summary: BackendSummary;
    /** Why who answers cannot be changed; null when it can. */
    changeReason: string | null;
    /** Why the switch cannot be used; null when it can. */
    switchReason: string | null;
    switching: boolean;
    onChange: () => void;
    onToggle: (enabled: boolean) => void;
    onShowKeys: () => void;
  };
  let { row, steps, summary, changeReason, switchReason, switching, onChange, onToggle, onShowKeys }: Props = $props();

  const FOR: Record<ApiSurfaceId, string> = {
    openai: "For apps made for OpenAI. Most apps are.",
    anthropic: "For apps made for Anthropic or Claude.",
    grok: "For apps made for Grok.",
    kimi: "For apps made for Kimi Code.",
  };
  const name = $derived(`${surfaceLabel(row.surface)} API`);
  const url = $derived(`${typeof window === "undefined" ? "" : window.location.origin}${row.base_path}`);
</script>

<Card class="flex min-w-0 flex-col gap-4 p-4" role="group" aria-labelledby={`api-${row.surface}`} data-api={row.surface}>
  <div class="flex items-start justify-between gap-3">
    <div class="min-w-0">
      <h3 id={`api-${row.surface}`} class="text-h2">{name}</h3>
      <p class="text-body-sm text-muted-foreground">{FOR[row.surface]}</p>
    </div>
    <span class="flex shrink-0 items-center gap-2" title={switchReason ?? undefined}>
      <span class="text-body-sm text-muted-foreground" aria-hidden="true">{row.disabled ? "Off" : "On"}</span>
      <Switch checked={!row.disabled} onCheckedChange={onToggle} disabled={switching || Boolean(switchReason)} aria-label={`Enable ${row.base_path}`} />
    </span>
  </div>

  {#if row.disabled}
    <p class="text-body-sm">
      Switched off: apps that use this address get an error.
      {#if row.surface === "kimi"}Before you turn it on, check that your Kimi Code subscription may be used by other apps.{/if}
    </p>
  {/if}

  <div class="flex items-start justify-between gap-3">
    <div class="min-w-0" id={`api-backend-${row.surface}`} title={changeReason ?? undefined}>
      <p class="text-caption text-muted-foreground">{row.disabled ? "Answered by, once it is on" : "Answered by"}</p>
      <ol class="mt-1 grid gap-2">
        {#each steps as step, index (index)}
          <li class="flex items-start gap-2">
            <span class="flex h-5 w-4 shrink-0 items-center justify-center" aria-hidden="true">
              {#if step.engine}<span class="h-2.5 w-2.5 rounded-full" style:background-color={`hsl(var(--persona-${step.engine}))`}></span>
              {:else}<KeyRound class="h-3.5 w-3.5 text-muted-foreground" />{/if}
            </span>
            <span class="min-w-0">
              <span class="block text-body font-medium">{steps.length > 1 ? (index === 0 ? "First: " : "Then: ") : ""}{step.title}</span>
              <span class="block text-body-sm text-muted-foreground">{step.detail}</span>
            </span>
          </li>
        {/each}
      </ol>
    </div>
    {#if !changeReason}<Button variant="outline" size="sm" class="shrink-0" aria-label={`Change who answers ${row.base_path}`} onclick={onChange}>Change</Button>{/if}
  </div>
  {#if !row.disabled}<BackendWarning target={row.base_path} {summary} surface={row} />{/if}

  <div class="mt-auto border-t pt-3">
    <p class="text-caption text-muted-foreground">Address to enter in the app</p>
    <div class="flex min-w-0 items-center justify-between gap-2">
      <code class="min-w-0 font-mono text-body-sm [overflow-wrap:anywhere]">{url}</code>
      <CopyButton value={url} variant="ghost" size="icon" class="shrink-0" aria-label={`Copy ${row.base_path} URL`} toastMessage={`${row.base_path} URL copied`} />
    </div>
    <Button variant="link" size="sm" class="h-auto min-h-6 px-0 tabular-nums pointer-coarse:min-h-11" onclick={onShowKeys}>
      {row.key_count === 0 ? "No gateway keys yet" : `${row.key_count} gateway ${row.key_count === 1 ? "key" : "keys"}`}<span class="sr-only"> for the {name}</span>
    </Button>
  </div>
</Card>
