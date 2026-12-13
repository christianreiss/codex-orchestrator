<script lang="ts">
  /**
   * Per-host secret scope: which fleet secrets this host's agents may list,
   * read, store and delete. Explicit save, because a half-typed list must never
   * narrow (or widen) what a running host can reach.
   */
  import { untrack } from "svelte";
  import StateBlock from "#lib/components/page/StateBlock.svelte";
  import { useQueryClient } from "@tanstack/svelte-query";
  import { DraftGuard, SaveState, Section } from "#lib/components/page/index.ts";
  import { Button } from "#lib/components/ui/button/index.ts";
  import { FormField } from "#lib/components/ui/form-field/index.ts";
  import { Label } from "#lib/components/ui/label/index.ts";
  import { RadioGroup, RadioGroupItem } from "#lib/components/ui/radio-group/index.ts";
  import { Textarea } from "#lib/components/ui/textarea/index.ts";
  import { createHostSecretScopeMutation, hostSecretScopeQuery, parseSecretScopeDraft } from "#lib/api/hosts.ts";
  import { authStore } from "#lib/stores/auth.ts";

  type Props = { id: string };
  let { id }: Props = $props();

  const qc = useQueryClient();
  const query = $derived(hostSecretScopeQuery(id));
  const save = createHostSecretScopeMutation(qc);

  type Mode = "all" | "only";
  let mode = $state<Mode>("all");
  let text = $state("");
  let baseline = $state<string | null>(null);
  let seededFor: string | null = null;

  const key = (m: Mode, entries: string[]) => (m === "all" ? "all" : `only:${entries.join("\n")}`);
  const entries = $derived(parseSecretScopeDraft(text));
  const current = $derived(key(mode, entries));
  const dirty = $derived(baseline !== null && current !== baseline);
  const storedKey = $derived(
    query.data ? key(query.data.scope === null ? "all" : "only", query.data.scope ?? []) : null,
  );
  const conflict = $derived(dirty && storedKey !== null && storedKey !== baseline);
  const canManage = $derived($authStore.can("secrets.manage"));
  const busy = $derived(save.isPending);

  function adopt(scope: string[] | null) {
    mode = scope === null ? "all" : "only";
    text = (scope ?? []).join("\n");
    baseline = key(mode, scope ?? []);
  }
  $effect(() => {
    const data = query.data;
    if (!data) return;
    untrack(() => {
      if (seededFor !== id || !dirty) {
        seededFor = id;
        adopt(data.scope);
      }
    });
  });

  async function submit() {
    if (!canManage || busy || !dirty) return;
    try {
      adopt((await save.mutateAsync({ id, scope: mode === "all" ? null : entries })).scope);
    } catch {
      // SaveState shows the failure; the draft stays.
    }
  }
  function reset() {
    adopt(query.data?.scope ?? null);
    save.reset();
  }
  function choose(value: string) {
    if (value !== "all" && value !== "only") return;
    mode = value;
    save.reset();
  }
  const options: Array<{ value: Mode; label: string; description: string }> = [
    { value: "all", label: "All fleet secrets", description: "Agents on this host can list and read every secret (default)." },
    { value: "only", label: "Only listed secrets", description: "Everything else is hidden from this host and refused, including cxx secret exec." },
  ];
</script>

<DraftGuard {dirty} />
<Section
  title="Secret scope"
  description="Limit which fleet secrets agents on this host can use. Use it for hosts that read untrusted input."
>
  {#if query.isPending}
    <StateBlock state="loading" rows={3} message="Loading secret scope" />
  {:else if query.isError}
    <StateBlock state="error" cause={query.error} message={`Could not load the secret scope: ${query.error.message}`} onRetry={() => void query.refetch()} retryLabel="Retry secret scope" />
  {:else}
    <form class="space-y-3" onsubmit={(event) => { event.preventDefault(); void submit(); }}>
      <RadioGroup
        value={mode}
        onValueChange={choose}
        disabled={!canManage || busy}
        class="grid grid-cols-1 gap-2 sm:grid-cols-2"
        aria-label="Secret access"
      >
        {#each options as option (option.value)}
          <Label
            for={`host-secret-scope-${option.value}`}
            class="flex cursor-pointer items-start gap-3 rounded-md border p-3 hover:bg-muted/50 has-[[data-state=checked]]:border-primary"
          >
            <RadioGroupItem id={`host-secret-scope-${option.value}`} value={option.value} class="mt-0.5" />
            <span>
              <span class="block text-body font-medium">{option.label}</span>
              <span class="block text-body-sm font-normal text-muted-foreground">{option.description}</span>
            </span>
          </Label>
        {/each}
      </RadioGroup>
      {#if mode === "only"}
        <FormField
          id="host-secret-scope-entries"
          label="Allowed secrets"
          hint="One per line: an exact slug, or a prefix ending in * (tower.* allows tower.a but not tower or towerx)."
        >
          <Textarea
            id="host-secret-scope-entries"
            bind:value={text}
            rows={5}
            class="font-mono text-body-sm"
            placeholder="tower.recherche-token"
            disabled={!canManage || busy}
            aria-describedby="host-secret-scope-entries-hint"
            oninput={() => save.reset()}
          />
        </FormField>
        {#if entries.length === 0}
          <p role="status" class="rounded-md border border-warning/40 bg-warning/10 p-3 text-body-sm">
            No secrets listed: agents on this host will not be able to use any secret.
          </p>
        {/if}
      {/if}
      <p class="text-body-sm text-muted-foreground">
        Changes need Save and apply to the host's next secret request. The console and admin views are not limited.
      </p>
      {#if !canManage}
        <p class="text-body-sm text-muted-foreground">You can view this scope. Changing it needs secrets management access.</p>
      {/if}
      {#if conflict}
        <p role="alert" class="rounded-md border border-warning/40 bg-warning/10 p-3 text-body-sm">
          The secret scope changed elsewhere. Your draft is kept. Reset loads the current scope.
        </p>
      {/if}
      <div class="flex flex-wrap items-center gap-2">
        <Button size="sm" type="submit" disabled={!canManage || busy || !dirty || conflict}>Save secret scope</Button>
        <Button size="sm" variant="outline" type="button" onclick={reset} disabled={busy || !dirty}>Reset</Button>
      </div>
      <SaveState pending={busy} error={save.error} {dirty} saved={save.isSuccess} />
    </form>
  {/if}
</Section>
