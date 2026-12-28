/** Voice and speed of spoken answers, kept in this browser. */
export interface VoicePrefs { voice: string; speed: number }
export const SPEEDS = [0.8, 0.9, 1, 1.05, 1.1, 1.2, 1.3];
const KEY = "iris.chat.voice";

export function voicePrefs(): VoicePrefs {
  try {
    const stored = JSON.parse(localStorage.getItem(KEY) ?? "null");
    return { voice: typeof stored?.voice === "string" ? stored.voice : "F2", speed: SPEEDS.includes(stored?.speed) ? stored.speed : 1.05 };
  } catch {
    return { voice: "F2", speed: 1.05 };
  }
}
export function saveVoicePrefs(prefs: VoicePrefs): void {
  try { localStorage.setItem(KEY, JSON.stringify(prefs)); } catch { /* for this visit only */ }
}
