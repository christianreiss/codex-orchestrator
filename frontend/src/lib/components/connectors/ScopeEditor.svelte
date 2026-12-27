<script lang="ts">
  /** The fields of one part of a scope: what may be done there, the riskier rights, and to which objects. With a `limit` only what it allows is offered. */
  import type { Config, Scope } from "#lib/api/connectors.ts";
  import PickList from "#lib/components/access/PickList.svelte";
  import { Checkbox } from "#lib/components/ui/checkbox/index.ts";
  import { SimpleSelect } from "#lib/components/ui/select/index.ts";
  import { accessOptions, PARTS, reaches, setAccess, type PartId } from "./connector-model.ts";

  type Props = { part: PartId; scope: Scope; onChange: (next: Scope) => void; c: Pick<Config, "hosts" | "projects" | "catalog">; limit?: Scope; disabled?: boolean };
  let { part, scope, onChange, c, limit, disabled = false }: Props = $props();
  const uid = $props.id();

  const { areas, rights } = $derived(PARTS.find((entry) => entry.id === part)!);
  const shownAreas = $derived(part === "shared" && !scope.global ? [] : areas.filter((area) => !limit || limit.categories[area.id]));
  const shownRights = $derived(shownAreas.length ? rights.filter((right) => (!limit || limit.sensitive.includes(right.id)) && reaches(scope, right)) : []);
  const open = $derived(areas.some((area) => scope.categories[area.id]));
  const hosts = $derived(c.hosts.filter((host) => !limit || limit.hosts.includes(host.id)).map((host) => ({ value: host.id, label: host.name })));
  const projects = $derived(c.projects.filter((slug) => !limit || limit.projects.includes(slug)).map((slug) => ({ value: slug, label: slug })));
  // A tool somebody named that this server no longer has stays on the list, so it can be taken off.
  const tools = $derived([
    ...c.catalog.filter((tool) => !limit?.tools.length || limit.tools.includes(tool.name)).map((tool) => ({ value: tool.name, label: tool.name, description: tool.description })),
    ...scope.tools.filter((name) => !c.catalog.some((tool) => tool.name === name)).map((name) => ({ value: name, label: name, description: "This server has no such tool." })),
  ]);
  const setRight = (id: string, on: boolean) => onChange({ ...scope, sensitive: on ? [...scope.sensitive, id] : scope.sensitive.filter((entry) => entry !== id) });
</script>

{#snippet box(id: string, label: string, hint: string | undefined, checked: boolean, set: (on: boolean) => void)}
  <label for="{uid}-{id}" class="relative flex min-h-9 cursor-pointer items-start gap-2.5 py-1.5 text-body pointer-coarse:min-h-11">
    <Checkbox id="{uid}-{id}" {checked} {disabled} onCheckedChange={(on) => set(on === true)} class="static after:inset-0" aria-label={label} aria-describedby={hint ? `${uid}-${id}-hint` : undefined} />
    <span class="min-w-0">{label}{#if hint}<span id="{uid}-{id}-hint" class="block text-body-sm text-muted-foreground">{hint}</span>{/if}</span>
  </label>
{/snippet}

{#if part === "tools"}
  <PickList label="Only these tools" hint="With none picked, every tool the rows above allow." items={tools} picked={scope.tools} onChange={(next) => onChange({ ...scope, tools: next })} columns={1} {disabled} />
{:else}
  <div>
    {#if part === "shared"}{@render box("global", "Data the whole fleet shares", undefined, scope.global, (on) => onChange({ ...scope, global: on }))}{/if}
    {#each shownAreas as area (area.id)}
      <div class="flex min-h-11 items-center justify-between gap-3 py-1">
        <label for="{uid}-{area.id}" class="min-w-0 text-body">{areas.length === 1 ? "Access" : area.label}</label>
        <SimpleSelect id="{uid}-{area.id}" aria-label="{area.label} access" class="w-40 shrink-0" {disabled} value={scope.categories[area.id] ?? "off"} options={accessOptions(limit?.categories[area.id])} onValueChange={(access) => onChange(setAccess(scope, area.id, access))} />
      </div>
    {/each}
    {#each shownRights as right (right.id)}{@render box(right.id, right.label, right.hint, scope.sensitive.includes(right.id), (on) => setRight(right.id, on))}{/each}
  </div>
  {#if part === "hosts" && open}<PickList label="Which hosts" items={hosts} picked={scope.hosts} onChange={(next) => onChange({ ...scope, hosts: next })} empty="No host to pick from." {disabled} />{/if}
  {#if part === "projects" && open}<PickList label="Which projects" items={projects} picked={scope.projects} onChange={(next) => onChange({ ...scope, projects: next })} empty="No project to pick from." {disabled} />{/if}
{/if}
