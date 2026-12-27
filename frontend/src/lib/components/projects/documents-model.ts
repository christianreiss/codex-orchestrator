/** One list for a project's notes and files, with a kind filter and search, and how a file is read. No Svelte, so it is unit-testable. */
import type { ProjectFileMetadata, ProjectNote } from "#lib/api/types.ts";

export type KindFilter = "all" | "notes" | "files";

export const KIND_OPTIONS: Array<{ value: KindFilter; label: string }> = [
  { value: "all", label: "All" },
  { value: "notes", label: "Notes" },
  { value: "files", label: "Files" },
];

export type DocRow =
  | { key: string; kind: "note"; id: number; name: string; summary: string; updatedAt: string | null; note: ProjectNote }
  | { key: string; kind: "file"; id: number; name: string; summary: string; updatedAt: string | null; file: ProjectFileMetadata };

export const parseKind = (value: string | null): KindFilter => (value === "notes" || value === "files" ? value : "all");

const oneLine = (text: string, max = 160): string => {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length <= max ? flat : `${flat.slice(0, max - 1)}…`;
};

export function documentRows(notes: ProjectNote[], files: ProjectFileMetadata[], kind: KindFilter, query: string): DocRow[] {
  const rows: DocRow[] = [];
  if (kind !== "files") {
    for (const note of notes) {
      rows.push({ key: `note:${note.id}`, kind: "note", id: note.id, name: note.header, summary: oneLine(note.body), updatedAt: note.updated_at ?? note.created_at ?? null, note });
    }
  }
  if (kind !== "notes") {
    for (const file of files) {
      rows.push({ key: `file:${file.id}`, kind: "file", id: file.id, name: file.stored_name, summary: file.description ?? "", updatedAt: file.updated_at ?? file.created_at ?? null, file });
    }
  }
  const needle = query.trim().toLowerCase();
  const matched = needle ? rows.filter((row) => `${row.name} ${row.summary} ${row.kind === "file" ? (row.file.mime_type ?? "") : ""}`.toLowerCase().includes(needle)) : rows;
  return matched.sort((a, b) => (b.updatedAt ?? "").localeCompare(a.updatedAt ?? ""));
}

/**
 * How the sheet shows a file: Markdown set as text, any other text as it is, a picture as a picture.
 * Other bytes cannot be read here, only replaced ("bytes"). Null: the server sent something the console does not know.
 */
export function readingOf(file: { stored_name: string; mime_type?: string | null; content?: unknown; content_encoding?: string | null }): "markdown" | "text" | "image" | "bytes" | null {
  if (typeof file.content !== "string") return null;
  if (file.content_encoding === "utf8") return file.mime_type === "text/markdown" || /\.(md|markdown)$/i.test(file.stored_name) ? "markdown" : "text";
  if (file.content_encoding !== "base64") return null;
  return /^image\/(png|jpeg|gif|webp|avif)$/.test(file.mime_type ?? "") ? "image" : "bytes";
}
