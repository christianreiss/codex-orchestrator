<script lang="ts">
  /**
   * One fleet switch as a settings row. It saves at once; the row reports the save beside the switch.
   * One that can shut out what works today (`ask`) asks once before it goes on; off is one click (D-2).
   */
  import { untrack } from "svelte";
  import { authStore } from "#lib/stores/auth.ts";
  import { rowReport, SettingsRow } from "#lib/components/page/index.ts";
  import ConfirmDialog from "#lib/components/ui/confirm-dialog.svelte";
  import { ConfirmGate, isConfirmCancelled } from "#lib/components/ui/confirm-gate.svelte.ts";
  import { Switch } from "#lib/components/ui/switch/index.ts";
  import HostOverrideBadge from "./HostOverrideBadge.svelte";
  import { policyTerm } from "./policy-terms";
  import { autoUpdateQuery, autoUpdateMutation, launchPickerQuery, launchPickerMutation, reverseDnsQuery, reverseDnsMutation,
    apiKeysInChatQuery, apiKeysInChatMutation, modelTierCheckQuery, modelTierCheckMutation,
    subagentModelSelectionQuery, subagentModelSelectionMutation,
    hostSpawnQuery, hostSpawnMutation, hostOverridesQuery,
    claudeAccountDialogQuery, claudeAccountDialogMutation, claudeOwnMemoryQuery, claudeOwnMemoryMutation,
    claudeFeedbackSurveyQuery, claudeFeedbackSurveyMutation } from "#lib/api/settings.ts";

  // One line in the row; the finer print behind its info mark. The canonical name that docs and the CLI use is in `policy-terms.ts`.
  const policies = {
    "host-spawn": { query: hostSpawnQuery, mutation: hostSpawnMutation,
      label: "Host setup by agents",
      help: "Agents on a VIP host get a one-time installer for a new machine.",
      details: ["New hosts are trusted and never VIP hosts. Remote starts can be on for good or for a set time.", "Off stops new installers; hosts already set up stay."] },
    "auto-update": { query: autoUpdateQuery, mutation: autoUpdateMutation,
      label: "Automatic updates",
      help: "Hosts install the fleet's version in the background.",
      details: ["Checked every 15 minutes. A session start waits only for a newer cxx: it is installed first.", "A host can keep its own choice."] },
    "launch-picker": { query: launchPickerQuery, mutation: launchPickerMutation,
      label: "Model picker at the start",
      help: "Starting cdx, clx, cgx or ckx in a terminal asks for the model first.",
      details: ["Only a bare start asks: a prompt, a resume, a named model and sessions the fleet starts go straight on. --pick and --no-pick decide one start.", "Needs cxx 1.1.1 on the host. A host can keep its own choice."] },
    "reverse-dns": { query: reverseDnsQuery, mutation: reverseDnsMutation,
      label: "DNS name check",
      help: "Refuses a host whose address and DNS name do not match.",
      details: ["The name must lead to the address and the address back to the name. Turn it on once every host has both DNS entries.", "A host with open access is not checked. The lookup can slow a connection down a little. A host can keep its own choice."],
      ask: { title: "Check the DNS name of every host?",
        description: "A host whose address and DNS name do not match is refused from its next request on: no sign-ins, no tools. That can lock out hosts that work today. Hosts with open access are not checked. Turning it off is one click.",
        confirm: "Turn on the check", failure: "Could not turn on the check" } },
    "api-keys-in-chat": { query: apiKeysInChatQuery, mutation: apiKeysInChatMutation,
      label: "Guidance on keys pasted in chat",
      help: "Agents use a pasted key for the task, without a lecture, and never store or repeat it.",
      details: ["Reaches agents with their next sync or start. It changes no API permission."] },
    "model-tier-check": { query: modelTierCheckQuery, mutation: modelTierCheckMutation,
      label: "Model check against the task",
      help: "An agent says so when its model is too small for the work.",
      details: ["One tier short: it names a stronger model and goes on. Two or more: it stops first.", "Guidance for agents, not a block. Reaches them with their next sync or start."] },
    "subagent-model-selection": { query: subagentModelSelectionQuery, mutation: subagentModelSelectionMutation,
      label: "Model choice for delegated work",
      help: "Agents pick a stronger or lighter model for each task they hand on.",
      details: ["It does not allow delegation by itself, and the agent that hands work on still checks the result.", "Reaches agents with their next sync."] },
    "claude-account-dialog": { query: claudeAccountDialogQuery, mutation: claudeAccountDialogMutation,
      label: "Account moves without asking",
      help: "Sessions go on when the fleet moves a host to another Claude account.",
      details: ["The conversation so far is then sent with the new account, which may belong to another organization.", "Off: Claude Code asks on every move, and an unattended resume stops. Takes effect with the next start (cxx 0.9.242)."] },
    "claude-own-memory": { query: claudeOwnMemoryQuery, mutation: claudeOwnMemoryMutation,
      label: "Claude's own memory",
      help: "Claude keeps notes on each host, beside the fleet's memory.",
      details: ["Off: Claude writes no notes there and no longer sees the ones it has. The files stay, and so does the fleet's memory.", "On: each user's own setting counts. A repository can decide otherwise for itself. Takes effect with the next start."] },
    "claude-feedback-survey": { query: claudeFeedbackSurveyQuery, mutation: claudeFeedbackSurveyMutation,
      label: "Feedback questions from Claude",
      help: "Asks how a session went and whether Anthropic may look at it.",
      details: ["Claude Code asks now and then, also after it has shortened a conversation. A transcript leaves the host only after a yes.", "Off: it does not ask. Takes effect with the next start."] },
  };
  /** Settings an individual host may override; the count comes from /admin/settings/host-overrides. */
  const overridable = { "auto-update": "auto_update", "launch-picker": "launch_picker", "reverse-dns": "reverse_dns" } as const;
  let { id }: { id: keyof typeof policies } = $props();
  // Each instance has a fixed policy identity for its entire mounted lifetime.
  const policy = untrack(() => policies[id]);
  const ask = "ask" in policy ? policy.ask : undefined;
  const query = policy.query();
  const mutation = policy.mutation();
  const term = untrack(() => policyTerm(id));
  const overrideKey = untrack(() => (overridable as Record<string, "auto_update" | "launch_picker" | "reverse_dns">)[id]);
  const overrides = overrideKey ? hostOverridesQuery() : null;
  const overrideCount = $derived(overrideKey && overrides ? (overrides?.data?.[overrideKey] ?? null) : undefined);
  // A background refresh of data that is already loaded must not lock the control: the fleet
  // pushes `settings.changed` often, and locking on every refetch makes the page flicker.
  const disabled = $derived(!$authStore.can("settings.manage") || !query.isSuccess || mutation.isPending);
  const gate = new ConfirmGate<true>();
  function change(enabled: boolean) {
    if (enabled && ask) return void gate.ask(true).catch((err) => { if (!isConfirmCancelled(err)) throw err; });
    mutation.mutate(enabled);
  }
