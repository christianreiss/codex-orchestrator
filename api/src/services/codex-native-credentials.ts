import { posix } from 'node:path';
import { ValidationError } from '../http/errors.js';

type RecordValue = Record<string, unknown>;
const record = (value: unknown): RecordValue => value !== null && typeof value === 'object' && !Array.isArray(value)
  ? value as RecordValue : {};

function fail(field: string, reason: string): never {
  // Paths, patterns and destinations describe credentials: report only the setting path and rule.
  throw new ValidationError(`${field}: ${reason}`, { param: field });
}

/** Rust regex syntax: does the pattern contain a capturing group? Escapes and character classes are skipped. */
function hasCaptureGroup(pattern: string): boolean {
  let depth = 0;
  for (let i = 0; i < pattern.length; i++) {
    const char = pattern[i];
    if (char === '\\') i++;
    else if (char === '[') {
      depth++;
      if (pattern[i + 1] === '^') i++;
      if (pattern[i + 1] === ']') i++; // a leading ] is a literal
    } else if (char === ']' && depth > 0) depth--;
    else if (char === '(' && depth === 0 && (pattern[i + 1] !== '?' || /^\(\?P?<[A-Za-z_]/.test(pattern.slice(i, i + 5)))) return true;
  }
  return false;
}

/** `CredentialDestination::parse_file_route`: an exact HTTPS origin with an optional unambiguous path prefix. */
function validFileRoute(value: string): boolean {
  if (Buffer.byteLength(value, 'utf8') > 2048 || !value.startsWith('https://') || /[?#\\\p{Cc}\p{White_Space}]/u.test(value)) return false;
  const [authority = '', ...rest] = value.slice('https://'.length).split('/');
  if (!authority || /[*%@]/.test(authority)) return false;
  let url: URL;
  try { url = new URL(value); } catch { return false; }
  const path = rest.length > 0 ? `/${rest.join('/')}` : '';
  return (path === '' || path === url.pathname) && !/;|%(?![0-9a-f]{2})|%(?:25|2f|5c|3b)/i.test(path);
}

const canonicalRule = (rule: RecordValue) => JSON.stringify([rule.extract ?? null, [...new Set(rule.url_prefixes as string[])].sort()]);

/**
 * `permissions.<profile>.credentials` rules the JSON schema does not carry (rust-v0.180.0):
 * codex-rs/config/src/config_requirements.rs `credential_files_for_profile`,
 * sandboxing/src/linux_credential_files.rs and network-proxy/src/credential_broker/{file,destination}.rs.
 * Native checks them only when `codex sandbox` starts on Linux; without
 * `features.credential_masking` it silently runs the command unmasked.
 * Caller has already checked the table's schema types.
 */
export function validateCodexCredentialMasking(out: RecordValue, path: string): void {
  const profiles = record(out.permissions), features = record(out.features);
  for (const [name, profile] of Object.entries(profiles)) {
    const own = record(record(profile).credentials), field = `${path}.permissions.${name}.credentials`;
    if (Object.keys(own).length === 0) continue;
    for (const [i, rule] of (Array.isArray(own.files) ? own.files.map(record) : []).entries()) {
      const at = `${field}.files[${i}]`, file = String(rule.path);
      if (!posix.isAbsolute(file) || posix.normalize(file) !== file || file.endsWith('/') || /^\/(?:proc|dev)(?:\/|$)/.test(file)) {
        fail(`${at}.path`, 'expected the absolute, canonical path of a credential file on the Linux host, outside /proc and /dev');
      }
      if (typeof rule.extract === 'string' && (Buffer.byteLength(rule.extract, 'utf8') > 2048 || !hasCaptureGroup(rule.extract))) {
        fail(`${at}.extract`, 'expected a regular expression of at most 2048 bytes with a capture group around the credential; omit it to mask the whole file');
      }
      const prefixes = rule.url_prefixes as string[];
      if (prefixes.length === 0) fail(`${at}.url_prefixes`, 'requires at least one HTTPS destination');
      prefixes.forEach((prefix, n) => {
        if (!validFileRoute(prefix)) fail(`${at}.url_prefixes[${n}]`, 'expected an exact https:// origin with an optional path prefix, without wildcard, user information, query or fragment');
      });
    }
    // The nearest switch wins along `extends`; file rules accumulate.
    let mask: unknown;
    const rules: RecordValue[] = [], seen = new Set<string>();
    for (let id: unknown = name; typeof id === 'string' && Object.hasOwn(profiles, id) && !seen.has(id); id = record(profiles[id]).extends) {
      seen.add(id);
      const credentials = record(record(profiles[id]).credentials);
      mask ??= credentials.mask_files;
      if (Array.isArray(credentials.files)) rules.push(...credentials.files.map(record));
    }
    if (mask !== true) continue;
    if (rules.length === 0) fail(`${field}.files`, 'mask_files = true needs at least one credential file rule here or in an extended profile');
    const byPath = new Map<unknown, string>();
    for (const rule of rules) {
      const key = canonicalRule(rule), known = byPath.get(rule.path);
      if (known !== undefined && known !== key) fail(`${field}.files`, 'conflicting credential rules for the same file; keep one rule per path');
      byPath.set(rule.path, key);
    }
    if (byPath.size > 64) fail(`${field}.files`, 'at most 64 credential files can be masked');
    if (features.credential_masking !== true) {
      fail(`${field}.mask_files`, 'requires features.credential_masking = true in the same document; without it Codex runs the command with the unmasked file');
    }
    if (features.network_proxy !== true && record(features.network_proxy).enabled !== true) {
      fail(`${field}.mask_files`, 'requires the network proxy (features.network_proxy = true, or enabled = true in its table) in the same document, because the proxy restores the credential');
    }
  }
}
