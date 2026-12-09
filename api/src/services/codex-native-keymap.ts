/** Config-expressible KeybindingsSpec grammar from rust-v0.166.0
 * codex-rs/config/src/tui_keymap.rs (SHA-256
 * be7f6c274ef9cc5343ac584884c2807d262f3219873753f9e4c825494c85b8cd).
 * Validate without rewriting authored aliases/order. Runtime dispatch/conflicts
 * remain native-owned. Rust split_whitespace uses Unicode White_Space, not JS \s.
 * Codex 0.175 (rust-v0.175.0 `KeybindingSpec::is_literal_character`) also takes any
 * single visible Unicode character as a key: not a control, White_Space, `-` or a
 * Format (Cf) character. The validator accepts that form; `codexKeymapNeeds175`
 * reports it so the render gate demands an observed >= 0.175.0 host.
 */
import { ValidationError } from '../http/errors.js';

const record = (value: unknown): Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value)
  ? value as Record<string, unknown> : {};
const modifiers: Record<string, string> = { ctrl: 'ctrl', control: 'ctrl', alt: 'alt', option: 'alt', shift: 'shift', super: 'super', cmd: 'super', command: 'super' };
const aliases: Record<string, string> = { escape: 'esc', return: 'enter', spacebar: 'space', pgup: 'page-up', pageup: 'page-up', pgdn: 'page-down', pagedown: 'page-down', del: 'delete' };
const namedKeys = new Set(['enter', 'tab', 'backspace', 'esc', 'delete', 'up', 'down', 'left', 'right', 'home', 'end', 'page-up', 'page-down', 'space', 'minus']);
const asciiLower = (value: string) => value.replace(/[A-Z]/g, char => char.toLowerCase());
const fail = (path: string, message: string): never => { throw new ValidationError(`${path}: ${message}`, { param: path }); };

function stroke(raw: string, path: string, relaxed: boolean): void {
  const segments = asciiLower(raw).split('-').filter(Boolean), seen = new Set<string>(), keys: string[] = [];
  for (const segment of segments) {
    const modifier = Object.hasOwn(modifiers, segment) ? modifiers[segment] : undefined;
    if (modifier && !keys.length) {
      if (seen.has(modifier)) fail(path, 'duplicate keybinding modifier; use each modifier at most once');
      seen.add(modifier);
    } else {
      if (modifier) fail(path, 'keybinding modifiers must precede the key');
      keys.push(segment);
    }
  }
  if (!keys.length) fail(path, 'keybinding requires a key');
  const rawKey = keys.join('-'), key = Object.hasOwn(aliases, rawKey) ? aliases[rawKey]! : rawKey;
  if (key.length === 1 && key.charCodeAt(0) >= 32 && key.charCodeAt(0) <= 126 && key !== '-') return;
  if (namedKeys.has(key)) return;
  if (relaxed && [...key].length === 1 && !/[\p{Cc}\p{White_Space}\p{Cf}]/u.test(key)) return;
  // Rust u8::from_str accepts an optional plus and leading zeroes, but no signs
  // other than plus, whitespace, non-ASCII digits or values above 255.
  if (/^f\+?[0-9]+$/.test(key) && Number(key.slice(1)) >= 1 && Number(key.slice(1)) <= 24) return;
  fail(path, 'unknown keybinding key; expected a printable ASCII character, f1–f24 or a supported named key');
}
function binding(raw: string, path: string, relaxed: boolean): void {
  const strokes = raw.split(/\p{White_Space}+/u).filter(Boolean);
  if (!strokes.length) fail(path, 'keybinding cannot be empty; use [] to unbind');
  if (strokes.length > 2) fail(path, 'keybinding chords may contain at most two strokes');
  if (asciiLower(strokes[0]!) === 'leader') {
    if (strokes.length !== 2) fail(path, 'leader must be followed by one key');
    stroke(strokes[1]!, path, relaxed);
  } else strokes.forEach(value => stroke(value, path, relaxed));
}

const leaves = (keymap: unknown): Array<[string, string]> => Object.entries(record(keymap)).flatMap(([context, actions]) =>
  Object.entries(record(actions)).flatMap(([action, value]): Array<[string, string]> => {
    const field = `${context}.${action}`;
    return typeof value === 'string' ? [[field, value]] : Array.isArray(value)
      ? value.map((entry: string, i: number): [string, string] => [`${field}[${i}]`, entry]) : [];
  }));

/** Called after schema validation: every context/action leaf is KeybindingsSpec. */
export function validateCodexKeymapSettings(keymap: unknown, path: string): void {
  for (const [field, value] of leaves(keymap)) binding(value, `${path}.${field}`, true);
}

/** True when a binding is valid only under the Codex 0.175 key grammar (non-ASCII key). */
export function codexKeymapNeeds175(keymap: unknown): boolean {
  return leaves(keymap).some(([, value]) => {
    try { binding(value, '', false); return false; } catch { return true; }
  });
}
