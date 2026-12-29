/**
 * The two modes, console and chat, and where the operator was in each: the switch leads back there, not to
 * the start. Kept for this visit only, and forgotten when somebody else signs in.
 */
export type Mode = "console" | "chat";

export const MODE_START: Readonly<Record<Mode, string>> = { console: "/dashboard", chat: "/chat" };

/** Parameters that open a dialog: coming back must not open it again. */
const ONCE = ["dialog", "login"];

export function modeOf(path: string): Mode {
  return path === "/chat" || path.startsWith("/chat/") ? "chat" : "console";
}

export class ModePlaces {
  #last: Record<Mode, string> = { ...MODE_START };

  /** `path` without the console's base. */
  remember(path: string, search: URLSearchParams): void {
    const kept = new URLSearchParams(search);
    for (const name of ONCE) kept.delete(name);
    const query = kept.toString();
    this.#last[modeOf(path)] = path === "/" ? MODE_START.console : query ? `${path}?${query}` : path;
  }

  /** Where the switch leads: to the last place of the other mode, and to the start of the one that is open. */
  target(mode: Mode, open: Mode): string {
    return mode === open ? MODE_START[mode] : this.#last[mode];
  }

  forget(): void {
    this.#last = { ...MODE_START };
  }
}

export const modePlaces = new ModePlaces();
