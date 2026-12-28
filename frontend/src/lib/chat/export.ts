/** A conversation as a file. Read first, so that a refusal is said and not saved as the file. */
import { exportUrl } from "../api/chat.ts";

export const EXPORTS = [{ format: "md", label: "Markdown" }, { format: "docx", label: "Word" }, { format: "pdf", label: "PDF" }] as const;
export type ExportFormat = (typeof EXPORTS)[number]["format"];

export async function exportConversation(id: string, title: string, format: ExportFormat): Promise<void> {
  const response = await fetch(exportUrl(id, format), { credentials: "same-origin", headers: { Accept: "application/octet-stream" } });
  if (!response.ok) throw new Error((await response.json().catch(() => null))?.message ?? `The server answered ${response.status}.`);
  const url = URL.createObjectURL(await response.blob());
  const link = document.createElement("a");
  link.href = url;
  link.download = `${(title || "New chat").replace(/[\\/:*?"<>|\u0000-\u001f]+/g, " ").trim().slice(0, 120) || "chat"}.${format}`;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}
