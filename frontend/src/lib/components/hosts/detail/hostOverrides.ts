/**
 * What a host does differently from the fleet, one entry per stored value. The engine rows show their
 * own; a value kept for an engine the host no longer runs is listed on its own line, never hidden.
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

export type OwnValues = Record<OverrideKind, string>;

/** One engine's own values on this host; an empty string follows the fleet. */
export function ownOverrides(host: Row, engine: HostEngine): OwnValues {
  const own = hostOverrides(host).filter((o) => o.engine === engine);
  const value = (kind: OverrideKind) => own.find((o) => o.kind === kind)?.value ?? "";
  return { version: value("version"), model: value("model"), effort: value("effort") };
}

const KINDS: readonly OverrideKind[] = ["version", "model", "effort"];
export const sameValues = (a: OwnValues, b: OwnValues): boolean => KINDS.every((kind) => a[kind] === b[kind]);

/**
 * Somebody else stored a value meanwhile: one the draft neither started from nor holds. Version and model are
 * two requests, so the half of a draft that is stored already is no conflict.
 */
export const overtaken = (draft: OwnValues, base: OwnValues, stored: OwnValues): boolean =>
  KINDS.some((kind) => stored[kind] !== base[kind] && stored[kind] !== draft[kind]);

/** Stored values of engines the host does not run: kept, with no row to edit them. */
export function keptOverrides(host: Row, shown: readonly HostEngine[]): HostOverride[] {
  return hostOverrides(host).filter((o) => !shown.includes(o.engine));
}

const KIND_LABEL: Record<OverrideKind, string> = { version: "version", model: "model", effort: "reasoning effort" };
export const overrideKindLabel = (kind: OverrideKind): string => KIND_LABEL[kind];
