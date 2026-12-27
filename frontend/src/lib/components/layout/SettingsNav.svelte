<script lang="ts">
  /**
   * The settings menu: every page and group where something is set, in one column beside the page
   * from lg. It is the second level of navigation and the only one: the sidebar keeps "Settings" lit
   * while it stands here. The Settings index lists the same entries with a line each, so it shows no
   * menu; on narrower windows the index is the menu and each page leads back to it.
   */
  import { page } from "$app/state";
  import { resolve } from "$app/paths";
  import { base } from "#lib/utils/base-path.ts";
  import { SETTINGS_SECTIONS, isSettingsEntryActive } from "#lib/nav.ts";
  import { cn } from "#lib/utils/cn.ts";
  import { slideIndicator } from "#lib/utils/slide-indicator.ts";

  const path = $derived(page.url.pathname.replace(base, "") || "/");
  const group = $derived(page.url.searchParams.get("group"));
  let mark = $state<HTMLElement>();
</script>

<nav use:slideIndicator={{ active: "[aria-current]", mark }} class="sticky top-0 isolate hidden h-[var(--panel-height)] w-52 shrink-0 self-start overflow-y-auto border-r px-3 pb-6 pt-4 lg:block" aria-label="Settings">
  <span bind:this={mark} class="pointer-events-none absolute left-0 top-0 -z-10 rounded-md bg-accent opacity-0 transition-[transform,width,height,opacity] duration-200 ease-operator" aria-hidden="true"></span>
  <a href={resolve("settings")} class="mb-1 flex min-h-8 items-center rounded-md px-2.5 text-h2 outline-hidden hover:text-primary focus-visible:ring-2 focus-visible:ring-ring">Settings</a>
  {#each SETTINGS_SECTIONS as section (section.id)}
    <h2 id="settings-nav-{section.id}" class="px-2.5 pb-1 pt-4 text-caption text-muted-foreground">{section.label}</h2>
    <ul class="space-y-px" aria-labelledby="settings-nav-{section.id}">
      {#each section.entries as entry (entry.id)}
        {@const active = isSettingsEntryActive(entry, path, group)}
        <li>
          <a href={resolve(entry.href.slice(1))} class={cn("flex min-h-8 items-center rounded-md px-2.5 text-body outline-hidden transition-colors focus-visible:ring-2 focus-visible:ring-ring", active ? "font-semibold text-accent-foreground" : "text-foreground/80 hover:bg-muted hover:text-foreground")} aria-current={active ? "page" : undefined}>{entry.label}</a>
        </li>
      {/each}
    </ul>
  {/each}
</nav>
