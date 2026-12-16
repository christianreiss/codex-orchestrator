<script lang="ts">
  import { untrack } from "svelte";
  import { authStore } from "#lib/stores/auth.ts";
  import { Switch } from "#lib/components/ui/switch/index.ts";
  import { Button } from "#lib/components/ui/button/index.ts";
  import PolicyRow from "./PolicyRow.svelte";
  import { autoUpdateQuery, autoUpdateMutation, launchPickerQuery, launchPickerMutation, reverseDnsQuery, reverseDnsMutation,
    apiKeysInChatQuery, apiKeysInChatMutation, modelTierCheckQuery, modelTierCheckMutation,
    subagentModelSelectionQuery, subagentModelSelectionMutation,
    insecureApprovalQuery, insecureApprovalMutation, hostSpawnQuery, hostSpawnMutation, hostOverridesQuery,
    claudeAccountDialogQuery, claudeAccountDialogMutation } from "#lib/api/settings.ts";

  // Plain label + one line of help; the canonical name that docs and the CLI use is in `policy-terms.ts`.
  const policies = {
    "host-spawn": { query: hostSpawnQuery, mutation: hostSpawnMutation,
      label: "Let agents set up new hosts",
      help: "Priority hosts (VIP) can hand agents a one-time installer to provision new systems over SSH.",
      details: "Off by default. Only active VIP hosts may provision. New hosts are secure by default and never inherit VIP. Optional daemons run permanently or for a fixed duration, then finish active work and stop. Turning this off blocks further setup material; installed hosts remain." },
    "auto-update": { query: autoUpdateQuery, mutation: autoUpdateMutation,
      label: "Update hosts automatically",
      help: "Hosts install the fleet's pinned version in the background. Each host can override this.",
      details: "Maintenance checks every 15 minutes. Starting a session never waits for an upgrade." },
    "launch-picker": { query: launchPickerQuery, mutation: launchPickerMutation,
      label: "Choose the model before a session starts",
      help: "Starting cdx, clx, cgx or ckx on a terminal shows a model picker first. Each host can override this.",
      details: "Off by default. Only a bare launch on a terminal shows it: a prompt, resume, a named model and fleet-started sessions go straight to the engine. --pick and --no-pick decide a single launch. A host follows after its next configuration sync, with cxx 1.1.1 or later." },
    "reverse-dns": { query: reverseDnsQuery, mutation: reverseDnsMutation,
      label: "Look up host names",
      help: "Resolve host names from PTR records for connection metadata and audit logs. Each host can override this.",
      details: "DNS lookups can add latency. Individual hosts can override the fleet's lookup mode." },
    "api-keys-in-chat": { query: apiKeysInChatQuery, mutation: apiKeysInChatMutation,
      label: "Tell agents how to treat keys pasted in chat",
      help: "Agents use keys an operator supplies for the task, without lectures, and avoid echoing or storing them.",
      details: "Applies to every enabled engine. Managed documents update on the next sync or launch; this does not change API permissions." },
    "model-tier-check": { query: modelTierCheckQuery, mutation: modelTierCheckMutation,
      label: "Agents check their model against the task",
      help: "Before starting, agents compare their model tier with the assignment and recommend a stronger model if it falls short.",
      details: "On by default. Agents one tier below the task name a stronger model and continue; two or more tiers below, they stop and recommend one. Read-only scouting takes the tier of the decisions it feeds, never Tier 5 by default. Five tiers, from small fast models to frontier models. Overrides must explicitly acknowledge the mismatch. Recommendations use only the latest enabled models of each host's active engines. This is agent guidance, not a runtime block. Managed documents update on the next sync or launch." },
    "subagent-model-selection": { query: subagentModelSelectionQuery, mutation: subagentModelSelectionMutation,
      label: "Choose models for delegated work",
      help: "Agents assess each delegated task and may choose a stronger or lighter model to fit it.",
      details: "Off by default. Quality comes first. This adds guidance to managed agent documents on the next sync; it does not grant delegation or override user and runtime instructions. The parent remains responsible for review and verification. Available models depend on the host and launcher." },
    "insecure-approval": { query: insecureApprovalQuery, mutation: insecureApprovalMutation,
      label: "Allow access requests",
      help: "Hosts without a secure connection can send an access request; allowing it opens access for a limited time.",
      details: "Access requests need a connected admin client. Turning it off stops new access requests; it does not close open access or domain allowances. Manage requests and open access on Hosts." },
    "claude-account-dialog": { query: claudeAccountDialogQuery, mutation: claudeAccountDialogMutation,
      label: "Switch Claude accounts without asking",
      help: "When the fleet moves a host to another Claude account, sessions continue without the \"belongs to another account\" prompt.",
      details: "On by default. clx sets CLAUDE_CODE_DISABLE_ACCOUNT_DIALOG for every Claude launch (Claude Code 2.1.339+), so pool moves neither prompt nor stop an unattended resume. The conversation's history is then sent with the new account, which may belong to another organization. Off: Claude Code asks again on every move, and claude -p refuses to resume. Takes effect on the next launch with cxx 0.9.242 or later." },
  };
  /** Settings an individual host may override; the count comes from /admin/settings/host-overrides. */
  const overridable = { "auto-update": "auto_update", "launch-picker": "launch_picker", "reverse-dns": "reverse_dns" } as const;
  let { id }: { id: keyof typeof policies } = $props();
  // Each instance has a fixed policy identity for its entire mounted lifetime.
  const policy = untrack(() => policies[id]);
  const query = policy.query();
  const mutation = policy.mutation();
  const overrideKey = untrack(() => (overridable as Record<string, "auto_update" | "launch_picker" | "reverse_dns">)[id]);
  const overrides = overrideKey ? hostOverridesQuery() : null;
  const overrideCount = $derived(overrideKey && overrides ? (overrides?.data?.[overrideKey] ?? null) : undefined);
  // A background refresh of data that is already loaded must not lock the control: the fleet
  // pushes `settings.changed` often, and locking on every refetch makes the page flicker.
  const disabled = $derived(!$authStore.can("settings.manage") || !query.isSuccess || mutation.isPending);
</script>

<PolicyRow {id} label={policy.label} help={policy.help} details={policy.details} {overrideCount} overrideNoun="setting" controlId={`${id}-toggle`}>
  {#snippet control()}
    {#key `${mutation.status}:${query.data?.enabled}`}
      <Switch id={`${id}-toggle`} checked={query.data?.enabled ?? false} {disabled} aria-describedby={`${id}-status`} onCheckedChange={(enabled) => mutation.mutate(enabled)} />
    {/key}
  {/snippet}
  <div id={`${id}-status`} role="status" aria-live="polite" class="text-body-sm text-muted-foreground empty:hidden">
    {#if query.isPending}Loading current setting…
    {:else if query.isError}<span class="text-destructive">Could not load setting: {query.error.message}</span>
    {:else if mutation.isPending}Saving…
    {:else if mutation.isError}<span class="text-destructive">Save failed: {mutation.error.message}. Check the refreshed server value before retrying.</span>
    {:else if mutation.isSuccess}Saved{/if}
  </div>
  {#if query.isError}<Button variant="outline" size="sm" class="mt-1" onclick={() => void query.refetch()}>Retry loading</Button>{/if}
</PolicyRow>
