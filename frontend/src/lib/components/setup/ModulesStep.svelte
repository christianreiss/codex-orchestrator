<script lang="ts">
  /**
   * The two shared stores, both off on a fresh server. They come after the fleet defaults on purpose:
   * before that write their switches do nothing.
   */
  import { createQuery, useQueryClient } from "@tanstack/svelte-query";
  import { fetchProjectsState, updateProjectsState, createProject } from "#lib/api/projects.ts";
  import { secretsApi } from "#lib/api/secrets.ts";
  import { Panel, SettingsRow, StateBlock } from "#lib/components/page/index.ts";
  import { FormField } from "#lib/components/ui/form-field/index.ts";
  import { Input } from "#lib/components/ui/input/index.ts";
  import { Switch } from "#lib/components/ui/switch/index.ts";

  const qc = useQueryClient();
  const projects = createQuery(() => ({ queryKey: ["projects", "state"], queryFn: fetchProjectsState }));
  const secrets = createQuery(() => ({ queryKey: ["secrets", "state"], queryFn: () => secretsApi.getState() }));

  /** What the operator set; `null` follows the server. An unloaded state is never written. */
  let projectsChoice = $state<boolean | null>(null);
  let secretsChoice = $state<boolean | null>(null);
  const projectsOn = $derived(projectsChoice ?? projects.data?.enabled ?? false);
  const secretsOn = $derived(secretsChoice ?? secrets.data?.enabled ?? false);

  let slug = $state("");
  let slugError = $state<string | null>(null);
  let saving = $state(false);
  let failure = $state<string | null>(null);
  const loadError = $derived(projects.error ?? secrets.error);

  export function isBusy(): boolean {
    return saving;
  }
  export function problem(): string | null {
    return failure;
  }
  export function hasPendingInput(): boolean {
    return (projects.data !== undefined && projectsOn !== projects.data.enabled) || (secrets.data !== undefined && secretsOn !== secrets.data.enabled) || (projectsOn && slug.trim() !== "");
  }

  export async function persist(): Promise<boolean> {
    slugError = null;
    failure = null;
    const project = projectsOn ? slug.trim() : "";
    if (project && !/^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(project)) {
      slugError = "Letters, digits, dash and underscore; it starts with a letter or digit.";
      document.getElementById("setup-project-slug")?.focus();
      return false;
    }
    saving = true;
    try {
      if (projects.data && projectsOn !== projects.data.enabled) {
        await updateProjectsState(projectsOn);
        void qc.invalidateQueries({ queryKey: ["projects"] });
      }
      if (secrets.data && secretsOn !== secrets.data.enabled) {
        await secretsApi.setState(secretsOn);
        void qc.invalidateQueries({ queryKey: ["secrets"] });
      }
      if (project && projects.data) {
        await createProject({ slug: project });
        void qc.invalidateQueries({ queryKey: ["projects"] });
      }
      return true;
    } catch (err) {
      failure = err instanceof Error ? err.message : "The modules could not be saved.";
      return false;
    } finally {
      saving = false;
    }
  }
</script>

{#if loadError}
  <StateBlock state="error" cause={loadError} message="Could not load the modules: {loadError.message}" onRetry={() => { void projects.refetch(); void secrets.refetch(); }} />
{:else if projects.isLoading || secrets.isLoading}
  <StateBlock state="loading" rows={2} message="Loading the modules" />
{:else}
  <Panel>
    <SettingsRow label="Projects" labelFor="setup-projects" description="Notes, to-dos, files and memory for each project." descriptionId="setup-projects-about" open={projectsOn}>
      {#snippet info()}<p>Agents read and write them over MCP, and every host gets the skill that coordinates them.</p>{/snippet}
      {#snippet control()}<Switch id="setup-projects" checked={projectsOn} disabled={saving} aria-label="Projects" aria-describedby="setup-projects-about" onCheckedChange={(on) => (projectsChoice = on)} />{/snippet}
      <FormField id="setup-project-slug" label="First project (optional)" hint="Its short name, for example platform." error={slugError ?? undefined}>
        {#snippet children(f)}<Input id="setup-project-slug" bind:value={slug} autocapitalize="none" spellcheck={false} class="max-w-xs" aria-invalid={f.invalid} aria-describedby={f.describedBy} />{/snippet}
      </FormField>
    </SettingsRow>
    <SettingsRow label="Secrets" labelFor="setup-secrets" description="Passwords and keys agents can ask for." descriptionId="setup-secrets-about">
      {#snippet info()}<p>Encrypted on the server and handed out over MCP. A host never writes them to its disk.</p>{/snippet}
      {#snippet control()}<Switch id="setup-secrets" checked={secretsOn} disabled={saving} aria-label="Secrets" aria-describedby="setup-secrets-about" onCheckedChange={(on) => (secretsChoice = on)} />{/snippet}
    </SettingsRow>
  </Panel>
{/if}
