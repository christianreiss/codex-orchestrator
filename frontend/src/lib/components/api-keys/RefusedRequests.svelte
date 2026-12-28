<script lang="ts">
  /** That this server refuses a key's requests, since when it last did and why. In a list the reason keeps to two lines; `full` says all of it. */
  import { Timestamp } from "#lib/components/page/index.ts";
  import type { KeyRefusal } from "#lib/api/types.ts";
  import { cn } from "#lib/utils/cn.ts";
  import { DangerIcon } from "#lib/verdict/tone-icons.ts";

  let { refusal, full = false, class: className }: { refusal: KeyRefusal; full?: boolean; class?: string } = $props();
</script>

<div class={cn("flex items-start gap-2 text-body-sm", full && "rounded-lg bg-destructive-muted px-4 py-3 text-destructive-muted-foreground", className)} data-testid="key-refusal">
  <DangerIcon class={cn("mt-0.5 h-4 w-4 shrink-0", !full && "text-destructive")} aria-hidden="true" data-glyph="cross" />
  <div class="min-w-0">
    <p class={full ? "font-medium" : "text-destructive"}>Requests refused, last <Timestamp value={refusal.at} live /></p>
    <p class={cn("[overflow-wrap:anywhere]", !full && "line-clamp-2 text-muted-foreground")} title={full ? undefined : refusal.message}>{refusal.message}</p>
  </div>
</div>
