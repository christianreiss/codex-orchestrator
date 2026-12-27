<script lang="ts">
  /** The fields of one lane: its title and how many cards fit. What it means for the flow of cards sits under "More options"; a fixed template keeps that to itself. */
  import { untrack } from "svelte";
  import { EditorForm, MoreOptions } from "#lib/components/page/index.ts";
  import { Checkbox } from "#lib/components/ui/checkbox/index.ts";
  import { FormField } from "#lib/components/ui/form-field/index.ts";
  import { Input } from "#lib/components/ui/input/index.ts";
  import { SimpleSelect } from "#lib/components/ui/select/index.ts";
  import type { BoardColumn } from "#lib/api/board.ts";
  import { BoardSave } from "./board-save.svelte.ts";
  import { LANE_KINDS, LANE_ROLES, laneEdited, laneKey, type LaneEdit } from "./setting-words.ts";

  type Props = {
    slug: string;
    /** The lane to change; none adds one. */
    column?: BoardColumn;
    columns: readonly BoardColumn[];
    /** The board's template fixes everything but title and limit. */
    fixed?: boolean;
    /** What was typed and what it started from. The list holds it: a folded row has no editor. */
    edit?: LaneEdit;
    onSaved: () => void;
  };
  let { slug, column, columns, fixed = false, edit = $bindable(), onSaved }: Props = $props();
  const uid = $props.id();

  const stored = $derived({
    title: column?.title ?? "", wip: column?.wip_limit ? String(column.wip_limit) : "", kind: column?.kind ?? "work",
    next: column?.next ?? "", roles: [...(column?.allowed_roles ?? [])], meaning: column?.meaning ?? "", key: "",
  });
  /** The draft remembers what it started from: a change somebody else saves meanwhile is not taken for one's own. */
  const fresh = (): LaneEdit => ({ draft: $state.snapshot(stored), start: JSON.stringify(stored) });
  untrack(() => { if (!laneEdited(edit)) edit = fresh(); });
  const draft = $derived(edit!.draft);
  const changed = $derived(laneEdited(edit));
  function reset() { edit = fresh(); save.reset(); }

  const save = new BoardSave();
  let restOpen = $state(false);
  const key = $derived(draft.key.trim() || laneKey(draft.title));
  const FOLDED = ["key", "kind", "next", "allowed_roles", "meaning"];
  $effect(() => { if (FOLDED.some((name) => save.fields[name])) restOpen = true; });
  const refusal = $derived(["title", "wip_limit", ...FOLDED].some((name) => save.fields[name]) ? null : save.error);
  const summary = $derived([LANE_KINDS.find((kind) => kind.value === draft.kind)?.label, draft.next && `then ${columns.find((entry) => entry.key === draft.next)?.title ?? draft.next}`, draft.roles.join(", ")].filter(Boolean).join(" · "));

  async function submit() {
    const was = JSON.parse(edit!.start) as LaneEdit["draft"];
    const input: Record<string, unknown> = column ? { column: column.key } : { key };
    const set = (name: string, now: unknown, before: unknown) => { if (!column || JSON.stringify(now) !== JSON.stringify(before)) input[name] = now; };
    const limit = (text: string) => (String(text ?? "").trim() ? Number(text) : null);
    set("title", draft.title.trim(), was.title);
    set("wip_limit", limit(draft.wip), limit(was.wip));
    if (!fixed) {
      set("meaning", draft.meaning.trim() || null, was.meaning || null);
      set("kind", draft.kind, was.kind);
      set("next", draft.next || null, was.next || null);
      set("allowed_roles", draft.roles.length ? draft.roles : null, was.roles.length ? was.roles : null);
    }
    if ((await save.run("board_column_upsert", { slug, ...input })) === null) return;
    edit!.start = JSON.stringify(draft);
    onSaved();
  }
</script>

<EditorForm label={column ? `Lane ${column.title}` : "New lane"} dirty={changed} valid={draft.title.trim() !== "" && key !== ""} pending={save.busy} saveLabel={column ? "Save lane" : "Add lane"} onSave={() => void submit()} onReset={reset}>
  <div class="grid grid-cols-[minmax(0,1fr)_7rem] items-start gap-4">
    <FormField id="{uid}-title" label="Title" error={changed && !draft.title.trim() ? "Give the lane a title." : save.fields.title}>
      {#snippet children(control)}<Input id="{uid}-title" bind:value={draft.title} autocomplete="off" aria-describedby={control.describedBy} aria-invalid={control.invalid} />{/snippet}
    </FormField>
    <FormField id="{uid}-wip" label="Card limit" error={save.fields.wip_limit}>
      {#snippet children(control)}<Input id="{uid}-wip" type="number" min="1" max="999" placeholder="No limit" bind:value={() => draft.wip, (next) => (draft.wip = String(next ?? ""))} aria-describedby={control.describedBy} aria-invalid={control.invalid} />{/snippet}
    </FormField>
  </div>
  {#if !fixed}
    <MoreOptions {summary} bind:open={restOpen}>
      <div class="grid gap-4 sm:grid-cols-2">
        <FormField id="{uid}-kind" label="Kind" error={save.fields.kind}><SimpleSelect id="{uid}-kind" class="w-full" options={LANE_KINDS} value={draft.kind} onValueChange={(value) => (draft.kind = value as typeof draft.kind)} /></FormField>
        <FormField id="{uid}-next" label="Next lane" error={save.fields.next}><SimpleSelect id="{uid}-next" class="w-full" options={[{ value: "", label: "None" }, ...columns.filter((entry) => entry.key !== column?.key).map((entry) => ({ value: entry.key, label: entry.title }))]} value={draft.next} onValueChange={(value) => (draft.next = value)} /></FormField>
      </div>
      <fieldset class="space-y-1.5">
        <legend class="text-body-sm font-medium">Expected roles</legend>
        <div class="flex flex-wrap gap-x-4 gap-y-2">
          {#each LANE_ROLES as role (role)}
            <label class="flex min-h-8 items-center gap-2 text-body" for="{uid}-{role}"><Checkbox id="{uid}-{role}" aria-label={role} checked={draft.roles.includes(role)} onCheckedChange={(on) => (draft.roles = on ? [...draft.roles, role] : draft.roles.filter((entry) => entry !== role))} />{role}</label>
          {/each}
        </div>
        <p class="text-body-sm {save.fields.allowed_roles ? 'text-destructive' : 'text-muted-foreground'}">{save.fields.allowed_roles ?? "None chosen: anyone. Another role is noted, never refused."}</p>
      </fieldset>
      <FormField id="{uid}-meaning" label="What a card here means" error={save.fields.meaning}>
        {#snippet children(control)}<Input id="{uid}-meaning" bind:value={draft.meaning} aria-describedby={control.describedBy} aria-invalid={control.invalid} />{/snippet}
      </FormField>
      {#if !column}
        <FormField id="{uid}-key" label="Key" hint="Agents name the lane by it. It never changes." error={save.fields.key}>
          {#snippet children(control)}<Input id="{uid}-key" class="font-mono text-body-sm" bind:value={draft.key} placeholder={laneKey(draft.title) || "in_review"} autocomplete="off" spellcheck={false} aria-describedby={control.describedBy} aria-invalid={control.invalid} />{/snippet}
        </FormField>
      {/if}
    </MoreOptions>
  {/if}
  {#snippet more()}{#if refusal}<p role="alert" class="basis-full text-body-sm text-destructive">{refusal}</p>{/if}{/snippet}
</EditorForm>
