<script lang="ts">
  import { createQuery, createMutation, useQueryClient } from "@tanstack/svelte-query";
  import { api } from "#lib/api/client.ts";
  import { expectSpeechInput } from "#lib/api/answer-shape.ts";
  import { authStore } from "#lib/stores/auth.ts";
  import { rowReport, SettingsGroup, SettingsRow, StateBlock } from "#lib/components/page/index.ts";
  import { SimpleSelect } from "#lib/components/ui/select/index.ts";
  import { engineLabel } from "#lib/constants/engines.ts";
  import { useFleetEngines } from "#lib/engines/fleet-engines.ts";
  type Policy = { enabled: boolean; override: boolean | null; global: boolean; supported: boolean; activation: string | null; control: string };
  type Policies = { engines: Record<string, Policy> };
  // The response keeps every engine; only engines switched on fleet-wide get a row.
  const fleet = useFleetEngines();
  const qc = useQueryClient();
  const query = createQuery(() => ({ queryKey: ["settings", "speech-input"], queryFn: () => api.get<unknown>("/admin/speech-input").then(expectSpeechInput<Policies>) }));
  const save = createMutation(() => ({ mutationFn: ({ target, enabled }: { target: string; enabled: boolean | null }) => api.post<unknown>(`/admin/speech-input/${target}`, { enabled }).then(expectSpeechInput<Policies>), onSuccess: () => qc.invalidateQueries({ queryKey: ["settings", "speech-input"] }) }));
  const disabled = $derived(!$authStore.can("settings.manage") || save.isPending || query.isError);
  /** Where the fleet can set it; an engine without a switch is explained, not offered. */
  const settable = (policy: Policy) => policy.supported && policy.control !== "unavailable";
  const NOTE: Record<string, string> = { grok: "Sets the dictation shortcut; /voice works either way.", claude: "Dictation with /voice hold. Needs a Claude.ai account and a microphone." };
  function change(target: string, value: string) { save.mutate({ target, enabled: value === "inherit" ? null : value === "on" }); }
  const report = (target: string) => (save.variables?.target === target ? rowReport(save) : {});
</script>

<SettingsGroup id="speech-input" title="Speech input" description="Dictate to an agent in the terminal. Nothing records by itself."
  loading={query.isPending && "Loading speech input"}
  failed={query.isError && !query.data && { message: `Could not load speech input: ${query.error.message}.`, cause: query.error, onRetry: () => void query.refetch(), retryLabel: "Retry speech input" }}
>
  {#if query.error}<div class="px-4 py-3"><StateBlock state="stale" cause={query.error} message={`Could not load speech input: ${query.error.message}.`} onRetry={() => void query.refetch()} retryLabel="Retry speech input" /></div>{/if}
  {#if query.data}
    {#each ["global", ...$fleet.enabled] as target (target)}
      {@const policy = query.data.engines[target === "global" ? "codex" : target]}
      <!-- An engine the answer does not report has no row; the global row's Codex entry is checked on load. -->
      {#if policy}
        {@const global = target === "global"}
        {@const value = global ? (policy.global ? "on" : "off") : policy.override === null ? "inherit" : policy.override ? "on" : "off"}
        {#if global || settable(policy)}
          <SettingsRow
            engine={global ? undefined : target} label={global ? "Every engine" : engineLabel(target)} labelFor="speech-{target}" descriptionId="speech-{target}-help"
            description={global ? "The default for engines that support it." : NOTE[target]} {...report(target)}
          >
            {#snippet control()}
              <SimpleSelect
                id="speech-{target}" aria-describedby="speech-{target}-help" {value} {disabled} onValueChange={(next) => { if (next && next !== value) change(target, next); }}
                options={[...(global ? [] : [{ value: "inherit", label: `Default (${policy.global ? "on" : "off"})` }]), { value: "on", label: "On" }, { value: "off", label: "Off" }]}
              />
            {/snippet}
          </SettingsRow>
        {:else}
          <SettingsRow engine={target} label={engineLabel(target)} value={policy.supported ? "Set in the client" : "Not supported"} description={target === "codex" && policy.supported ? "Voice conversation stays available through /voice." : undefined} />
        {/if}
      {/if}
    {/each}
  {/if}
</SettingsGroup>
