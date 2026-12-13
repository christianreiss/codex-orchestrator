<script lang="ts">
  /** `3` when shown inside a titled section (API keys → Routing). */
  let { headingLevel = 2 }: { headingLevel?: 2 | 3 } = $props();
  import { toast } from "svelte-sonner";
  import { Button } from "#lib/components/ui/button/index.ts";
  import { Input } from "#lib/components/ui/input/index.ts";
  import { Label } from "#lib/components/ui/label/index.ts";
  import SectionCard from "./SectionCard.svelte";
  import { ModelSelect } from "#lib/components/ui/model-select/index.ts";
  import { CLAUDE_MODEL_OPTIONS, DEFAULT_MODELS } from "#lib/constants/models.ts";
  import { claudeSettingsMutation, claudeSettingsQuery } from "#lib/api/settings.ts";

  let lastSavedAt = $state<Date | null>(null);

  /* ---------------- API proxy inference settings ---------------- */
  const settingsQ = claudeSettingsQuery();
  const settingsM = claudeSettingsMutation({
    onSuccess: () => {
      lastSavedAt = new Date();
      toast.success("Claude API proxy defaults saved");
    },
    onError: (err) => toast.error(err.message),
  });

  let modelInput = $state("");
  let maxTokensInput = $state<number>(8192);
  let initializedSettings = false;

  $effect(() => {
    const d = settingsQ.data;
    if (d && !initializedSettings) {
      modelInput = d.default_model;
      maxTokensInput = d.max_tokens;
      initializedSettings = true;
    }
  });

  function saveSettings() {
    settingsM.mutate({
      default_model: modelInput.trim(),
      max_tokens: Number(maxTokensInput),
    });
  }

  const status = $derived.by(() => {
    if (settingsM.isPending) return "saving" as const;
    if (settingsM.isError) return "error" as const;
    if (settingsM.isSuccess) return "saved" as const;
    return "idle" as const;
  });

  const errorMsg = $derived(settingsM.error?.message ?? null);
</script>

<SectionCard
  id="claude-engine"
  {headingLevel}
  title="Claude API proxy"
  description="Applies to every API routed to Claude."
  {status}
  savedAt={lastSavedAt}
  error={errorMsg}
>
  <div class="grid gap-3">
    <div class="grid gap-3 sm:grid-cols-2">
      <div class="grid gap-1.5">
        <Label for="claude-model">Proxy default model</Label>
        <ModelSelect
          id="claude-model"
          bind:value={modelInput}
          options={CLAUDE_MODEL_OPTIONS}
          label="Proxy default model"
          placeholder={DEFAULT_MODELS.claude}
          class="w-full"
        />
      </div>
      <div class="grid gap-1.5">
        <Label for="claude-max-tokens">Max tokens</Label>
        <Input id="claude-max-tokens" type="number" min={256} max={200000} bind:value={maxTokensInput} />
      </div>
    </div>
    <div>
      <Button size="sm" disabled={settingsM.isPending} onclick={saveSettings}>Save proxy defaults</Button>
    </div>
  </div>
</SectionCard>