</script>

{#snippet toggle()}
  <!-- Bound to the stored value: neither a cancelled question nor a failed save leaves the switch ahead of the server. -->
  <Switch id="{id}-toggle" bind:checked={() => query.data?.enabled ?? false, () => {}} {disabled} aria-describedby="{id}-help" onCheckedChange={change} />
{/snippet}
<!-- No switch before the server has said how it stands: a disabled one would read as "off". -->
<SettingsRow
  {id} label={policy.label} description={policy.help} descriptionId="{id}-help" labelFor={query.data ? `${id}-toggle` : undefined}
  control={query.data ? toggle : undefined} value={query.isPending ? "Loading…" : "Not available"}
  {...rowReport(mutation, query, gate.open)}
>
  {#snippet info()}
    {#each policy.details as line (line)}<p>{line}</p>{/each}
    {#if term}<p class="text-muted-foreground">Also called {term}.</p>{/if}
  {/snippet}
  {#snippet note()}<HostOverrideBadge count={overrideCount} noun="setting" />{/snippet}
</SettingsRow>

{#if ask}
  <ConfirmDialog
    bind:open={gate.open}
    title={ask.title}
    description={ask.description}
    confirmLabel={ask.confirm}
    busyLabel="Turning on…"
    busy={gate.busy}
    error={gate.error}
    onConfirm={() => gate.confirm(() => mutation.mutateAsync(true), ask.failure)}
    onClose={() => gate.cancel()}
  />
{/if}
