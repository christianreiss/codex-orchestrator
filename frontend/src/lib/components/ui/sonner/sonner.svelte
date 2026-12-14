<script lang="ts">
  import { Toaster as Sonner, type ToasterProps } from "svelte-sonner";
  import { mode } from "mode-watcher";
  import { TONE_ICON } from "#lib/verdict/tone-icons.ts";

  type Props = ToasterProps;
  let { ...rest }: Props = $props();
</script>

<Sonner
  theme={mode.current ?? "system"}
  class="toaster group"
  style="
    --success-bg: hsl(var(--success-muted));
    --success-border: hsl(var(--success));
    --success-text: hsl(var(--success-muted-foreground));
    --info-bg: hsl(var(--info-muted));
    --info-border: hsl(var(--info));
    --info-text: hsl(var(--info-muted-foreground));
    --warning-bg: hsl(var(--warning-muted));
    --warning-border: hsl(var(--warning));
    --warning-text: hsl(var(--warning-muted-foreground));
    --error-bg: hsl(var(--destructive-muted));
    --error-border: hsl(var(--destructive));
    --error-text: hsl(var(--destructive-muted-foreground));
  "
  toastOptions={{
    classes: {
      toast:
        "group toast",
      description: "group-[.toast]:text-muted-foreground",
      actionButton: "group-[.toast]:bg-primary group-[.toast]:text-primary-foreground",
      cancelButton: "group-[.toast]:bg-muted group-[.toast]:text-muted-foreground",
    },
  }}
  richColors
  successIcon={successIcon}
  infoIcon={infoIcon}
  warningIcon={warningIcon}
  errorIcon={errorIcon}
  closeButton
  position="top-right"
  {...rest}
/>

<!-- One icon per tone (VRD-1): toasts draw the console's status glyphs, not the library's own triangle. -->
{#snippet successIcon()}<TONE_ICON.success class="h-4 w-4" aria-hidden="true" />{/snippet}
{#snippet infoIcon()}<TONE_ICON.info class="h-4 w-4" aria-hidden="true" />{/snippet}
{#snippet warningIcon()}<TONE_ICON.warning class="h-4 w-4" aria-hidden="true" />{/snippet}
{#snippet errorIcon()}<TONE_ICON.danger class="h-4 w-4" aria-hidden="true" />{/snippet}
