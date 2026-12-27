<script lang="ts">
  /**
   * An agent's face: the logo of its engine in ink on a quiet disc. `logo` names the engine for assistive
   * technology; without it a word beside the avatar does. `mark` is the agent's state at the edge of the
   * disc, in the language of `StatusDot`; the words beside it carry the meaning.
   */
  import StatusDot from "#lib/components/page/StatusDot.svelte";
  import { ENGINE_META } from "#lib/constants/engines.ts";
  import type { Engine, Presence } from "#lib/portal/types.ts";
  import { cn } from "#lib/utils/cn.ts";
  import codexLogo from "#lib/assets/engines/codex.svg?no-inline";
  import claudeLogo from "#lib/assets/engines/claude.svg?no-inline";
  import grokLogo from "#lib/assets/engines/grok.svg?no-inline";
  import kimiLogo from "#lib/assets/engines/kimi.svg?no-inline";

  type Props = {
    engine: Engine;
    /** An offline or ended agent is drawn pale. */
    presence?: Presence;
    size?: "xs" | "sm" | "md";
    logo?: boolean;
    mark?: "working" | "on" | "off" | "waiting" | "attention" | "failed" | null;
  };
  let { engine, presence = "listening", size = "md", logo = false, mark = null }: Props = $props();

  const LOGOS: Record<Engine, string> = { codex: codexLogo, claude: claudeLogo, grok: grokLogo, kimi: kimiLogo };
  const DISC = { xs: "h-7 w-7", sm: "h-9 w-9", md: "h-11 w-11" } as const;
  const pale = $derived(presence === "offline" || presence === "ended");
</script>

<span class="relative inline-grid shrink-0" aria-hidden={logo ? undefined : true}>
  <span class={cn("grid place-items-center rounded-full bg-secondary transition-opacity duration-300", DISC[size])}>
    <img src={LOGOS[engine]} alt={logo ? ENGINE_META[engine].label : ""} class={cn("h-1/2 w-1/2 brightness-0 dark:invert", pale ? "opacity-45" : "opacity-85")} />
  </span>
  {#if mark}<span class="absolute -bottom-0.5 -right-0.5 grid place-items-center rounded-full bg-background p-0.5" aria-hidden="true"><StatusDot state={mark} class="h-2.5 w-2.5" /></span>{/if}
</span>
