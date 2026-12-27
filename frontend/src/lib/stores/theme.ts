/** Light, dark or the system's choice. It belongs to this browser; the server only keeps what a browser without a choice starts with. */
import { writable } from "svelte/store";
import { browser } from "$app/env";
import { setMode } from "mode-watcher";
import { getTheme } from "#lib/api/account.ts";

export type ThemeChoice = "light" | "dark" | "system";
const STORAGE_KEY = "codex.theme";
const LEGACY_PALETTE_KEY = "codex.theme.palette";

export function normalizeThemeChoice(value: string | null | undefined): ThemeChoice | null {
  if (value === "light" || value === "dark" || value === "system") return value;
  if (value === "auto" || value === "auto-pink") return "system";
  if (value === "bright-pink") return "light";
  if (value === "dark-pink") return "dark";
  return null;
}

/** What was chosen in this browser, under its present name; null while nobody has. */
function ownChoice(): ThemeChoice | null {
  if (!browser) return null;
  try {
    const stored = localStorage.getItem(STORAGE_KEY);
    const palette = localStorage.getItem(LEGACY_PALETTE_KEY);
    const choice = normalizeThemeChoice(stored) ?? normalizeThemeChoice(palette);
    if (choice && stored !== choice) localStorage.setItem(STORAGE_KEY, choice);
    if (palette !== null) localStorage.removeItem(LEGACY_PALETTE_KEY);
    return choice;
  } catch {
    return null;
  }
}

const initial = ownChoice() ?? "system";
const store = writable<ThemeChoice>(initial);
let changeVersion = 0;

if (browser) {
  try { setMode(initial); } catch { /* ModeWatcher mounts after module evaluation. */ }
}

export function setTheme(value: ThemeChoice): void {
  changeVersion++;
  store.set(value);
  if (!browser) return;
  try {
    localStorage.setItem(STORAGE_KEY, value);
    localStorage.removeItem(LEGACY_PALETTE_KEY);
  } catch { /* storage is optional */ }
  try {
    setMode(value);
  } catch {
    const dark = value === "dark" || (value === "system" && window.matchMedia("(prefers-color-scheme: dark)").matches);
    document.documentElement.classList.toggle("dark", dark);
  }
}

/** Gives a browser without a choice the look the fleet starts with; one that has its own is never asked about. */
export async function hydrateTheme(): Promise<void> {
  if (!browser || ownChoice()) return;
  const version = changeVersion;
  try {
    const start = normalizeThemeChoice((await getTheme()).theme);
    if (start && version === changeVersion) setTheme(start);
  } catch {
    // It follows the system until the next sign-in asks again.
  }
}

export { store as themeStore };
