/**
 * The shared state and delivery vocabulary (PLAN §2.1). The texts live in
 * docs/contracts/agent-states.json, which the Android app holds against its
 * own strings; this module only reads and formats them.
 */
import states from "../../../../docs/contracts/agent-states.json" with { type: "json" };
import type { AgentState, DeliveryKind, NeedsKind, RoomRecipientState, Section } from "./types";

export type Locale = "en" | "de";
export type Length = "short" | "long";

export interface Term {
  en_short: string;
  en_long: string;
  de_short: string;
  de_long: string;
  glyph: string | null;
  tone: string | null;
  source?: string;
}

/** The vocabulary groups and the codes each must carry. */
export interface Vocabulary {
  agent_state: Record<AgentState, Term>;
  delivery: Record<DeliveryKind | "waking", Term>;
  delivery_reason: Record<string, Term>;
  room_recipient: Record<RoomRecipientState, Term>;
  needs_kind: Record<NeedsKind | "plan", Term>;
  section: Record<Section, Term>;
  marker: Record<"open_question" | "continue" | "not_sent" | "not_confirmed", Term>;
}
export type Group = keyof Vocabulary;

export const VOCABULARY: Vocabulary = states.groups as unknown as Vocabulary;

/** `deliveries[].raw_status` → room recipient state, before reply events and room activity refine it. */
export const ROOM_RAW_STATUS: Readonly<Record<string, RoomRecipientState>> = states.room_raw_status.map as Record<string, RoomRecipientState>;

export type Placeholders = Partial<Record<"agent" | "duration" | "attempt" | "reason" | "time" | "host", string | number>>;

/**
 * The text of one code. Placeholders are filled from `values`; a long text
 * whose placeholder has no value falls back to the short text rather than
 * showing a raw `{name}`. An unknown code returns null: the caller shows
 * "unknown", it never guesses.
 */
export function term<G extends Group>(
  group: G,
  code: string,
  options: { length?: Length; locale?: Locale; values?: Placeholders } = {},
): string | null {
  const entry = (VOCABULARY[group] as Record<string, Term | undefined>)[code];
  if (!entry) return null;
  const locale = options.locale ?? "en";
  const length = options.length ?? "short";
  const fill = (text: string): string | null => {
    let missing = false;
    const out = text.replace(/\{(\w+)\}/g, (_, name: string) => {
      const value = options.values?.[name as keyof Placeholders];
      if (value === undefined || value === null || value === "") { missing = true; return ""; }
      return String(value);
    });
    return missing ? null : out;
  };
  const wanted = entry[`${locale}_${length}`];
  return fill(wanted) ?? fill(entry[`${locale}_short`]) ?? entry[`${locale}_short`].replace(/\s*\{\w+\}/g, "");
}

/** Glyph and tone of one code, or null for an unknown code. */
export function look(group: Group, code: string): { glyph: string | null; tone: string | null } | null {
  const entry = (VOCABULARY[group] as Record<string, Term | undefined>)[code];
  return entry ? { glyph: entry.glyph, tone: entry.tone } : null;
}
