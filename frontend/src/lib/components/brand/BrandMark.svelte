<script lang="ts">
  import { cn } from "#lib/utils/cn.ts";

  let { class: className }: { class?: string } = $props();
</script>

<!--
  Iris: a rainbow over a bright pupil, with a lower lid. The five bands are the mark's own colours,
  neither a status nor an engine (DESIGN.md, BRAND-1), on the same dark tile in both themes. Keep the
  drawing aligned with static/favicon.svg and public/admin/error-logo.svg; brand-mark.test.ts pins it.
-->
<span
  data-brand-mark="iris"
  class={cn(
    "relative inline-flex h-9 w-9 shrink-0 items-center justify-center overflow-hidden rounded-[28%]", // slop-ok: the mark keeps its shape at every size
    className,
  )}
  aria-hidden="true"
>
  <svg viewBox="0 0 32 32" class="h-full w-full" fill="none" focusable="false">
    <rect width="32" height="32" fill="#0F141B" /> <!-- slop-ok: the mark's own colours -->
    <path d="M4.32 18a11.68 11.68 0 0 1 23.36 0" stroke="#FF5468" stroke-width="1.5" /> <!-- slop-ok -->
    <path d="M5.76 18a10.24 10.24 0 0 1 20.48 0" stroke="#FFB02E" stroke-width="1.5" /> <!-- slop-ok -->
    <path d="M7.2 18a8.8 8.8 0 0 1 17.6 0" stroke="#2FD98B" stroke-width="1.5" /> <!-- slop-ok -->
    <path d="M8.64 18a7.36 7.36 0 0 1 14.72 0" stroke="#3D9BFF" stroke-width="1.5" /> <!-- slop-ok -->
    <path d="M10.08 18a5.92 5.92 0 0 1 11.84 0" stroke="#8F62FF" stroke-width="1.5" /> <!-- slop-ok -->
    <circle cx="16" cy="17.3" r="2.7" fill="#fff" /> <!-- slop-ok -->
    <path d="M9.6 23a9 9 0 0 0 12.8 0" stroke="#fff" stroke-width="2.3" stroke-linecap="round" /> <!-- slop-ok -->
  </svg>
</span>
