/**
 * The per-host overrides a host row carries, one entry per stored value. The
 * "Per-host exceptions" count and its rows read this one list, so the number in
 * the summary is the number of things the section shows (a value kept for an
 * engine the host no longer runs is listed on its own line, never hidden).
 */
import type { HostEngine } from "#lib/api/types.ts";

export type OverrideKind = "version" | "model" | "effort";

export interface HostOverride {
  engine: HostEngine;
  kind: OverrideKind;
  value: string;
}

type Row = object;

const FIELDS: ReadonlyArray<[HostEngine, OverrideKind, string]> = [
  ["codex", "version", "client_version_override"],
  ["codex", "model", "model_override"],
  ["codex", "effort", "reasoning_effort_override"],
  ["claude", "version", "claude_client_version_override"],
  ["claude", "model", "claude_model_override"],
  ["claude", "effort", "claude_reasoning_effort_override"],
  ["grok", "version", "grok_client_version_override"],
  ["grok", "model", "grok_model_override"],
  ["grok", "effort", "grok_reasoning_effort_override"],
  ["kimi", "version", "kimi_client_version_override"],
  ["kimi", "model", "kimi_model_override"],
  ["kimi", "effort", "kimi_reasoning_effort_override"],
];

export function hostOverrides(host: Row): HostOverride[] {
  const out: HostOverride[] = [];
  for (const [engine, kind, field] of FIELDS) {
    const value = (host as Record<string, unknown>)[field];
    if (typeof value === "string" && value !== "") out.push({ engine, kind, value });
  }
  return out;
}

/** Overrides of engines the section renders no panel for: kept values with nothing to edit them. */
export function keptOverrides(host: Row, shown: readonly HostEngine[]): HostOverride[] {
  return hostOverrides(host).filter((o) => !shown.includes(o.engine));
}

const KIND_LABEL: Record<OverrideKind, string> = { version: "version", model: "model", effort: "reasoning effort" };
export const overrideKindLabel = (kind: OverrideKind): string => KIND_LABEL[kind];

/** The Claude effort pin has no editor; it only appears while a stored value exists. */
export const claudeEffortPin = (host: Row): string | null => hostOverrides(host).find((o) => o.engine === "claude" && o.kind === "effort")?.value ?? null;

/** Everything the exceptions section shows: the overrides above plus an agent rules pin stored before D-6 removed its editor. */
export function exceptionCount(host: Row): number {
  const doc = (host as Record<string, unknown>).agents_document_id_override;
  return hostOverrides(host).length + (doc != null && doc !== "" ? 1 : 0);
}
