<script lang="ts">
  /** The fields of one source agents read: notes written here, or an address. */
  import type { WorkflowDocument } from "#lib/api/workflows.ts";
  import { MoreOptions, SegmentedControl } from "#lib/components/page/index.ts";
  import { Checkbox } from "#lib/components/ui/checkbox/index.ts";
  import { FormField } from "#lib/components/ui/form-field/index.ts";
  import { Input } from "#lib/components/ui/input/index.ts";
  import { Textarea } from "#lib/components/ui/textarea/index.ts";

  type Props = { source: WorkflowDocument["knowledge"][number]; index: number; errors: Record<string, string> };
  let { source = $bindable(), index, errors }: Props = $props();
  const id = (field: string) => `source-${field}-${index}`;
  function choose(kind: "inline" | "reference") {
    if (kind === "reference") { source.reference = { uri: "" }; delete source.inline; }
    else { source.inline = ""; delete source.reference; }
  }
  let more = $state(false);
  $effect(() => { if (errors[id("applicability")]) more = true; });
</script>

<div class="space-y-4">
  <FormField id={id("title")} label="Title" required error={errors[id("title")]}>{#snippet children(field)}<Input id={id("title")} aria-invalid={field.invalid} aria-describedby={field.describedBy} bind:value={source.title} />{/snippet}</FormField>
  <SegmentedControl label="Kind of source" value={source.reference ? "reference" : "inline"} options={[{ value: "inline", label: "Notes" }, { value: "reference", label: "Address" }]} onChange={(kind) => { if ((kind === "reference") !== !!source.reference) choose(kind); }} />
  {#if source.reference}
    <FormField id={id("uri")} label="Address" required error={errors[id("uri")]} hint="shared://, project://, skill://, https:// or http://">{#snippet children(field)}<Input id={id("uri")} aria-invalid={field.invalid} aria-describedby={field.describedBy} bind:value={source.reference!.uri} />{/snippet}</FormField>
    <FormField id={id("hint")} label="What to look for"><Input id={id("hint")} bind:value={source.reference.read_hint} /></FormField>
  {:else}
    <FormField id={id("inline")} label="Notes"><Textarea id={id("inline")} rows={4} class="[field-sizing:content] max-h-96 resize-y" bind:value={source.inline} /></FormField>
  {/if}
  <MoreOptions bind:open={more} summary={source.required_check ? "must be read first" : ""}>
    <label class="flex min-h-9 items-center gap-2.5 text-body" for={id("check")}><Checkbox id={id("check")} checked={!!source.required_check} onCheckedChange={(on) => { if (on) source.required_check = { applicability: "" }; else delete source.required_check; }} />An agent must record that it read this before it starts</label>
    {#if source.required_check}
      <FormField id={id("applicability")} label="Scope and system it must fit" required error={errors[id("applicability")]} hint="For example: Debian 13 build hosts, x86_64.">{#snippet children(field)}<Textarea id={id("applicability")} rows={2} class="min-h-16" aria-invalid={field.invalid} aria-describedby={field.describedBy} bind:value={source.required_check!.applicability} />{/snippet}</FormField>
    {/if}
  </MoreOptions>
</div>
