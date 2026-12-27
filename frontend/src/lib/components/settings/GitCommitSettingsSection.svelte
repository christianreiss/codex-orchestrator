<script lang="ts">
  /** How agents write commit messages, on every engine and also while Git merges is off. A choice saves at once. */
  import { toast } from "svelte-sonner";
  import { gitCommitSettingsMutation, gitCommitSettingsQuery, type GitCommitSettings } from "#lib/api/gitDirector.ts";
  import { rowReport, SettingsGroup, SettingsRow, StateBlock } from "#lib/components/page/index.ts";
  import { SimpleSelect } from "#lib/components/ui/select/index.ts";
  import { Switch } from "#lib/components/ui/switch/index.ts";
  import { authStore } from "#lib/stores/auth.ts";

  const query = gitCommitSettingsQuery();
  const mutation = gitCommitSettingsMutation({
    onSuccess: () => toast.success("Commit messages saved; hosts pick it up on their next sync or launch"),
  });
  const data = $derived(query.data);
  const disabled = $derived(!$authStore.can("git_director.manage") || !data || mutation.isPending || query.isFetching);
  let changed = $state<keyof GitCommitSettings>("message_style");
  let engine = $state("Codex");

  function save(key: keyof GitCommitSettings, next: Partial<GitCommitSettings>) {
    if (!data) return;
    changed = key;
    mutation.mutate({ ...data, ...next });
  }
  /** What the row of the changed setting shows about its save. */
  const saveOf = (key: keyof GitCommitSettings) => (changed === key ? rowReport(mutation) : {});
  const preview = $derived(
    "Fix stale host status"
      + (data?.message_style === "long" ? "\n\nRefresh host status after configuration changes so the dashboard shows the current state." : "")
      + (data?.ai_attribution ? `\n\nAI-Assisted-By: ${engine}` : ""),
  );
</script>

<SettingsGroup
  id="git-commit-messages" title="Commit messages" rows={3}
  loading={query.isPending && "Loading commit messages"}
  failed={query.isError && !data && { message: `Could not load the commit message settings: ${query.error.message}`, cause: query.error, onRetry: () => void query.refetch() }}
>
  {#if query.isError}<div class="px-4 py-3"><StateBlock state="stale" cause={query.error} message={`Could not refresh the commit message settings: ${query.error.message}`} onRetry={() => void query.refetch()} /></div>{/if}
  <SettingsRow label="Message length" labelFor="git-commit-style" description="Long adds the reason and what was checked" {...saveOf("message_style")}>
    {#snippet info()}<p>Hosts get it on their next sync or launch. What an operator asks for in a task wins.</p><p>It does not allow agents to commit or push.</p>{/snippet}
    {#snippet control()}
      <SimpleSelect id="git-commit-style" aria-label="Message length" class="min-w-24" value={data?.message_style ?? "short"} {disabled} onValueChange={(value) => save("message_style", { message_style: value === "long" ? "long" : "short" })} options={[{ value: "short", label: "Short" }, { value: "long", label: "Long" }]} />
    {/snippet}
  </SettingsRow>
  <SettingsRow label="AI attribution" labelFor="git-commit-attribution" description="Adds a line that names the engine" {...saveOf("ai_attribution")}>
    {#snippet info()}<p>An AI-Assisted-By trailer. Author and committer stay who they are.</p>{/snippet}
    {#snippet control()}
      <Switch id="git-commit-attribution" aria-label="AI attribution" {disabled} bind:checked={() => data?.ai_attribution ?? false, (ai_attribution) => save("ai_attribution", { ai_attribution })} />
    {/snippet}
  </SettingsRow>
  <SettingsRow label="Preview" open>
    {#snippet control()}
      <SimpleSelect aria-label="Engine" class="min-w-28" bind:value={engine} options={["Codex", "Claude", "Grok", "Kimi Code"].map((name) => ({ value: name, label: name }))} />
    {/snippet}
    <pre aria-label="Commit preview" class="whitespace-pre-wrap break-words rounded-lg bg-muted px-3 py-2.5 font-mono text-body-sm">{preview}</pre>
  </SettingsRow>
</SettingsGroup>
