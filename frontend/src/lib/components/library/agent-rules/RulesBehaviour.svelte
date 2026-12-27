<script lang="ts">
  /** How agents behave: freedom, length of answers, form of address. Each row shows its value; freedom can be set area by area. */
  import { resolve } from "$app/paths";
  import Info from "@lucide/svelte/icons/info";
  import { matchingPreset } from "#lib/api/agentPolicyProfiles.ts";
  import { MoreOptions } from "#lib/components/page/index.ts";
  import * as Select from "#lib/components/ui/select/index.ts";
  import { InfoTip } from "#lib/components/ui/tooltip/index.ts";
  import { cn } from "#lib/utils/cn.ts";
  import FreedomLevels from "./FreedomLevels.svelte";
  import type { RulesPostureState } from "./rules-posture.svelte";
  import type { RulesPreviewState } from "./rules-preview.svelte";
  import { ANSWER_LENGTHS, freedomLabel } from "./rules-words";

  let { posture, preview, readonly = false }: { posture: RulesPostureState; preview: RulesPreviewState; readonly?: boolean } = $props();
  const uid = $props.id();

  let open = $state(false);
  const presets = $derived(posture.catalog?.presets ?? []);
  const freedom = $derived(freedomLabel(presets, posture.levels));
  const preset = $derived(posture.levels ? matchingPreset(presets, posture.levels) : null);
  const lengths = $derived(posture.verbosityLevels.map((entry) => ({ value: String(entry.level), label: ANSWER_LENGTHS[entry.level]?.label ?? entry.label, hint: ANSWER_LENGTHS[entry.level]?.hint })));
  const forms = $derived(posture.addressForms.map((entry) => ({ value: entry.form as string, label: entry.label, hint: undefined })));

  const row = "flex min-h-10 items-center justify-between gap-3 pointer-coarse:min-h-11";
  const setPreset = (id: string) => {
    const chosen = presets.find((entry) => entry.id === id);
    if (chosen) posture.setLevels({ ...chosen.levels });
  };
</script>

{#snippet choice(id: string, value: string, label: string, options: Array<{ value: string; label: string; hint?: string }>, onChange: (value: string) => void)}
  <div class="row-control min-w-0">
    <Select.Root type="single" {value} onValueChange={(next) => next && onChange(next)} disabled={readonly || !options.length}>
      <Select.Trigger {id} aria-labelledby="{id}-label {id}" class="h-8 gap-2"><span class="truncate">{label}</span></Select.Trigger>
      <Select.Content>
        {#each options as option (option.value)}
          <Select.Item value={option.value} label={option.label}><span class="min-w-0">{option.label}{#if option.hint}<span class="block text-body-sm font-normal text-muted-foreground">{option.hint}</span>{/if}</span></Select.Item>
        {/each}
      </Select.Content>
    </Select.Root>
  </div>
{/snippet}

<section aria-labelledby="{uid}-title">
  <h2 id="{uid}-title" class="text-h3">How agents behave</h2>
  <div class="mt-1">
    <div data-linked={!open && preview.highlightedAxes.length ? "" : undefined} class={cn(row, "-mx-2 rounded-md px-2 transition-colors duration-operator data-linked:bg-accent")}>
      <div class="flex min-w-0 items-center gap-0.5">
        <span id="{uid}-freedom-label" class="text-body">Freedom to act</span>
        <InfoTip label="About freedom to act" side="top" class="min-h-7 min-w-7 justify-center text-muted-foreground hover:text-foreground">
          <Info class="h-3.5 w-3.5" aria-hidden="true" />
          {#snippet content()}<p class="text-body-sm">How far agents may go without asking. A running session keeps what it started with; a change applies from a host's next one.</p>{/snippet}
        </InfoTip>
      </div>
      {@render choice(`${uid}-freedom`, preset?.id ?? "", freedom, presets.map((entry) => ({ value: entry.id, label: entry.label, hint: entry.description })), setPreset)}
    </div>
    {#if posture.rootHosts}
      {@const root = posture.rootHosts}
      <p class="pb-2 text-body-sm text-muted-foreground">
        Less on {#each root.hosts as host, index (host.id)}<a class="link" href={resolve(`hosts/${host.id}`)}>{host.fqdn}</a>{index < root.hosts.length - 1 ? ", " : ""}{/each}{#if root.more}{root.hosts.length ? " and " : ""}<a class="link" href={resolve("hosts")}>{root.more} {root.hosts.length ? "more" : root.more === 1 ? "host" : "hosts"}</a>{/if}, where agents run as root.
        <InfoTip label="Why root gets less" side="top" class="-my-1 min-h-6 min-w-6 justify-center align-middle text-muted-foreground hover:text-foreground">
          <Info class="h-3.5 w-3.5" aria-hidden="true" />
          {#snippet content()}<p class="text-body-sm">Claude Code does not start as root in bypassPermissions, so it gets "auto" there: reading and editing go through, a classifier checks the rest. Run the agent as a normal user for the full freedom.</p>{/snippet}
        </InfoTip>
      </p>
    {/if}
    {#if posture.catalog?.axes.length && posture.levels}
      <MoreOptions label="Set each area" bind:open class="-mt-1 pb-1">
        <FreedomLevels axes={posture.catalog.axes} levels={posture.levels} {preview} disabled={readonly || !posture.profile} onChange={(id, level) => posture.setLevel(id, level)} />
      </MoreOptions>
    {/if}
    <div class={row}>
      <span id="{uid}-length-label" class="text-body">Length of answers</span>
      {@render choice(`${uid}-length`, String(posture.verbosity), lengths.find((entry) => entry.value === String(posture.verbosity))?.label ?? "Not available", lengths, (value) => posture.setVerbosity(Number(value)))}
    </div>
    <div class={row}>
      <span id="{uid}-form-label" class="text-body">Form of address</span>
      {@render choice(`${uid}-form`, posture.addressForm, forms.find((entry) => entry.value === posture.addressForm)?.label ?? "Not available", forms, (value) => posture.setAddressForm(value === "formal" ? "formal" : "informal"))}
    </div>
  </div>
</section>
