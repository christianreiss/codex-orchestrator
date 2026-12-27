<script lang="ts">
  /** How the console looks. This device changes at once; the server keeps the choice for the account. */
  import { createMutation, createQuery, useQueryClient } from "@tanstack/svelte-query";
  import { RowFailure, SettingsGroup, notSaved } from "#lib/components/page/index.ts";
  import * as RadioGroup from "#lib/components/ui/radio-group/index.ts";
  import { accountKeys, getTheme, setTheme as persistTheme } from "#lib/api/account.ts";
  import { normalizeThemeChoice, setTheme as setLocalTheme, themeStore, type ThemeChoice } from "#lib/stores/theme.ts";
  import { slideIndicator } from "#lib/utils/slide-indicator.ts";

  const OPTIONS: readonly { value: ThemeChoice; label: string }[] = [
    { value: "system", label: "System" },
    { value: "light", label: "Light" },
    { value: "dark", label: "Dark" },
  ];

  const qc = useQueryClient();
  const theme = createQuery(() => ({ queryKey: accountKeys.theme, queryFn: () => getTheme() }));
  // The account's answer wins once; after that the choice made here does.
  let seeded = false;
  $effect(() => {
    const stored = normalizeThemeChoice(theme.data?.theme);
    if (stored && !seeded) { setLocalTheme(stored); seeded = true; }
  });
  // The choices stay open while one is saved, so the keyboard keeps its place; saves run in order and the last one wins.
  const save = createMutation<unknown, Error, ThemeChoice>(() => ({
    scope: { id: "account-theme" },
    mutationFn: (value) => persistTheme(value === "system" ? "auto" : value),
    onSuccess: () => qc.invalidateQueries({ queryKey: accountKeys.theme }),
  }));
  function choose(value: ThemeChoice): void { setLocalTheme(value); save.mutate(value); }
  let mark = $state<HTMLElement>();
</script>

<SettingsGroup id="appearance" title="Appearance" loading={theme.isPending && "Loading your appearance"} rows={1} failed={theme.isError && !theme.data && { message: `Could not load your appearance: ${theme.error.message}.`, cause: theme.error, onRetry: () => void theme.refetch() }}>
  <div class="flex min-h-13 flex-wrap items-center justify-between gap-x-4 gap-y-2 px-4 py-3">
    <h3 class="text-body font-medium">Theme</h3>
    <div class="relative isolate max-w-full rounded-lg bg-secondary p-0.5" use:slideIndicator={{ active: 'label:has([data-state="checked"])', mark }}>
      <span bind:this={mark} class="pointer-events-none absolute left-0 top-0 -z-10 rounded-md bg-raised opacity-0 shadow-hairline transition-[transform,width,height,opacity] duration-200 ease-operator" aria-hidden="true"></span>
      <RadioGroup.Root class="flex flex-wrap gap-0.5" value={$themeStore} onValueChange={(next) => choose(next as ThemeChoice)} aria-label="Theme">
        {#each OPTIONS as option (option.value)}
          <label for="theme-{option.value}" class="relative flex min-h-8 cursor-pointer items-center rounded-md px-3 text-body-sm font-medium text-muted-foreground transition-colors duration-operator hover:text-foreground has-[[data-state=checked]]:text-foreground has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-ring pointer-coarse:min-h-11">
            <RadioGroup.Item id="theme-{option.value}" value={option.value} class="absolute inset-0 h-auto w-auto opacity-0" />{option.label}
          </label>
        {/each}
      </RadioGroup.Root>
    </div>
    {#if save.isError}<RowFailure class="basis-full" text={`Only this device shows it. ${notSaved(save.error)}`} onRetry={() => choose(save.variables)} />
    {:else}<p role="status" class="sr-only">{save.isPending ? "Saving your appearance" : save.isSuccess ? "Appearance saved" : ""}</p>{/if}
  </div>
</SettingsGroup>
