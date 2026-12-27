<script lang="ts">
  /** How the console looks in this browser, for whoever uses it. */
  import { SettingsGroup } from "#lib/components/page/index.ts";
  import * as RadioGroup from "#lib/components/ui/radio-group/index.ts";
  import { setTheme, themeStore, type ThemeChoice } from "#lib/stores/theme.ts";
  import { slideIndicator } from "#lib/utils/slide-indicator.ts";

  const OPTIONS: readonly { value: ThemeChoice; label: string }[] = [
    { value: "system", label: "System" },
    { value: "light", label: "Light" },
    { value: "dark", label: "Dark" },
  ];
  let mark = $state<HTMLElement>();
</script>

<SettingsGroup id="appearance" title="Appearance">
  <div class="flex min-h-13 flex-wrap items-center justify-between gap-x-4 gap-y-2 px-4 py-3">
    <h3 class="text-body font-medium">Theme</h3>
    <div class="relative isolate max-w-full rounded-lg bg-secondary p-0.5" use:slideIndicator={{ active: 'label:has([data-state="checked"])', mark }}>
      <span bind:this={mark} class="pointer-events-none absolute left-0 top-0 -z-10 rounded-md bg-raised opacity-0 shadow-hairline transition-[transform,width,height,opacity] duration-200 ease-operator" aria-hidden="true"></span>
      <RadioGroup.Root class="flex flex-wrap gap-0.5" value={$themeStore} onValueChange={(next) => setTheme(next as ThemeChoice)} aria-label="Theme">
        {#each OPTIONS as option (option.value)}
          <label for="theme-{option.value}" class="relative flex min-h-8 cursor-pointer items-center rounded-md px-3 text-body-sm font-medium text-muted-foreground transition-colors duration-operator hover:text-foreground has-[[data-state=checked]]:text-foreground has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-ring pointer-coarse:min-h-11">
            <RadioGroup.Item id="theme-{option.value}" value={option.value} class="absolute inset-0 h-auto w-auto opacity-0" />{option.label}
          </label>
        {/each}
      </RadioGroup.Root>
    </div>
  </div>
</SettingsGroup>
