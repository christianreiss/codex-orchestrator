import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { CLAUDE_SUPPORTED_MODELS } from '../../../src/services/claude-models.js';
import { GROK_SUPPORTED_MODELS } from '../../../src/services/grok-models.js';
import { offeredModelIds, registryEntry, registryModels, type ModelEntitlement } from '../../../src/services/model-registry/index.js';
import type { Engine } from '../../../src/util/engine.js';
import {
  CLAUDE_PERMISSION_MODES,
  DEFAULT_CLAUDE_PERMISSION_MODE,
  SUPPORTED_MODELS,
} from '../../../src/services/config-normalizer.js';

/**
 * `frontend/src/lib/constants/models.ts` claims lock-step with six API
 * constants in comments only. The comment on CLAUDE_MODEL_OPTIONS spells out the
 * failure mode: an id outside CLAUDE_SUPPORTED_MODELS is one the picker happily
 * pins a host to and `resolveRequestedModel` then 400s at inference time. The
 * permission modes fail the same way one layer down — a `defaultMode` outside
 * the CLI's choice set is dropped by `normalizeClaudePermissionMode`, so the
 * host silently keeps the fleet default the operator meant to change.
 *
 * The file sits outside the api tsconfig, so it is parsed as text the way
 * `test/unit/ws/event-invalidation-coverage.test.ts` parses
 * `frontend/src/lib/ws/events.ts`; the API side is imported for its real value.
 * Each pair is compared as a set — order is a picker concern, and the Codex
 * lists already order their ids differently on purpose.
 */

const MODELS_FILE = 'frontend/src/lib/constants/models.ts';
const MODELS_PATH = resolve(import.meta.dirname, '../../../..', MODELS_FILE);
/** The model lists themselves are generated from the registry into this file. */
const GENERATED_FILE = 'frontend/src/lib/constants/models.generated.ts';
const GENERATED_PATH = resolve(import.meta.dirname, '../../../..', GENERATED_FILE);

/**
 * Ids one side of a list carries on purpose without the other, keyed
 * `<constant>.<id>` with the reason. Empty today — every list agrees. An entry
 * belongs here only for a deliberate delta, e.g. an id the inference gate still
 * accepts so already-pinned hosts keep working but the picker no longer offers.
 * The fleet default mode below has no allowlist: the picker seeds the active
 * mode from it, so the two disagreeing is never deliberate.
 */
const ALLOWED: Record<string, string> = {};

/**
 * Blank out whole-line comments, keeping every other character at its offset.
 * Every comment in the file is whole-line, and the prose in them mentions the
 * very constant names and ids the parse below looks for.
 */
const blankComments = (source: string): string =>
  source
    .split('\n')
    .map((line) => (/^\s*(\/\/|\*|\/\*)/.test(line) ? ' '.repeat(line.length) : line))
    .join('\n');

// Both files parse as one source: models.ts keeps the sentinels and spreads
// the generated lists into its pickers.
const source = `${blankComments(readFileSync(MODELS_PATH, 'utf8'))}\n${blankComments(readFileSync(GENERATED_PATH, 'utf8'))}`;

