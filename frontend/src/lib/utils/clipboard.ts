import { toast } from "svelte-sonner";
import { copyTextToClipboard } from "./copy-text.ts";

export { copyTextToClipboard };

export async function autoCopyText(
  value: string,
  copiedMessage: string,
  fallbackMessage: string,
): Promise<void> {
  const copied = await copyTextToClipboard(value);
  toast.success(copied ? copiedMessage : fallbackMessage);
  if (!copied) toast.error("Auto-copy failed");
}
