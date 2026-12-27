<script lang="ts">
  /** One entry of a project's event log, as on Activity: when, what happened, who did it. Opened, it shows everything the server recorded. */
  import { slide } from "svelte/transition";
  import { resolve } from "$app/paths";
  import ChevronRight from "@lucide/svelte/icons/chevron-right";
  import JsonExpando from "#lib/components/logs/JsonExpando.svelte";
  import { Fact, Facts, MoreOptions } from "#lib/components/page/index.ts";
  import { CopyButton } from "#lib/components/ui/copy-button/index.ts";
  import type { ProjectChange } from "#lib/api/types.ts";
  import { cn } from "#lib/utils/cn.ts";
  import { formatDateTime, formatTime } from "#lib/utils/format.ts";
  import { motionMs } from "#lib/utils/motion.ts";
  import { plainEvent, recordedName, type EventPart } from "./project-events.ts";

  type Props = { slug: string; change: ProjectChange; parts: EventPart[]; actor: string; /** The host it came from, in full. */ host?: string; open: boolean; onToggle: () => void };
  let { slug, change, parts, actor, host, open, onToggle }: Props = $props();
  const uid = $props.id();
  const exact = $derived(formatDateTime(change.createdAt, { seconds: true }));
</script>

<li data-row>
  <!-- On a phone time and actor form the second line; from sm the same elements are columns of the one line. -->
  <div class={cn("relative grid min-h-11 grid-cols-[minmax(0,1fr)_auto] items-baseline gap-x-4 rounded-md px-3 py-2.5 transition-colors duration-100 hover:bg-muted sm:grid-cols-[2.75rem_minmax(0,1fr)_auto_1rem]", open && "hover:bg-transparent")}>
    <p class="min-w-0 text-body [overflow-wrap:anywhere] sm:order-2">
      {#each parts as part, i (i)}{#if typeof part === "string"}{part}{:else if part.card}<a href={resolve(`projects/${encodeURIComponent(slug)}/board?card=${encodeURIComponent(part.card)}`)} class="relative z-10 rounded-sm font-medium outline-hidden hover:underline focus-visible:ring-2 focus-visible:ring-ring">{part.text}</a>{:else}<span class={cn("font-medium", part.mono && "font-mono text-body-sm")}>{part.text}</span>{/if}{/each}
    </p>
    <span class="row-actions self-center sm:order-4 sm:col-start-4">
      <button type="button" class="flex justify-end text-muted-foreground outline-hidden after:absolute after:inset-0 after:rounded-md focus-visible:after:ring-2 focus-visible:after:ring-ring" aria-expanded={open} aria-controls="{uid}-detail" aria-label={plainEvent(parts)} onclick={onToggle}>
        <ChevronRight class={cn("h-4 w-4 transition-transform duration-operator", open && "rotate-90")} aria-hidden="true" />
      </button>
    </span>
    <p class="col-span-full flex min-w-0 gap-x-1.5 text-body-sm text-muted-foreground sm:contents">
      <time class="shrink-0 tabular-nums sm:order-1" datetime={change.createdAt ?? undefined} title={exact || undefined}>{formatTime(change.createdAt, { zone: false }) || "—"}</time>
      <span class="truncate before:mr-1.5 before:content-['·'] sm:order-3 sm:max-w-48 sm:before:hidden" title={host}>{actor}</span>
    </p>
  </div>
  {#if open}
    <div id="{uid}-detail" class="px-3 pb-4 pt-1 sm:pl-[4.5rem]" transition:slide={{ duration: motionMs(180) }}>
      <Facts label="Details">
        <Fact label="By" value={actor} />
        {#if host}<Fact label="Host" value={host} mono />{/if}
        <Fact label="Time" value={exact || "Not recorded"} />
        <Fact label="Recorded as" value={recordedName(change)} mono />
        {#if change.entityType}<Fact label="Entity" value={`${change.entityType}${change.entityId != null ? ` #${change.entityId}` : ""}`} mono />{/if}
        <Fact label="Number" value={`#${change.seq}`} />
      </Facts>
      <MoreOptions label="Raw entry" class="mt-1">
        <JsonExpando value={change} />
        <CopyButton value={JSON.stringify(change, null, 2)} label="Copy JSON" size="sm" toastMessage="Entry copied" />
      </MoreOptions>
    </div>
  {/if}
</li>