/** Index of the `]`/`}`/`)` closing the bracket at `open`, or -1. */
function matchingBracket(text: string, open: number): number {
  let depth = 0;
  let quote: string | null = null;
  for (let i = open; i < text.length; i++) {
    const c = text[i]!;
    if (quote) {
      if (c === '\\') i++;
      else if (c === quote) quote = null;
      continue;
    }
    if (c === "'" || c === '"' || c === '`') quote = c;
    else if (c === '(' || c === '[' || c === '{') depth++;
    else if (c === ')' || c === ']' || c === '}') {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

/** Split on the top-level commas of an array or object-literal body. */
function splitTopLevel(body: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let quote: string | null = null;
  let start = 0;
  for (let i = 0; i < body.length; i++) {
    const c = body[i]!;
    if (quote) {
      if (c === '\\') i++;
      else if (c === quote) quote = null;
      continue;
    }
    if (c === "'" || c === '"' || c === '`') quote = c;
    else if (c === '(' || c === '[' || c === '{') depth++;
    else if (c === ')' || c === ']' || c === '}') depth--;
    else if (depth === 0 && c === ',') {
      parts.push(body.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(body.slice(start));
  return parts.filter((part) => part.trim() !== '');
}

/** Body of the array literal `export const <name>` is assigned. */
function arrayBody(name: string): string {
  const declaration = new RegExp(`\\bexport const ${name}\\b[^=]*=\\s*\\[`).exec(source);
  if (!declaration) throw new Error(`${name} array not found in ${MODELS_FILE}`);
  const open = declaration.index + declaration[0].length - 1;
  const close = matchingBracket(source, open);
  if (close === -1) throw new Error(`unterminated ${name} array in ${MODELS_FILE}`);
  return source.slice(open + 1, close);
}

/** Literal of a top-level string const, e.g. the INHERIT_MODEL sentinel. */
function stringConst(name: string): string {
  const pattern = new RegExp(`\\bexport const ${name}\\b[^=]*=\\s*(?:'([^']*)'|"([^"]*)")`);
  const declaration = pattern.exec(source);
  if (!declaration) throw new Error(`${name} string const not found in ${MODELS_FILE}`);
  return declaration[1] ?? declaration[2]!;
}

const VALUE_KEY = /^\s*value\s*:/;
const LABEL_KEY = /^\s*label\s*:/;

/** The `<key>` expression of one `{ label, value }` option literal. */
function optionField(entry: string, field: 'value' | 'label'): string {
  const trimmed = entry.trim();
  const close = trimmed.startsWith('{') ? matchingBracket(trimmed, 0) : -1;
  if (close === -1) throw new Error(`option is not an object literal in ${MODELS_FILE}: ${trimmed}`);
  const pattern = field === 'value' ? VALUE_KEY : LABEL_KEY;
  for (const property of splitTopLevel(trimmed.slice(1, close))) {
    const key = pattern.exec(property);
    if (key) return property.slice(key[0].length).trim();
  }
  throw new Error(`option without a ${field} in ${MODELS_FILE}: ${trimmed}`);
}

const STRING_LITERAL = /^(['"])(.*)\1$/s;

/**
 * `value` of every option of an array literal. A value written as an identifier
 * is a sentinel const of the same file (`value: INHERIT_MODEL`), resolved to its
 * literal so a sentinel that stops being a sentinel is still compared.
 */
const optionValues = (name: string): string[] =>
  splitTopLevel(arrayBody(name)).flatMap((entry) => {
    // `...OTHER_LIST` splices a generated list into a picker.
    const spread = /^\s*\.\.\.([A-Za-z_$][\w$]*)\s*$/.exec(entry);
    if (spread) return optionValues(spread[1]!);
    const expression = optionField(entry, 'value');
    const quoted = STRING_LITERAL.exec(expression);
    return [quoted ? quoted[2]! : stringConst(expression)];
  });

/** `label` of every option literal of an array (no spreads). */
const optionLabels = (name: string): string[] =>
  splitTopLevel(arrayBody(name)).map((entry) => {
    const quoted = STRING_LITERAL.exec(optionField(entry, 'label'));
    if (!quoted) throw new Error(`label of ${name} is not a string literal`);
    return quoted[2]!;
  });

const INHERIT_MODEL = stringConst('INHERIT_MODEL');

/**
 * Picker-only sentinel: "inherit" (omit the model on save). Never stored, so
 * never the API's to list.
 */
const SENTINELS = new Set([INHERIT_MODEL]);

/** Option values of `name`, less the sentinels. */
const catalogValues = (name: string): string[] =>
  optionValues(name).filter((value) => !SENTINELS.has(value));

interface Catalog {
  /** Frontend constant under test. */
  constant: string;
  /** API constant it must agree with, named in the failure message. */
  api: string;
  /** Values parsed out of the frontend file. */
  frontend: string[];
  /** The API's own list. */
  server: readonly string[];
}

/**
 * The generated Claude list carries the account-gated models (Mythos), each
 * marked `gate`; the console offers them only while the API reports the gate
 * open. The API's static views (`offeredModelIds('claude')`) never list them.
 */
const OPEN_GATES = new Set<ModelEntitlement>(['mythos']);

const CATALOGS: Catalog[] = [
  {
    constant: 'CLAUDE_MODEL_OPTIONS',
    api: 'the registry\'s offered Claude models, gated ones included (api/src/services/model-registry/data.ts)',
    frontend: catalogValues('CLAUDE_MODEL_OPTIONS'),
    server: offeredModelIds('claude', OPEN_GATES),
  },
  {
    constant: 'CODEX_MODELS',
    api: 'the registry\'s offered Codex models (api/src/services/model-registry/data.ts)',
    frontend: catalogValues('CODEX_MODELS'),
    server: offeredModelIds('codex'),
  },
  {
    constant: 'GROK_MODEL_OPTIONS',
    api: 'the registry\'s offered Grok models (api/src/services/model-registry/data.ts)',
    frontend: catalogValues('GROK_MODEL_OPTIONS'),
    server: offeredModelIds('grok'),
  },
  {
    constant: 'KIMI_MODEL_OPTIONS',
    api: 'the registry\'s offered Kimi models (api/src/services/model-registry/data.ts)',
    frontend: catalogValues('KIMI_MODEL_OPTIONS'),
    server: offeredModelIds('kimi'),
  },
  {
    constant: 'CLAUDE_PERMISSION_MODES',
    api: 'CLAUDE_PERMISSION_MODES (api/src/services/config-normalizer.ts)',
    frontend: catalogValues('CLAUDE_PERMISSION_MODES'),
    server: CLAUDE_PERMISSION_MODES,
  },
];

/**
 * The fleet default mode, a scalar rather than a list: the settings form seeds
 * its picker from it, so a stale value shows the wrong mode as the active one.
 */
const FRONTEND_DEFAULT_PERMISSION_MODE = stringConst('DEFAULT_CLAUDE_PERMISSION_MODE');

/** The catalog's values minus any allowed delta, as a comparable set. */
const compared = ({ constant }: Catalog, values: readonly string[]): string[] =>
  values.filter((value) => !(`${constant}.${value}` in ALLOWED)).sort();

describe('frontend model catalog parity', () => {
  it('extracts the option lists it is meant to compare', () => {
    // A parser reading nothing — after a rename of the file or of a constant —
    // would pass every comparison below vacuously.
    for (const { constant, frontend } of CATALOGS) expect(frontend, constant).not.toEqual([]);
    // stringConst throws on a rename; this pins that it read a mode, not ''.
    expect(FRONTEND_DEFAULT_PERMISSION_MODE, 'DEFAULT_CLAUDE_PERMISSION_MODE').not.toEqual('');
    expect(optionValues('CLAUDE_MODEL_OPTIONS')).toContain('claude-sonnet-5');
    expect(optionValues('CODEX_MODELS')[0]).toBe('gpt-6.2-sol');
    expect(optionValues('CLAUDE_PERMISSION_MODES')).toContain('bypassPermissions');
    // The sentinel is resolved through its identifier, then dropped.
    expect(optionValues('CLAUDE_MODELS')).toContain(INHERIT_MODEL);
    expect(catalogValues('CLAUDE_MODELS')).not.toContain(INHERIT_MODEL);
    expect([...SENTINELS]).toEqual(['inherit']);
  });

  it('offers exactly the ids the API accepts', () => {
    // Both directions, separately: which side is ahead is the whole diagnosis.
    // Frontend-only ids are the ones the gate rejects at inference time;
    // API-only ids are a picker no operator can reach the capability through.
    for (const catalog of CATALOGS) {
      const frontend = compared(catalog, catalog.frontend);
      const server = compared(catalog, catalog.server);
      const allowlist = 'or record the delta in ALLOWED here with a reason';
      expect(
        frontend.filter((value) => !server.includes(value)),
        `${catalog.constant} in ${MODELS_FILE} offers ids ${catalog.api} does not accept — drop ` +
          `them from the frontend list, ${allowlist}`,
      ).toEqual([]);
      expect(
        server.filter((value) => !frontend.includes(value)),
        `${catalog.api} accepts ids ${catalog.constant} in ${MODELS_FILE} never offers — add them ` +
          `to the frontend list, ${allowlist}`,
      ).toEqual([]);
    }
  });

  it('seeds the picker with the API fleet default mode', () => {
    expect(
      FRONTEND_DEFAULT_PERMISSION_MODE,
      `DEFAULT_CLAUDE_PERMISSION_MODE in ${MODELS_FILE} must equal DEFAULT_CLAUDE_PERMISSION_MODE ` +
        '(api/src/services/config-normalizer.ts) — the form shows it as the mode already in effect',
    ).toBe(DEFAULT_CLAUDE_PERMISSION_MODE);
    // The default has to be an offered choice, or the form opens on a dead item.
    expect(catalogValues('CLAUDE_PERMISSION_MODES')).toContain(FRONTEND_DEFAULT_PERMISSION_MODE);
  });

  it('derives every model list from the registry, in registry order and with registry labels', () => {
    // The API gates still accept exactly what the registry offers.
    expect(CLAUDE_SUPPORTED_MODELS).toEqual(offeredModelIds('claude'));
    expect(GROK_SUPPORTED_MODELS).toEqual(offeredModelIds('grok'));
    expect(SUPPORTED_MODELS.filter((id) => offeredModelIds('codex').includes(id))).toEqual(offeredModelIds('codex'));
    // The static views never list a gated model.
    expect(offeredModelIds('claude')).not.toContain('claude-mythos-5-2');
    const lists: Array<[string, Engine]> = [['CLAUDE_MODEL_OPTIONS', 'claude'], ['CODEX_MODELS', 'codex'], ['GROK_MODEL_OPTIONS', 'grok'], ['KIMI_MODEL_OPTIONS', 'kimi']];
    for (const [constant, engine] of lists) {
      expect(optionValues(constant), constant).toEqual(offeredModelIds(engine, OPEN_GATES));
      expect(optionLabels(constant), constant).toEqual(offeredModelIds(engine, OPEN_GATES).map((id) => {
        const entry = registryEntry(engine, id)!;
        return entry.liveCatalogRequired ? `${entry.label} (unverified)` : entry.label;
      }));
    }
  });

  it('marks exactly the account-gated models with their gate', () => {
    // The console filters on `gate`: a gated model without it would be offered while the gate is closed.
    const marked = [...source.matchAll(/value:\s*"([^"]+)"(?:,\s*gate:\s*"([^"]+)")?\s*\}/g)]
      .flatMap((match) => (match[2] ? [[match[1]!, match[2]] as const] : []));
    const gated = registryModels('claude').flatMap((entry) => (entry.entitlement && entry.status === 'active' ? [[entry.id, entry.entitlement] as const] : []));
    expect(marked).toEqual(gated);
    expect(gated.map(([id]) => id)).toContain('claude-mythos-5-2');
  });

  it('keeps the allowlist to deltas that still exist', () => {
    const stale = Object.keys(ALLOWED).filter((entry) => {
      const catalog = CATALOGS.find(({ constant }) => entry.startsWith(`${constant}.`));
      if (!catalog) return true;
      // Constants carry no dot, ids do (`gpt-5.6-terra`), so the first one splits.
      const id = entry.slice(entry.indexOf('.') + 1);
      return catalog.frontend.includes(id) === catalog.server.includes(id);
    });
    expect(stale, 'drop the allowlist entry: the id is gone or both sides agree on it').toEqual([]);
  });
});
