<script lang="ts">
  /** The fields of one question asked before a run. */
  import type { WorkflowDocument } from "#lib/api/workflows.ts";
  import { MoreOptions } from "#lib/components/page/index.ts";
  import { Checkbox } from "#lib/components/ui/checkbox/index.ts";
  import { FormField } from "#lib/components/ui/form-field/index.ts";
  import { Input } from "#lib/components/ui/input/index.ts";
  import { SimpleSelect } from "#lib/components/ui/select/index.ts";
  import { Textarea } from "#lib/components/ui/textarea/index.ts";
  import { INPUT_WORDS } from "./helpers";

  type Question = WorkflowDocument["inputs"][number];
  /** `fresh`: added in this session, so its key still follows the question's words. */
  type Props = { question: Question; index: number; errors: Record<string, string>; fresh: boolean };
  let { question = $bindable(), index, errors, fresh }: Props = $props();
  const id = (field: string) => `input-${field}-${index}`;
  const keyFrom = (label: string) => label.normalize("NFKD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "").slice(0, 40).replace(/_+$/, "");
  const TYPES = Object.entries(INPUT_WORDS).map(([value, label]) => ({ value, label }));

  function rename(label: string) {
    if (fresh && question.key === keyFrom(question.label)) question.key = keyFrom(label);
    question.label = label;
  }
  function retype(type: Question["type"]) {
    question.type = type;
    delete question.default;
    if (type === "enum") question.options ??= [];
    else delete question.options;
  }
  let more = $state(false);
  $effect(() => { if (errors[id("key")] || errors[id("default")]) more = true; });
  const summary = $derived([question.key ? `key ${question.key}` : "", question.default !== undefined ? `usually ${typeof question.default === "boolean" ? (question.default ? "yes" : "no") : question.default}` : ""].filter(Boolean).join(", "));
</script>

<div class="space-y-4">
  <FormField id={id("label")} label="Question" required error={errors[id("label")]}>{#snippet children(field)}<Input id={id("label")} value={question.label} aria-invalid={field.invalid} aria-describedby={field.describedBy} oninput={(event) => rename(event.currentTarget.value)} />{/snippet}</FormField>
  <div class="flex flex-wrap items-end gap-x-6 gap-y-3">
    <FormField id={id("type")} label="Answer" class="w-44"><SimpleSelect id={id("type")} class="w-full" value={question.type} options={TYPES} onValueChange={(value) => retype(value as Question["type"])} /></FormField>
    <label class="flex min-h-9 items-center gap-2.5 text-body"><Checkbox bind:checked={question.required} />Must be answered</label>
  </div>
  {#if question.type === "enum"}
    <FormField id={id("options")} label="Choices, one per line" required error={errors[id("options")]}>{#snippet children(field)}<Textarea id={id("options")} rows={3} class="[field-sizing:content] max-h-64" value={question.options?.join("\n") ?? ""} aria-invalid={field.invalid} aria-describedby={field.describedBy} oninput={(event) => (question.options = event.currentTarget.value.split("\n"))} />{/snippet}</FormField>
  {/if}
  <MoreOptions bind:open={more} {summary}>
    <FormField id={id("default")} label="Usual answer" error={errors[id("default")]}>
      {#snippet children(field)}
        {#if question.type === "boolean"}<SimpleSelect id={id("default")} aria-invalid={field.invalid} aria-describedby={field.describedBy} class="w-44" value={question.default === undefined ? "" : String(question.default)} options={[{ value: "", label: "None" }, { value: "true", label: "Yes" }, { value: "false", label: "No" }]} onValueChange={(value) => { if (value === "") delete question.default; else question.default = value === "true"; }} />
        {:else}<Input id={id("default")} class={question.type === "number" ? "max-w-32" : undefined} type={question.type === "number" ? "number" : "text"} value={String(question.default ?? "")} aria-invalid={field.invalid} aria-describedby={field.describedBy} oninput={(event) => { const value = event.currentTarget.value; if (!value) delete question.default; else question.default = question.type === "number" ? Number(value) : value; }} />{/if}
      {/snippet}
    </FormField>
    <FormField id={id("description")} label="Help under the question"><Input id={id("description")} bind:value={question.description} /></FormField>
    <FormField id={id("key")} label="Key" required error={errors[id("key")]} hint="The name agents read the answer by.">{#snippet children(field)}<Input id={id("key")} class="max-w-xs font-mono" aria-invalid={field.invalid} aria-describedby={field.describedBy} bind:value={question.key} />{/snippet}</FormField>
  </MoreOptions>
</div>
