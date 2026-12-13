/** TOML primitives: the document is built line by line so rendered bytes stay exact. */

const BACKSPACE_CHAR = String.fromCharCode(0x08);

export function tomlString(value: string): string {
  // Quote with double quotes, escape backslashes/quotes/control chars.
  // NOTE: use char-class \x08 for backspace; the JS regex `\b` matches
  // a word boundary (not a backspace) and would corrupt every word edge.
  const escaped = value
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"')
    .split(BACKSPACE_CHAR)
    .join('\\b')
    .replace(/\t/g, '\\t')
    .replace(/\n/g, '\\n')
    .replace(/\r/g, '\\r')
    .replace(
      // eslint-disable-next-line no-control-regex -- TOML requires escaping literal control characters.
      /[\x00-\x07\x0b\x0c\x0e-\x1f\x7f]/g,
      (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`,
    );
  return `"${escaped}"`;
}

export function tomlValue(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value === 'string') return tomlString(value);
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return null;
    return Number.isInteger(value) ? String(value) : String(value);
  }
  if (Array.isArray(value)) {
    const parts = value.map((v) => tomlValue(v)).filter((v): v is string => v !== null);
    return `[${parts.join(', ')}]`;
  }
  if (typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>);
    const parts: string[] = [];
    for (const [k, v] of entries) {
      const rendered = tomlValue(v);
      if (rendered !== null) parts.push(`${tomlBareKey(k)} = ${rendered}`);
    }
    return `{ ${parts.join(', ')} }`;
  }
  return null;
}

export function tomlBareKey(key: string): string {
  return /^[A-Za-z0-9_-]+$/.test(key) ? key : tomlString(key);
}

export function isPresentRecord(rec: Record<string, unknown> | null | undefined): boolean {
  if (!rec) return false;
  return Object.values(rec).some(
    (v) =>
      v !== null &&
      v !== undefined &&
      !(typeof v === 'object' && !Array.isArray(v) && Object.keys(v as object).length === 0),
  );
}

export function addKeyValue(lines: string[], key: string, value: unknown): void {
  const rendered = tomlValue(value);
  if (rendered === null) return;
  lines.push(`${tomlBareKey(key)} = ${rendered}`);
}

/** Real tables/array tables keep later managed TOML appends valid. */
export function renderNativeToml(document: Record<string, unknown>): string {
  const lines: string[] = [];
  function table(value: Record<string, unknown>, path: string[]): void {
    const entries = Object.entries(value);
    for (const [key, entry] of entries) {
      const object = entry !== null && typeof entry === 'object' && !Array.isArray(entry);
      const objectArray =
        Array.isArray(entry) &&
        entry.length > 0 &&
        entry.every((item) => item && typeof item === 'object' && !Array.isArray(item));
      if (!object && !objectArray) addKeyValue(lines, key, entry);
    }
    for (const [key, entry] of entries) {
      const nextPath = [...path, key];
      const header = nextPath.map(tomlBareKey).join('.');
      if (entry !== null && typeof entry === 'object' && !Array.isArray(entry)) {
        lines.push('', `[${header}]`);
        table(entry as Record<string, unknown>, nextPath);
      } else if (
        Array.isArray(entry) &&
        entry.length > 0 &&
        entry.every((item) => item && typeof item === 'object' && !Array.isArray(item))
      ) {
        for (const item of entry) {
          lines.push('', `[[${header}]]`);
          table(item as Record<string, unknown>, nextPath);
        }
      }
    }
  }
  table(document, []);
  return lines.join('\n').replace(/^\n/, '') + (lines.length > 0 ? '\n' : '');
}
