/**
 * Chatty's `/` commands: a closed client list. Local commands act in the panel
 * and never send a message to the model; prompt templates expand into ordinary
 * text that is sent like any typed question. Anything that is not a known
 * command word (for example a path such as "/admin/hosts is slow") is sent as
 * plain text.
 */
import type { Engine } from "../../constants/engines";

export type SlashEngine = Engine;
export type LocalCommand = "new" | "clear" | "model" | "wide" | "help";

export interface SlashCommand {
  name: string;
  /** Shown after the name in the menu, e.g. "<engine>". */
  args?: string;
  description: string;
  kind: "local" | "prompt";
}

export const SLASH_COMMANDS: readonly SlashCommand[] = [
  { name: "status", description: "What needs attention right now", kind: "prompt" },
  { name: "quota", args: "[engine]", description: "How much quota is left", kind: "prompt" },
  { name: "host", args: "<name>", description: "Explain one host's state", kind: "prompt" },
  { name: "explain", description: "Explain this page", kind: "prompt" },
  { name: "why", args: "<agent>", description: "Why is an agent stuck?", kind: "prompt" },
  { name: "model", args: "<engine|auto>", description: "Choose who answers", kind: "local" },
  { name: "wide", description: "Widen or narrow the panel", kind: "local" },
  { name: "new", description: "Start a new chat (this one moves to your history)", kind: "local" },
  { name: "clear", description: "Delete this conversation (not kept in history)", kind: "local" },
  { name: "help", description: "List these commands", kind: "local" },
];

const ENGINE_WORDS: Record<string, SlashEngine> = { codex: "codex", claude: "claude", grok: "grok", kimi: "kimi" };
const ENGINE_NAMES: Record<SlashEngine, string> = { codex: "Codex", claude: "Claude", grok: "Grok", kimi: "Kimi Code" };

export type SlashResult =
  | { kind: "local"; command: LocalCommand; engine?: SlashEngine | null }
  | { kind: "prompt"; text: string }
  | { kind: "error"; message: string }
  | null;

/** Parses a draft; null means "not a command, send it as typed". */
export function parseSlash(input: string): SlashResult {
  const match = /^\/([a-z]+)(?:\s+([\s\S]*))?$/i.exec(input.trim());
  if (!match) return null;
  const name = match[1]!.toLowerCase();
  const arg = (match[2] ?? "").trim();
  const command = SLASH_COMMANDS.find((c) => c.name === name);
  if (!command) return { kind: "error", message: `/${name} is not a command. Type /help for the list.` };
  switch (name) {
    case "new":
    case "clear":
    case "wide":
    case "help":
      return { kind: "local", command: name };
    case "model": {
      const word = arg.toLowerCase().split(/\s+/)[0] ?? "";
      if (word === "auto" || word === "automatic") return { kind: "local", command: "model", engine: null };
      const engine = ENGINE_WORDS[word];
      return engine ? { kind: "local", command: "model", engine } : { kind: "error", message: "Use /model codex, claude, grok, kimi or auto." };
    }
    case "status":
      return { kind: "prompt", text: "What needs my attention right now?" };
    case "quota": {
      const engine = ENGINE_WORDS[arg.toLowerCase()];
      if (arg && !engine) return { kind: "error", message: "Use /quota, or /quota with codex, claude, grok or kimi." };
      return { kind: "prompt", text: engine ? `How much ${ENGINE_NAMES[engine]} quota is left, and when does it reset?` : "How much quota is left on each engine, and when does it reset?" };
    }
    case "host":
      return arg ? { kind: "prompt", text: `Explain the current state of host ${arg}.` } : { kind: "error", message: "Name the host: /host web01.example.org" };
    case "explain":
      return { kind: "prompt", text: "Explain what I'm looking at on this page and whether anything needs my attention." };
    case "why":
      return arg ? { kind: "prompt", text: `Why is agent ${arg} stuck, and what can I do about it?` } : { kind: "error", message: "Name the agent: /why Carolina" };
  }
  return null;
}

/**
 * Menu entries for a draft that is still a bare command word ("/", "/st").
 * With a prefix typed, the nearest command comes first: an exact name, then
 * the shortest completion. A bare "/" keeps the list's own order.
 */
export function slashMatches(input: string): SlashCommand[] {
  const match = /^\/([a-z]*)$/i.exec(input);
  if (!match) return [];
  const prefix = match[1]!.toLowerCase();
  const found = SLASH_COMMANDS.filter((c) => c.name.startsWith(prefix));
  return prefix ? [...found].sort((a, b) => Number(b.name === prefix) - Number(a.name === prefix) || a.name.length - b.name.length) : found;
}

/** Local commands act in the panel; they run even while a request is active or the conversation is loading. */
export const isLocalCommand = (input: string) => parseSlash(input)?.kind === "local";
