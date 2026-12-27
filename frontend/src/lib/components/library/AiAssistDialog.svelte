<script lang="ts">
  /**
   * Help with a skill, in two ways that end differently: a draft from a description replaces the text in
   * the editor; a question gets an answer, and the text it may come with is only used on request.
   */
  import { createMutation } from "@tanstack/svelte-query";
  import { toast } from "svelte-sonner";
  import { skillsApi } from "#lib/api/skills.ts";
  import { ApiError } from "#lib/api/client.ts";
  import RenderedMarkdown from "#lib/components/authoring/RenderedMarkdown.svelte";
  import { SegmentedControl } from "#lib/components/page/index.ts";
  import { Button } from "#lib/components/ui/button/index.ts";
  import { ReadonlyCodeBlock } from "#lib/components/ui/code-block/index.ts";
  import * as Dialog from "#lib/components/ui/dialog/index.ts";
  import { FormField } from "#lib/components/ui/form-field/index.ts";
  import { Textarea } from "#lib/components/ui/textarea/index.ts";
  import { focusInvalid } from "#lib/utils/first-focus.ts";

  type SkillDraft = { slug: string; manifest: string; displayName: string; description: string };
  type Props = {
    open: boolean;
    skill: SkillDraft;
    /** Replace the manifest (and fill the display name / description when empty). */
    onDraft: (result: { manifest?: string; display_name?: string; description?: string }) => void;
    onApplyManifest: (manifest: string) => void;
  };
  let { open = $bindable(), skill, onDraft, onApplyManifest }: Props = $props();

  let mode = $state<"draft" | "ask">("draft");
  let prompt = $state("");
  let question = $state("");
  let reply = $state<{ text: string; manifest: string | null } | null>(null);
  /** Sent with nothing written: the field says so. */
  let asked = $state(false);
  let requestGeneration = 0;
  let assistError = $state<string | null>(null);
  const skillSnapshot = () => JSON.stringify(skill);
  type Request = { generation: number; snapshot: string; skill: SkillDraft; text: string };
  function request(text: string): Request { assistError = null; return { generation: ++requestGeneration, snapshot: skillSnapshot(), skill: { ...skill }, text: text.trim() }; }
  function isCurrent(request: Request) { return open && request.generation === requestGeneration && request.snapshot === skillSnapshot(); }

  const draft = createMutation(() => ({
    mutationFn: (request: Request) => skillsApi.generate({ prompt: request.text, slug_hint: request.skill.slug }),
    onSuccess: (result, request) => {
      if (!isCurrent(request)) return;
      onDraft(result);
      toast.success("The draft is in the editor");
      close();
    },
    onError: (err: unknown, request) => { if (isCurrent(request)) assistError = err instanceof ApiError ? err.message : "The draft could not be written"; },
  }));

  const ask = createMutation(() => ({
    mutationFn: (request: Request) =>
      skillsApi.assist({
        mode: "edit",
        messages: [{ role: "user", content: request.text }],
        skill: { slug: request.skill.slug, manifest: request.skill.manifest, display_name: request.skill.displayName, description: request.skill.description },
      }),
    onSuccess: (result, request) => {
      if (!isCurrent(request)) return;
      reply = { text: result.assistant_message?.content ?? (result.manifest ? "" : "No answer came back."), manifest: result.manifest ?? null };
    },
    onError: (err: unknown, request) => { if (isCurrent(request)) assistError = err instanceof ApiError ? err.message : "The question could not be answered"; },
  }));

  function close() {
    requestGeneration++;
    open = false;
    prompt = question = "";
    reply = null; assistError = null; asked = false;
  }

  function send(event: SubmitEvent) {
    event.preventDefault();
    const text = mode === "draft" ? prompt : question;
    asked = !text.trim();
    if (asked) { void focusInvalid(event.currentTarget as HTMLFormElement); return; }
    (mode === "draft" ? draft : ask).mutate(request(text));
  }

  function applyManifest() {
    if (!ask.variables || !isCurrent(ask.variables)) { assistError = "The skill changed since this reply. Ask again before replacing the current draft."; return; }
    if (!reply?.manifest) return;
    onApplyManifest(reply.manifest);
    toast.success("The suggestion is in the editor");
    close();
  }

  const busy = $derived(draft.isPending || ask.isPending);
</script>

<Dialog.Root bind:open onOpenChange={(next) => { if (!next) close(); }}>
  <Dialog.Content size="xl">
    <Dialog.Header><Dialog.Title>AI assist</Dialog.Title></Dialog.Header>
    <SegmentedControl label="What to do" options={[{ value: "draft", label: "Draft from a description" }, { value: "ask", label: "Ask about this skill" }]} value={mode} disabled={busy} onChange={(next) => { mode = next; asked = false; }} />
    {#if assistError}<p role="alert" class="text-body-sm text-destructive">{assistError}</p>{/if}
    <form class="space-y-4" novalidate onsubmit={send}>
    {#if mode === "draft"}
      <FormField id="assist-draft" label="What agents should be able to do with it, and when" hint="The draft replaces the text in the editor. Nothing is saved yet." error={asked && !prompt.trim() ? "Describe the skill." : undefined}>
        {#snippet children(field)}<Textarea id="assist-draft" class="min-h-36 text-body" bind:value={prompt} disabled={busy} aria-describedby={field.describedBy} aria-invalid={field.invalid} />{/snippet}
      </FormField>
      <Dialog.Footer>
        <Button variant="outline" onclick={close}>Cancel</Button>
        <Button type="submit" disabled={busy}>{draft.isPending ? "Generating…" : "Generate manifest"}</Button>
      </Dialog.Footer>
    {:else}
      <FormField id="assist-question" label="Question" error={asked && !question.trim() ? "Write a question." : undefined}>
        {#snippet children(field)}<Textarea id="assist-question" rows={3} class="text-body" placeholder="Is it clear when to use it?" bind:value={question} disabled={busy} aria-describedby={field.describedBy} aria-invalid={field.invalid} />{/snippet}
      </FormField>
      {#if reply}
        <section class="min-w-0 space-y-3" aria-label="Answer">
          {#if reply.text}<RenderedMarkdown source={reply.text} ariaLabel="Answer text" scrollable class="max-h-[40vh]" />{/if}
          {#if reply.manifest}<ReadonlyCodeBlock label="Suggested manifest" value={reply.manifest} rows={8} class="[&_pre]:max-h-[40vh] [&_pre]:overflow-auto [&_pre]:whitespace-pre-wrap" />{/if}
        </section>
      {/if}
      <Dialog.Footer>
        <Button variant="outline" onclick={close}>Close</Button>
        {#if reply?.manifest}<Button variant="outline" onclick={applyManifest}>Use the suggestion</Button>{/if}
        <Button type="submit" disabled={busy}>{ask.isPending ? "Thinking…" : "Ask"}</Button>
      </Dialog.Footer>
    {/if}
    </form>
  </Dialog.Content>
</Dialog.Root>
