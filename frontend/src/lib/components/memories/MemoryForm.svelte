<script lang="ts">
  /**
   * Writes a memory down or corrects one. Who finds it and its key are fixed once it exists. The draft
   * belongs to the version it began from: a refresh leaves it alone, a newer version on the server is a
   * conflict the operator decides.
   */
  import { tick, untrack } from "svelte";
  import { createMutation, createQuery, useQueryClient } from "@tanstack/svelte-query";
  import { toast } from "svelte-sonner";
  import { ApiError } from "#lib/api/client.ts";
  import { hostsListQuery } from "#lib/api/hosts.ts";
  import { memoriesApi, memoriesKeys, type MemoryRecord, type MemoryScope } from "#lib/api/memories.ts";
  import { fetchProjects, projectKeys } from "#lib/api/projects.ts";
  import KeyValueList, { type KeyValueRow } from "#lib/components/authoring/KeyValueList.svelte";
  import { DraftGuard, MoreOptions, SegmentedControl } from "#lib/components/page/index.ts";
  import { Button } from "#lib/components/ui/button/index.ts";
  import { FormField } from "#lib/components/ui/form-field/index.ts";
  import { Input } from "#lib/components/ui/input/index.ts";
  import { Label } from "#lib/components/ui/label/index.ts";
  import { SimpleSelect } from "#lib/components/ui/select/index.ts";
  import * as Sheet from "#lib/components/ui/sheet/index.ts";
  import { Textarea } from "#lib/components/ui/textarea/index.ts";
  import { engineLabel, isEngine } from "#lib/constants/engines.ts";
  import { useFleetEngines } from "#lib/engines/fleet-engines.ts";
  import { copyTextToClipboard } from "#lib/utils/clipboard.ts";
  import { askDiscard } from "#lib/utils/discard.svelte.ts";
  import { SCOPE_LABEL } from "./atlas-types";

  type Props = { memory?: MemoryRecord; onSaved: (memory: MemoryRecord) => void; onCancel: () => void };
  let { memory, onSaved, onCancel }: Props = $props();
  const qc = useQueryClient();
  const fleet = useFleetEngines();

  type Draft = {
    scope: MemoryScope; id: string; host: string; project: string; title: string; summary: string; content: string; tags: string; engine: string;
    fields: KeyValueRow[];
    /** Nested or null values do not fit into "name: value" rows; such a memory edits its extra fields as JSON. */
    json: string | null;
  };
  const isPlain = (value: unknown) => ["string", "number", "boolean"].includes(typeof value);
  function draftOf(record?: MemoryRecord): Draft {
    const extra = Object.entries(record?.metadata ?? {});
    const plain = extra.every(([, value]) => isPlain(value));
    return {
      scope: record?.scope ?? "shared", id: record?.id ?? "", host: record?.host_id == null ? "" : String(record.host_id), project: record?.project_slug ?? "",
      title: record?.title ?? "", summary: record?.summary ?? "", content: record?.content ?? "", tags: (record?.tags ?? []).join(", "), engine: record?.engine ?? "",
      fields: plain ? extra.map(([key, value]) => ({ key, value: String(value) })) : [],
      json: plain ? null : JSON.stringify(record!.metadata, null, 2),
    };
  }
  let base = $state.raw(untrack(() => memory));
  let draft = $state(untrack(() => draftOf(memory)));
  let baseline = $state(untrack(() => JSON.stringify(draftOf(memory))));
  const dirty = $derived(JSON.stringify(draft) !== baseline);

  const isNew = untrack(() => !memory);
  const hosts = isNew ? hostsListQuery() : null;
  const projects = isNew ? createQuery(() => ({ queryKey: projectKeys.list, queryFn: fetchProjects })) : null;
  // A stored engine that is switched off now stays the current value.
  const engines = $derived(isEngine(draft.engine) && !$fleet.isEnabled(draft.engine) ? [...$fleet.enabled, draft.engine] : $fleet.enabled);

  type Field = "id" | "owner" | "content" | "json";
  let errors = $state<Partial<Record<Field, string>>>({});
  let more = $state(false);
  let conflict = $state<string | null>(null);

  const tags = () => [...new Set(draft.tags.split(",").map((tag) => tag.trim()).filter(Boolean))];
  /** Values keep the type they were stored with where the new text still fits it. */
  function metadata(): Record<string, unknown> | null {
    if (draft.json !== null) {
      const text = draft.json.trim();
      const parsed: unknown = !text ? null : JSON.parse(text);
      if (parsed !== null && (Array.isArray(parsed) || typeof parsed !== "object")) throw new Error("not an object");
      return parsed as Record<string, unknown> | null;
    }
    const typed = (key: string, value: string) => {
      const before = typeof base?.metadata?.[key];
      if (before === "number" && value.trim() !== "" && Number.isFinite(Number(value))) return Number(value);
      return before === "boolean" && (value === "true" || value === "false") ? value === "true" : value;
    };
    return Object.fromEntries(draft.fields.map(({ key, value }) => [key.trim(), value] as const).filter(([key]) => key).map(([key, value]) => [key, typed(key, value)]));
  }
  function check(): Partial<Record<Field, string>> {
    const found: Partial<Record<Field, string>> = {};
    if (!draft.id.trim()) found.id = "Give it a key.";
    if (draft.scope === "host" && !draft.host) found.owner = "Choose the host.";
    if (draft.scope === "project" && !draft.project) found.owner = "Choose the project.";
    if (!draft.content.trim()) found.content = "Write the text down first.";
    try { metadata(); } catch { found.json = "This has to be a JSON object."; }
    return found;
  }

  const save = createMutation(() => ({
    mutationFn: () => {
      const body = { content: draft.content, metadata: metadata(), tags: tags() };
      const labels = draft.scope === "project" ? {} : { summary: draft.summary.trim() || null, engine: draft.engine || null, ...(draft.scope === "shared" ? { title: draft.title.trim() || null } : {}) };
      if (base) return memoriesApi.update(base.scope, base.record_id, { expected_etag: base.etag, ...body, ...labels });
      const owner = draft.scope === "host" ? { host_id: Number(draft.host) } : draft.scope === "project" ? { project_slug: draft.project } : {};
      return memoriesApi.create(draft.scope, { id: draft.id.trim(), ...body, ...labels, ...owner });
    },
    meta: { inlineError: true },
    onSuccess: ({ status, memory: stored }) => {
      toast.success(isNew ? "Memory created" : status === "unchanged" ? "Nothing changed" : "Memory saved");
      baseline = JSON.stringify(draft);
      qc.setQueryData(memoriesKeys.detail(stored.scope, stored.record_id), { status: "ok", memory: stored });
      void qc.invalidateQueries({ queryKey: memoriesKeys.all });
      onSaved(stored);
    },
    onError: (error) => {
      if (base && error instanceof ApiError && (error.status === 409 || error.code === "memory_conflict")) conflict = error.message;
    },
  }));

  const IDS: Record<Field, string> = { id: "memory-id", owner: "memory-owner", content: "memory-content", json: "memory-metadata" };
  async function submit(event: SubmitEvent) {
    event.preventDefault();
    conflict = null;
    errors = check();
    const first = (["owner", "id", "content", "json"] as const).find((field) => errors[field]);
    if (!first) return save.mutate();
    if (first === "json") more = true;
    await tick();
    document.getElementById(IDS[first])?.focus();
  }

  /** Asked by whoever closes the form: a draft is never dropped without a question. */
  export async function mayClose(): Promise<boolean> {
    return !save.isPending && (!dirty || (await askDiscard(isNew ? "Discard the new memory?" : "Discard your changes to this memory?")));
  }

  let reloading = $state(false);
  async function loadLatest() {
    if (!base) return;
    reloading = true;
    try {
      const latest = await memoriesApi.detail(base.scope, base.record_id);
      qc.setQueryData(memoriesKeys.detail(base.scope, base.record_id), latest);
      base = latest.memory;
      draft = draftOf(latest.memory);
      baseline = JSON.stringify(draft);
      conflict = null;
      save.reset();
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Could not load the memory");
    } finally {
      reloading = false;
    }
  }
  async function copyDraft() {
    if (await copyTextToClipboard(JSON.stringify({ ...draft, tags: tags() }, null, 2))) toast.success("Draft copied");
    else toast.error("Could not copy the draft");
  }
