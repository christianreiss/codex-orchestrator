<script lang="ts">
  import { cn } from "#lib/utils/cn.ts";

  let { class: className }: { class?: string } = $props();
</script>

<!--
  Switchyard: one source forks into the engines it serves. One ink on the accent, like every primary
  mark of the console. Keep the path/circle geometry aligned with static/favicon.svg and
  public/admin/error-logo.svg; brand-mark.test.ts pins the shared silhouette.
-->
<span
  data-brand-mark="switchyard"
  class={cn(
    "relative inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-[28%] bg-primary text-primary-foreground", // slop-ok: the mark keeps its shape at every size
    className,
  )}
  aria-hidden="true"
>
  <svg viewBox="0 0 32 32" class="h-full w-full" fill="none" focusable="false">
    <path
      d="M9 16h4.25c2.9 0 3.55-6 6.5-6H23"
      stroke="currentColor"
      stroke-width="2.5"
      stroke-linecap="round"
      stroke-linejoin="round"
    />
    <path
      d="M13.25 16c2.9 0 3.55 6 6.5 6H23"
      stroke="currentColor"
      stroke-width="2.5"
      stroke-linecap="round"
      stroke-linejoin="round"
    />
    <path d="M9 12.8 12.2 16 9 19.2 5.8 16Z" fill="currentColor" />
    <circle cx="24" cy="10" r="2.35" fill="currentColor" />
    <circle cx="24" cy="22" r="2.35" fill="currentColor" />
  </svg>
</span>
