/** What changed between two versions of a workflow, as lines a person can read instead of two JSON dumps. */
import { factLabel } from "./helpers.ts";

export interface ChangeLine { kind: "same" | "removed" | "added" | "gap"; text: string }

/** A value as plain lines: one per field, list entries marked, long text split where it breaks. */
export function valueLines(value: unknown, indent = ""): string[] {
  if (value === null || value === undefined || value === "") return [];
  if (Array.isArray(value)) return value.flatMap((item) => {
    const lines = valueLines(item);
    return lines.map((line, i) => `${indent}${i ? "  " : "• "}${line}`);
  });
  if (typeof value === "object") return Object.entries(value).flatMap(([key, entry]) => {
    const nested = (typeof entry === "object" && entry !== null) || (typeof entry === "string" && entry.includes("\n"));
    const lines = valueLines(entry, nested ? "  " : "");
    if (!lines.length) return [];
    return nested ? [`${indent}${factLabel(key)}:`, ...lines.map((line) => indent + line)] : [`${indent}${factLabel(key)}: ${lines.join(" ")}`];
  });
  const text = typeof value === "boolean" ? (value ? "Yes" : "No") : String(value);
  return text.split("\n").filter((line) => line.trim() !== "").map((line) => indent + line);
}

const MAX_CELLS = 4_000_000;

/** The changed lines with one line around them; `gap` stands for what stayed the same between two changes. */
export function changeLines(before: unknown, after: unknown): ChangeLine[] {
  const a = valueLines(before), b = valueLines(after);
  const all: ChangeLine[] = [];
  if (a.length * b.length > MAX_CELLS) all.push(...a.map((text) => ({ kind: "removed" as const, text })), ...b.map((text) => ({ kind: "added" as const, text })));
  else {
    const length = Array.from({ length: a.length + 1 }, () => new Uint32Array(b.length + 1));
    for (let i = a.length - 1; i >= 0; i -= 1) for (let j = b.length - 1; j >= 0; j -= 1) length[i]![j] = a[i] === b[j] ? length[i + 1]![j + 1]! + 1 : Math.max(length[i + 1]![j]!, length[i]![j + 1]!);
    let i = 0, j = 0;
    while (i < a.length || j < b.length) {
      if (i < a.length && j < b.length && a[i] === b[j]) { all.push({ kind: "same", text: a[i]! }); i += 1; j += 1; }
      else if (i < a.length && (j === b.length || length[i + 1]![j]! >= length[i]![j + 1]!)) { all.push({ kind: "removed", text: a[i]! }); i += 1; }
      else { all.push({ kind: "added", text: b[j]! }); j += 1; }
    }
  }
  const near = (index: number) => [index - 1, index, index + 1].some((at) => all[at] && all[at]!.kind !== "same");
  const out: ChangeLine[] = [];
  all.forEach((line, index) => {
    if (line.kind !== "same" || near(index)) out.push(line);
    else if (out.length && out.at(-1)!.kind !== "gap") out.push({ kind: "gap", text: "" });
  });
  if (out.at(-1)?.kind === "gap") out.pop();
  return out;
}
