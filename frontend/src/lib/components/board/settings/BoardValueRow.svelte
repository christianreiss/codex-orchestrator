<script lang="ts">
  /** One value of the board: in words on its row, changed in a small editor below it. Durations are stored in seconds and typed in minutes. */
  import type { Snippet } from "svelte";
  import { EditorForm, SettingsRow } from "#lib/components/page/index.ts";
  import { Input } from "#lib/components/ui/input/index.ts";
  import { Label } from "#lib/components/ui/label/index.ts";
  import { BoardSave } from "./board-save.svelte.ts";
  import { minutesWord } from "./setting-words.ts";

  type Props = {
    slug: string;
    /** Its name in `board_settings_update`. */
    field: "title" | "lease_ttl_seconds" | "disconnect_grace_seconds";
    label: string;
    stored: string | number;
    info?: Snippet;
    dirty?: boolean;
    onSaved: () => void;
  };
  let { slug, field, label, stored, info, dirty = $bindable(false), onSaved }: Props = $props();

  const minutes = $derived(typeof stored === "number");
  const asText = $derived(typeof stored === "number" ? String(Math.round(stored / 60)) : stored);
  let open = $state(false);
  let draft = $state<string | null>(null);
  const save = new BoardSave();
  const value = $derived(String(draft ?? asText).trim());
  const changed = $derived(draft !== null && value !== asText);
  const valid = $derived(minutes ? Number(value) > 0 : value !== "");
  const problem = $derived(changed && !valid ? (minutes ? "Enter at least 1 minute." : "Enter a name.") : (save.fields[field] ?? save.error));
  $effect(() => { dirty = changed; });

  async function submit() {
    if ((await save.run("board_settings_update", { slug, [field]: minutes ? Number(value) * 60 : value })) === null) return;
    draft = null;
    open = false;
    onSaved();
  }
</script>

<SettingsRow {label} value={typeof stored === "number" ? minutesWord(stored) : stored} {info} bind:open dirty={changed} pending={save.busy} saved={save.saved}>
  <EditorForm label={label} dirty={changed} {valid} pending={save.busy} saveLabel="Save" onSave={() => void submit()} onReset={() => { draft = null; save.reset(); }}>
    <div class="space-y-1.5">
      <Label for="board-{field}">{label}{minutes ? " in minutes" : ""}</Label>
      <Input id="board-{field}" class={minutes ? "w-28" : undefined} type={minutes ? "number" : "text"} min={minutes ? 1 : undefined} bind:value={() => draft ?? asText, (next) => (draft = String(next ?? ""))} aria-invalid={problem ? true : undefined} aria-describedby={problem ? `board-${field}-error` : undefined} />
      {#if problem}<p id="board-{field}-error" role="alert" class="text-body-sm text-destructive">{problem}</p>{/if}
    </div>
  </EditorForm>
</SettingsRow>
