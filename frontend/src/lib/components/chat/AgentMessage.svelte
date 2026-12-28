<script lang="ts">
  /** What an agent wrote into the conversation: neither the user nor the model. Set apart by a hairline, quiet. */
  import EngineMark from "#lib/components/engines/EngineMark.svelte";
  import { Timestamp } from "#lib/components/page/index.ts";
  import { agentVerb, folded } from "#lib/chat/agents.ts";
  import { engineLabel, isEngine } from "#lib/constants/engines.ts";
  import type { Message } from "#lib/api/chat.ts";
  import ChatMarkdown from "./ChatMarkdown.svelte";

  let { message }: { message: Message } = $props();
  const text = $derived(message.parts.filter((p) => p.type === "text").map((p) => p.text).join("\n\n"));
  const short = $derived(folded(text));
  let all = $state(false);
  const from = $derived(message.from);
  const failed = $derived(from?.kind === "result" && (from.status === "failed" || from.status === "blocked"));
</script>

<div class="min-w-0 rounded-lg border px-3 py-2.5 sm:px-4">
  <p class="flex min-w-0 flex-wrap items-center gap-x-2 text-body-sm text-muted-foreground">
    {#if from && isEngine(from.engine)}<EngineMark engine={from.engine} class="h-3.5 w-3.5" /><span class="sr-only">{engineLabel(from.engine)} agent</span>{/if}
    <span class="min-w-0 break-words"><span class="font-semibold text-foreground">{from?.name ?? "An agent"}</span>{" "}<span class={failed ? "text-destructive" : ""}>{agentVerb(from)}</span></span>
    <span class="ml-auto text-caption"><Timestamp value={message.created_at} /></span>
  </p>
  <div class="mt-1.5 text-body"><ChatMarkdown text={short && !all ? short : text} /></div>
  {#if short}<button type="button" class="link mt-1 min-h-6 text-body-sm pointer-coarse:min-h-11" aria-expanded={all} onclick={() => (all = !all)}>{all ? "Show less" : "Show all"}</button>{/if}
</div>
