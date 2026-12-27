<script lang="ts">
  /** One entry of the change history: when, what happened, who did it. Opened, it shows the values before and after and everything that was recorded. */
  import { slide } from "svelte/transition";
  import ArrowRight from "@lucide/svelte/icons/arrow-right";
  import ChevronRight from "@lucide/svelte/icons/chevron-right";
  import { base } from "#lib/utils/base-path.ts";
  import EngineMark from "#lib/components/engines/EngineMark.svelte";
  import { Fact, Facts, MoreOptions } from "#lib/components/page/index.ts";
  import { CopyButton } from "#lib/components/ui/copy-button/index.ts";
  import type { AdminAuditLogRow } from "#lib/api/types.ts";
  import { cn } from "#lib/utils/cn.ts";
  import { formatDateTime, formatTime } from "#lib/utils/format.ts";
  import { motionMs } from "#lib/utils/motion.ts";
  import { describe, plain, type Names, type Part } from "./activity-text.ts";
  import { changePayload } from "./event-model.ts";
  import JsonExpando from "./JsonExpando.svelte";

  type Props = { row: AdminAuditLogRow; names: Names; open: boolean; onToggle: () => void; /** It came in while the page was open. */ arrived?: boolean };
  let { row, names, open, onToggle, arrived = false }: Props = $props();
  const uid = $props.id();
  const entry = $derived(describe(row, names));
  const exact = $derived(formatDateTime(row.created_at, { seconds: true }));
  const payload = $derived(changePayload(row));
</script>

{#snippet word(part: Part)}
  {#if typeof part === "string"}{part}{:else}
    {#if part.engine}<EngineMark engine={part.engine} labelled class="mr-1 h-3.5 w-3.5 align-[-0.15em]" />{/if}{#if part.href}<a href="{base}{part.href}" class={cn("relative z-10 rounded-sm font-medium outline-hidden hover:underline focus-visible:ring-2 focus-visible:ring-ring", part.mono && "font-mono text-body-sm")}>{part.text}</a>{:else}<span class={cn("font-medium", part.mono && "font-mono text-body-sm")}>{part.text}</span>{/if}
  {/if}
{/snippet}

<li data-row data-entry={row.id} in:slide={{ duration: arrived ? motionMs(240) : 0 }}>
  <!-- On a phone time and actor form the second line; from sm the same elements are columns of the one line. -->
  <div class={cn("relative grid min-h-11 grid-cols-[minmax(0,1fr)_auto] items-baseline gap-x-4 rounded-md px-3 py-2.5 transition-colors duration-100 hover:bg-muted sm:grid-cols-[2.75rem_minmax(0,1fr)_auto_1rem]", open && "hover:bg-transparent")}>
    <p class="min-w-0 text-body [overflow-wrap:anywhere] sm:order-2">{#each entry.parts as part, i (i)}{@render word(part)}{/each}</p>
    <span class="flex self-center sm:order-4 sm:col-start-4">
      <button type="button" class="flex justify-end text-muted-foreground outline-hidden after:absolute after:inset-0 after:rounded-md focus-visible:after:ring-2 focus-visible:after:ring-ring" aria-expanded={open} aria-controls="{uid}-detail" aria-label={plain(entry.parts)} onclick={onToggle}>
        <ChevronRight class={cn("h-4 w-4 transition-transform duration-operator", open && "rotate-90")} aria-hidden="true" />
      </button>
    </span>
    <p class="col-span-full flex min-w-0 gap-x-1.5 text-body-sm text-muted-foreground sm:contents">
      <time class="shrink-0 tabular-nums sm:order-1" datetime={row.created_at ?? undefined} title={exact || undefined}>{formatTime(row.created_at, { zone: false }) || "—"}</time>
      {#if entry.actor}<span class="truncate before:mr-1.5 before:content-['·'] sm:order-3 sm:max-w-48 sm:before:hidden" title={entry.actor}>{entry.actor.replace(/ via app device #\d+$/, "")}</span>{/if}
    </p>
  </div>
  {#if open}
    <div id="{uid}-detail" class="px-3 pb-4 pt-1 sm:pl-[4.5rem]" transition:slide={{ duration: motionMs(180) }}>
      <Facts label="Details">
        {#each entry.changes as change, i (i)}
          <Fact label={change.label}><span class="text-muted-foreground">{change.before}</span> <ArrowRight class="mx-1 inline h-3.5 w-3.5 text-muted-foreground" aria-label="changed to" role="img" /> <span class="font-medium">{change.after}</span></Fact>
        {/each}
        {#each entry.facts as fact, i (i)}<Fact label={fact.label} value={fact.value} mono={fact.mono} />{/each}
        <Fact label="By" value={entry.actor ?? "Not recorded"} />
        <Fact label="Time" value={exact || "Not recorded"} />
        <Fact label="Recorded as" value={row.action} mono />
      </Facts>
      <MoreOptions label="Raw entry" class="mt-1">
        <JsonExpando value={payload} />
        <CopyButton value={JSON.stringify(payload, null, 2)} label="Copy JSON" size="sm" toastMessage="Entry copied" />
      </MoreOptions>
    </div>
  {/if}
</li>