</script>

<DraftGuard {dirty} />

{#snippet labels()}
  {#if draft.scope === "shared"}<FormField id="memory-title" label="Title"><Input id="memory-title" bind:value={draft.title} autocomplete="off" /></FormField>{/if}
  {#if draft.scope !== "project"}
    <FormField id="memory-summary" label="What it says" hint="One line for the list and for agents that search.">
      {#snippet children(field)}<Input id="memory-summary" bind:value={draft.summary} autocomplete="off" aria-describedby={field.describedBy} />{/snippet}
    </FormField>
  {/if}
  <FormField id="memory-tags" label="Tags" hint="Separated by commas.">
    {#snippet children(field)}<Input id="memory-tags" bind:value={draft.tags} autocomplete="off" aria-describedby={field.describedBy} />{/snippet}
  </FormField>
{/snippet}

{#snippet rest()}
  {#if draft.scope !== "project"}
    <FormField id="memory-engine" label="Written by">
      <SimpleSelect id="memory-engine" class="w-full" value={draft.engine || "none"} options={[{ value: "none", label: "Not set" }, ...engines.map((engine) => ({ value: engine, label: engineLabel(engine) }))]} onValueChange={(value) => (draft.engine = value === "none" ? "" : value)} />
    </FormField>
  {/if}
  {#if draft.json === null}
    <div class="space-y-1.5">
      <Label id="memory-fields">Extra fields</Label>
      <KeyValueList bind:rows={draft.fields} labelledby="memory-fields" keyLabel="Name" keyPlaceholder="name" valuePlaceholder="value" addLabel="Add field" />
    </div>
  {:else}
    <FormField id="memory-metadata" label="Extra fields" hint="They hold nested values, so they are edited as JSON." error={errors.json}>
      {#snippet children(field)}<Textarea id="memory-metadata" bind:value={() => draft.json, (value) => (draft.json = value ?? "")} rows={6} class="font-mono text-body-sm" spellcheck={false} aria-describedby={field.describedBy} aria-invalid={field.invalid} />{/snippet}
    </FormField>
  {/if}
{/snippet}

<form class="flex flex-1 flex-col" onsubmit={submit} novalidate>
  <fieldset disabled={save.isPending} class="min-w-0 space-y-5 pb-6">
    {#if isNew}
      <div class="space-y-1.5">
        <p class="text-body font-medium">Who finds it</p>
        <SegmentedControl label="Who finds it" options={(["shared", "project", "host"] as const).map((value) => ({ value, label: SCOPE_LABEL[value] }))} value={draft.scope} onChange={(scope) => { draft.scope = scope; errors = {}; }} />
      </div>
      {#if draft.scope !== "shared"}
        <FormField id="memory-owner" label={draft.scope === "host" ? "Host" : "Project"} error={errors.owner}>
          {#if draft.scope === "host"}<SimpleSelect id="memory-owner" class="w-full" placeholder="Choose a host" value={draft.host} options={(hosts?.data?.hosts ?? []).map((host) => ({ value: String(host.id), label: host.fqdn }))} onValueChange={(value) => (draft.host = value)} />
          {:else}<SimpleSelect id="memory-owner" class="w-full" placeholder="Choose a project" value={draft.project} options={(projects?.data?.projects ?? []).map((project) => ({ value: project.slug, label: project.title }))} onValueChange={(value) => (draft.project = value)} />{/if}
        </FormField>
      {/if}
      <FormField id="memory-id" label="Key" hint="Agents ask for it by this name. It cannot be changed later." error={errors.id}>
        {#snippet children(field)}<Input id="memory-id" class="font-mono" bind:value={draft.id} placeholder={draft.scope === "shared" ? "deploy.runbook" : "decision-key"} autocomplete="off" autocapitalize="off" spellcheck={false} aria-describedby={field.describedBy} aria-invalid={field.invalid} />{/snippet}
      </FormField>
    {/if}
    <FormField id="memory-content" label="Text" error={errors.content}>
      {#snippet children(field)}<Textarea id="memory-content" bind:value={draft.content} rows={isNew ? 10 : 16} class="font-mono text-body-sm" placeholder={isNew ? "Markdown" : undefined} spellcheck={false} aria-describedby={field.describedBy} aria-invalid={field.invalid} />{/snippet}
    </FormField>
    {#if isNew}
      <MoreOptions bind:open={more}>{@render labels()}{@render rest()}</MoreOptions>
    {:else}
      {@render labels()}
      <MoreOptions bind:open={more}>{@render rest()}</MoreOptions>
    {/if}
  </fieldset>

  <Sheet.Footer>
    {#if conflict}
      <div role="alert" class="w-full rounded-lg bg-destructive-muted px-4 py-3 text-body text-destructive-muted-foreground">
        <p class="font-medium">This memory changed elsewhere</p>
        <p class="text-body-sm">{conflict} Your draft is still here; the latest version would replace it.</p>
        <div class="mt-2 flex flex-wrap gap-2 text-foreground">
          <Button size="sm" variant="outline" onclick={() => void copyDraft()}>Copy draft</Button>
          <Button size="sm" variant="outline" disabled={reloading} onclick={() => void loadLatest()}>{reloading ? "Loading…" : "Load the latest"}</Button>
        </div>
      </div>
    {:else if save.error}<p role="alert" class="mr-auto min-w-0 flex-1 basis-48 text-body-sm text-destructive">{save.error.message}</p>{/if}
    <Button type="button" variant="outline" disabled={save.isPending} onclick={async () => { if (await mayClose()) onCancel(); }}>Cancel</Button>
    <Button type="submit" disabled={save.isPending}>{save.isPending ? "Saving…" : isNew ? "Create memory" : "Save memory"}</Button>
  </Sheet.Footer>
</form>
