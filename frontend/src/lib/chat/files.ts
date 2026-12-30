/** What a file is in words and in code: its kind before the server has said it, and the language of its text. */
import type { DocumentKind, FileKind } from "../api/chat.ts";

export const KIND_LABELS: Record<FileKind, string> = { image: "Image", pdf: "PDF", text: "Text", table: "Table", office: "Office document", archive: "Archive", other: "File" };
export const DOCUMENT_LABELS: Record<DocumentKind, string> = { markdown: "Document", code: "Code", html: "Web page", svg: "Drawing", react: "App", mermaid: "Diagram" };

const extension = (name: string) => /\.([a-z0-9]+)$/i.exec(name)?.[1].toLowerCase() ?? "";

export function guessKind(name: string, type: string): FileKind {
  const ext = extension(name);
  if (type.startsWith("image/")) return "image";
  if (ext === "pdf" || type === "application/pdf") return "pdf";
  if (["csv", "tsv", "xlsx", "xls", "ods"].includes(ext)) return "table";
  if (["docx", "doc", "pptx", "ppt", "odt", "odp", "rtf", "epub"].includes(ext)) return "office";
  if (["zip", "tar", "gz", "tgz", "7z", "rar", "bz2", "xz"].includes(ext)) return "archive";
  if (type.startsWith("text/") || languageOf(name) || ["txt", "md", "log"].includes(ext)) return "text";
  return "other";
}

const LANGUAGES: Record<string, string> = {
  py: "python", js: "javascript", mjs: "javascript", cjs: "javascript", jsx: "javascript", ts: "typescript", tsx: "typescript",
  sh: "bash", bash: "bash", zsh: "bash", json: "json", yml: "yaml", yaml: "yaml", toml: "ini", ini: "ini", conf: "ini", service: "ini", timer: "ini",
  html: "xml", htm: "xml", xml: "xml", svg: "xml", css: "css", scss: "scss", sql: "sql", go: "go", rs: "rust", rb: "ruby", php: "php",
  java: "java", kt: "kotlin", c: "c", h: "c", cpp: "cpp", hpp: "cpp", cs: "csharp", swift: "swift", lua: "lua", pl: "perl", r: "r",
  md: "markdown", diff: "diff", patch: "diff",
};
/** The highlighter's name for a file's content, or "" for plain text. */
export const languageOf = (name: string): string => LANGUAGES[extension(name)] ?? "";

export function documentLanguage(kind: DocumentKind, language: string | null): string {
  if (kind === "code") return (language ?? "").toLowerCase();
  return { markdown: "markdown", html: "xml", svg: "xml", react: "javascript", mermaid: "" }[kind];
}

/** Kinds that run or draw in the isolated preview; the others are drawn by the page itself. */
export const isolated = (kind: DocumentKind) => kind !== "markdown" && kind !== "code";
/**
 * Whether this browser obeys the `Connection-Allowlist` a preview comes with; without it a page can still open a connection (docs/chat.md).
 * Chromium does from version 152 and shows it nowhere but in its version; Firefox has the interface only while its switch is on.
 */
export const sealsPreview = (scope: object = globalThis) =>
  "ConnectionAllowlistViolationReportBody" in scope ||
  !!(scope as { navigator?: { userAgentData?: { brands: { brand: string; version: string }[] } } }).navigator?.userAgentData?.brands.some((b) => b.brand === "Chromium" && Number(b.version) >= 152);
