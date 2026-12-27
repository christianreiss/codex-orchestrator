<script lang="ts">
  /** The most any chat app can be given. Each row opens its own fields and saves only them; a connection never gains anything from it. */
  import type { Config, Policy, Scope } from "#lib/api/connectors.ts";
  import PickList from "#lib/components/access/PickList.svelte";
  import { DraftGuard, EditorForm, SettingsGroup, SettingsRow } from "#lib/components/page/index.ts";
  import { isConfirmCancelled } from "#lib/components/ui/confirm-gate.svelte.ts";
  import { partValue, PARTS, samePart, takePart, type ChatApp, type PartId } from "./connector-model.ts";
  import ScopeEditor from "./ScopeEditor.svelte";

  type Row = PartId | "apps";
  /** `save` rejects when the server refused it, and with a cancelled question when the operator kept things as they are. */
  let { c, apps, save }: { c: Config; apps: readonly ChatApp[]; save: (policy: Policy) => Promise<void> } = $props();

  let scopes = $state<Partial<Record<PartId, Scope>>>({});
  let allowed = $state<Policy["providers"] | null>(null);
  let busy = $state<Row | null>(null);
  let saved = $state<Row | null>(null);
  let failure = $state<{ row: Row; error: unknown } | null>(null);

  const now = $derived(c.policy.ceiling);
  const totals = $derived({ hosts: c.hosts.length, projects: c.projects.length });
  const dirty = (row: Row): boolean => {
    if (row === "apps") return !!allowed && JSON.stringify(allowed) !== JSON.stringify(c.policy.providers);
    const draft = scopes[row];
    return !!draft && !samePart(row, draft, now);
  };
  const anyDirty = $derived(dirty("apps") || PARTS.some((part) => dirty(part.id)));
  const connecting = $derived(apps.filter((app) => c.policy.providers[app.id]).length);
  const picked = $derived(allowed ?? c.policy.providers);

  function undo(row: Row): void {
    failure = null;
    if (row === "apps") allowed = null;
    else delete scopes[row];
  }
  async function store(row: Row): Promise<void> {
    const draft = row === "apps" ? null : scopes[row];
    const policy = $state.snapshot(row === "apps" ? { ...c.policy, providers: picked } : { ...c.policy, ceiling: takePart(row, draft!, now) }) as Policy;
    busy = row;
    failure = null;
    saved = null;
    try {
      await save(policy);
      undo(row);
      saved = row;
    } catch (error) {
      if (!isConfirmCancelled(error)) failure = { row, error };
    } finally {
      busy = null;
    }
  }
</script>

<DraftGuard dirty={anyDirty} />

{#snippet editor(row: Row)}
  <EditorForm dirty={dirty(row)} pending={busy === row} disabled={busy !== null} saved={saved === row} error={failure?.row === row ? failure.error : null} onSave={() => void store(row)} onReset={() => undo(row)}>
    {#if row === "apps"}
      <PickList
        label="Apps" items={apps.map((app) => ({ value: app.id, label: app.name, engine: app.engine }))} picked={apps.filter((app) => picked[app.id]).map((app) => app.id)} disabled={busy !== null}
        onChange={(next) => (allowed = { ...picked, ...Object.fromEntries(apps.map((app) => [app.id, next.includes(app.id)])) })}
      />
    {:else}
      <ScopeEditor part={row} scope={scopes[row] ?? now} onChange={(next) => (scopes[row] = next)} {c} disabled={busy !== null} />
    {/if}
  </EditorForm>
{/snippet}

<SettingsGroup id="limits" title="What apps may do" description="The most an app can be given when somebody connects it.">
  <SettingsRow id="connector-apps" label="Apps that may connect" value={connecting === 0 ? "None" : connecting === apps.length ? "All" : `${connecting} of ${apps.length}`} dirty={dirty("apps")}>{@render editor("apps")}</SettingsRow>
  {#each PARTS as part (part.id)}
    <SettingsRow id="connector-{part.id}" label={part.label} value={partValue(part.id, now, totals)} dirty={dirty(part.id)}>{@render editor(part.id)}</SettingsRow>
  {/each}
</SettingsGroup>
