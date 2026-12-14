<script lang="ts">
  import { ENGINE_META } from "#lib/constants/engines.ts";
  import type { Engine, Presence } from "#lib/portal/types.ts";
  import codexLogo from "#lib/assets/engines/codex.svg?no-inline";
  import claudeLogo from "#lib/assets/engines/claude.svg?no-inline";
  import grokLogo from "#lib/assets/engines/grok.svg?no-inline";
  import kimiLogo from "#lib/assets/engines/kimi.svg?no-inline";
  const logos = { codex: codexLogo, claude: claudeLogo, grok: grokLogo, kimi: kimiLogo };

  let {
    engine,
    presence = "listening",
    size = "md",
    logo = false,
  }: { engine: Engine; presence?: Presence; size?: "xs" | "sm" | "md"; logo?: boolean } = $props();

  const dim = $derived(presence === "offline" || presence === "ended");
</script>

<!-- The logo takes the persona foreground: white on the light personas, canvas ink on the lighter dark ones. -->
<span class="relative inline-grid shrink-0" aria-hidden={logo ? undefined : true}>
  <span
    class="grid place-items-center rounded-full font-semibold tracking-wide text-persona-foreground transition-[filter]
           {size === 'xs' ? 'h-7 w-7 text-overline' : size === 'sm' ? 'h-9 w-9 text-overline' : 'h-11 w-11 text-overline'}
           {ENGINE_META[engine].color}
           {dim ? 'grayscale' : ''}"
  >{#if logo}<img src={logos[engine]} alt={ENGINE_META[engine].label} class="h-[55%] w-[55%] brightness-0 invert dark:invert-0" />{:else}{ENGINE_META[engine].avatar}{/if}</span>
</span>
