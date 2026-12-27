<script lang="ts">
  /** One API: its address, who answers there and what that costs, how many app keys use it, and its switch. */
  import type { ApiSurfaceRow } from "#lib/api/types.ts";
  import Info from "@lucide/svelte/icons/info";
  import { INFO_MARK, INFO_ROOM } from "#lib/components/page/info-mark.ts";
  import { RowFailure, type RowReport } from "#lib/components/page/index.ts";
  import { CopyButton } from "#lib/components/ui/copy-button/index.ts";
  import { Switch } from "#lib/components/ui/switch/index.ts";
  import { InfoTip } from "#lib/components/ui/tooltip/index.ts";
  import { cn } from "#lib/utils/cn.ts";
  import AnsweredBy from "./AnsweredBy.svelte";
  import BackendWarning from "./BackendWarning.svelte";
  import { surfaceLabel, type AnswerStep, type BackendSummary } from "./gateway-model";

  type Props = {
    row: ApiSurfaceRow;
    steps: AnswerStep[];
    summary: BackendSummary;
    /** Its warning needs somebody: a key is missing, or app keys wait for an answer. */
    urgent: boolean;
    canChange: boolean;
    canSwitch: boolean;
    switching: boolean;
    /** How switching it on or off went, when it was this row. */
    report?: RowReport;
    onChange: () => void;
    onToggle: (enabled: boolean) => void;
    onShowKeys: () => void;
  };
  let { row, steps, summary, urgent, canChange, canSwitch, switching, report, onChange, onToggle, onShowKeys }: Props = $props();

  const name = $derived(surfaceLabel(row.surface));
  /** What to settle before the API is switched on. */
  const caution = $derived(row.disabled && row.surface === "kimi" ? "First check that your Kimi Code subscription may be used by other apps." : "");
  const origin = typeof window === "undefined" ? "" : window.location.origin;
  const keys = $derived(row.key_count === 0 ? "No app keys" : `${row.key_count} app ${row.key_count === 1 ? "key" : "keys"}`);
</script>

<div class={cn("relative grid grid-cols-[minmax(0,1fr)_auto] items-start gap-x-4 gap-y-2 px-4 py-3.5 transition-colors duration-100 lg:grid-cols-[minmax(0,1fr)_minmax(0,1fr)_6.5rem_auto]", canChange && "hover:bg-muted")} role="group" aria-label={`${name} API`} data-api={row.surface} data-row>
  <div class="min-w-0">
    <div class={cn(caution && INFO_ROOM)}>
    {#if canChange}<button type="button" class="min-h-6 rounded-sm text-left text-body font-medium outline-hidden after:absolute after:inset-0 focus-visible:after:ring-2 focus-visible:after:ring-inset focus-visible:after:ring-ring" aria-label={`${name}: change who answers ${row.base_path}`} onclick={onChange}>{name}</button>
    {:else}<h3 class={cn("text-body font-medium", caution && "inline")}>{name}</h3>{/if}{#if caution}<InfoTip label={`About ${name}`} class={cn("relative z-10", INFO_MARK)}><Info class="h-3.5 w-3.5" aria-hidden="true" />{#snippet content()}<p class="text-body-sm">{caution}</p>{/snippet}</InfoTip>{/if}
    </div>
    <div class="flex min-w-0 items-center gap-1 max-sm:justify-between">
      <code class="min-w-0 font-mono text-body-sm text-muted-foreground [overflow-wrap:anywhere]"><span class="max-sm:hidden">{origin}</span>{row.base_path}</code>
      <CopyButton value={`${origin}${row.base_path}`} variant="ghost" size="icon-sm" class="relative z-10 -my-1 shrink-0 text-muted-foreground hover:text-foreground" aria-label={`Copy ${row.base_path} URL`} toastMessage={`${row.base_path} URL copied`} />
    </div>
  </div>
  <div id={`api-backend-${row.surface}`} class="min-w-0 max-lg:col-span-2 max-lg:row-start-2">
    <ol class={cn("grid gap-1.5", row.disabled && "text-muted-foreground")}>
      {#each steps as step, index (index)}<li><AnsweredBy engine={step.engine} title={`${steps.length > 1 ? (index === 0 ? "First " : "Then ") : ""}${step.title}`} detail={row.disabled || urgent ? undefined : step.detail} /></li>{/each}
    </ol>
    {#if row.disabled}
      <p class="pl-6 text-body-sm text-muted-foreground">Off: apps that use it get an error.</p>
    {:else}<BackendWarning class="mt-1.5 pl-6" target={row.base_path} {summary} surface={row} quiet={!urgent} />{/if}
  </div>
  <button type="button" class="relative z-10 w-fit whitespace-nowrap rounded-sm text-left text-body-sm tabular-nums text-muted-foreground outline-hidden transition-colors hover:text-foreground hover:underline focus-visible:ring-2 focus-visible:ring-ring max-lg:col-span-2 max-lg:row-start-3 max-lg:-my-2 max-lg:pl-6 lg:mt-0.5" onclick={onShowKeys}>{keys}<span class="sr-only"> for the {name} API</span></button>
  <Switch bind:checked={() => !row.disabled, () => {}} onCheckedChange={onToggle} disabled={switching || !canSwitch} class="relative z-10 max-lg:col-start-2 max-lg:row-start-1" aria-label={`Enable ${row.base_path}`} />
  {#if report?.error}
    <RowFailure class="relative z-10 col-span-full" text={report.error} onRetry={report.onRetry} />
  {/if}
</div>
