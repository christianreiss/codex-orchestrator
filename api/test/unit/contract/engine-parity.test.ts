import { readdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import { ENGINES, type Engine } from '../../../src/util/engine.js';
const root = resolve(import.meta.dirname, '../../../..');

/** Other domains name the same four providers differently: gateway surfaces and connectors. */
const ALIASES: Readonly<Record<string, Engine>> = { openai: 'codex', chatgpt: 'codex', anthropic: 'claude' };
const ENGINE_CONSTANTS: Readonly<Record<string, Engine>> = Object.fromEntries(
  ENGINES.map((engine) => [`ENGINE_${engine.toUpperCase()}`, engine]),
);

/**
 * Deliberate engine subsets, keyed by file and enclosing declaration. An entry
 * states why the missing engines do not belong there; it must match the code
 * exactly, and it fails once the subset is gone.
 */
const PARTIAL: Readonly<Record<string, { engines: readonly Engine[]; why: string }>> = {
  'api/src/routes/v1/index.ts#OpenAiCompatOverrides': { engines: ['codex', 'grok', 'kimi'], why: 'OpenAI-wire surfaces; the Anthropic surface has its own routes' },
  'api/src/services/account-policy.ts#SWITCH_TARGET_RULES': { engines: ['claude', 'grok'], why: 'only these engines restrict switch targets: Claude Mythos to CVP-verified accounts, Grok by plan' },
  'api/src/services/account-task.ts#draftEngine': { engines: ['codex', 'claude'], why: 'drafts take a stored login; Grok and Kimi need their renewal owner' },
  'api/src/services/account-live-proof.ts#AccountLiveProofDeps': { engines: ['grok', 'kimi'], why: 'the server refreshes only these logins' },
  'api/src/services/chat/contracts.ts#importSchema': { engines: ['codex', 'claude'], why: 'chat exports of ChatGPT and claude.ai; the others offer none' },
  'api/src/services/chatty/contracts.ts#settingsSchema': { engines: ['codex', 'claude', 'grok'], why: 'recognizes the stored three-engine order and appends Kimi' },
  'api/src/services/host-daemon/permission-mode.ts#PLAN_ENGINES': { engines: ['claude', 'grok'], why: 'only these CLIs take --permission-mode plan with a prompt' },
  'api/src/services/guidance/rules.ts#MCP_SKILL_ENGINES': { engines: ['codex', 'claude'], why: 'the Skills paragraph these engines are served names skill_list; Grok and Kimi read Skills from disk' },
  'api/src/services/guidance/rules.ts#NATIVE_SKILL_ENGINES': { engines: ['grok', 'kimi'], why: 'only these engines are told to read SKILL.md from their native directory' },
  'api/src/services/model-tiers.ts#FAMILY_ENGINES': { engines: ['codex', 'claude'], why: 'only these providers name models by family' },
  'api/src/services/model-tiers.ts#REGISTERED_BEFORE_INHERITANCE': { engines: ['codex', 'claude'], why: 'only family engines inherit tier placements' },
  'api/src/services/native-config-support.ts#NATIVE_CONFIG_MIN_VERSIONS': { engines: ['codex', 'claude'], why: 'Grok and Kimi derive the minimum from the fields in use' },
  'api/src/services/provider-accounts.ts#LOOKUP_ENGINES': { engines: ['claude', 'kimi'], why: 'credentials of the others name their owner' },
  'api/src/services/auth-retention-rule.ts#RENEWED_LOGIN_ENGINES': { engines: ['grok', 'kimi'], why: 'the server renews only these logins, so only their history grows by itself' },
  'api/src/services/refresh-owner.ts#RefreshEngine': { engines: ['grok', 'kimi'], why: 'the server refreshes only these logins' },
  'api/src/services/provider-accounts.ts#list': { engines: ['grok', 'kimi'], why: 'only these logins have a server-side refresh state' },
  'api/src/services/provider-login.ts#LOGIN_ENGINES': { engines: ['codex', 'claude'], why: 'console sign-in is not available for Grok and Kimi yet' },
  'api/src/services/rescue-identity.ts#rescueAccess': { engines: ['codex', 'claude'], why: 'rescue sessions run on these two engines' },
  'api/src/services/runner-client.ts#sendRefresh': { engines: ['codex', 'claude'], why: 'Grok and Kimi refresh through their own owners' },
  'frontend/src/lib/api/overview.ts#engineInstallCounts': { engines: ['codex', 'claude'], why: 'fallback for the older two-engine install counts' },
};

function sourceFiles(directory: string): string[] {
  return readdirSync(resolve(root, directory), { recursive: true, encoding: 'utf8' })
    .filter((name) => name.endsWith('.ts') && !/\.(?:test|d)\.ts$/.test(name))
    .map((name) => `${directory}/${name}`);
}

/** A file whose text names fewer than two engines needs no parsing. */
const SPELLINGS = ENGINES.map((engine) =>
  new RegExp([engine, `ENGINE_${engine.toUpperCase()}`, ...Object.keys(ALIASES).filter((alias) => ALIASES[alias] === engine)].map((word) => `\\b${word}\\b`).join('|')),
);
const namesSeveral = (text: string): boolean => SPELLINGS.filter((spelling) => spelling.test(text)).length > 1;

/** Nearest enclosing declaration that has a name of its own. */
function declarationName(node: ts.Node): string {
  for (let at: ts.Node | undefined = node; at; at = at.parent) {
    if (
      (ts.isVariableDeclaration(at) || ts.isFunctionDeclaration(at) || ts.isMethodDeclaration(at) ||
        ts.isInterfaceDeclaration(at) || ts.isTypeAliasDeclaration(at)) &&
      at.name && ts.isIdentifier(at.name) &&
      // A local inside a function is reported under that function.
      (!ts.isVariableDeclaration(at) || ts.isSourceFile(at.parent.parent.parent))
    ) return at.name.text;
  }
  return '(module)';
}

/**
 * Every object literal, type literal, list and union that names two or more
 * engines. `tsc` already rejects an incomplete `Record<Engine, …>`; this also
 * sees `as const` maps, plain lists and unions, which compile with an engine
 * missing.
 */
function engineCollections(source: ts.SourceFile): Array<{ node: ts.Node; engines: Engine[] }> {
  const found: Array<{ node: ts.Node; engines: Engine[] }> = [];
  const literal = (node: ts.Node): string | undefined => {
    if (ts.isStringLiteralLike(node)) return node.text;
    if (ts.isIdentifier(node)) return ENGINE_CONSTANTS[node.text];
    return ts.isLiteralTypeNode(node) ? literal(node.literal) : undefined;
  };
  const key = (name: ts.PropertyName | undefined): string | undefined => {
    if (!name) return undefined;
    if (ts.isComputedPropertyName(name)) return literal(name.expression);
    return ts.isIdentifier(name) || ts.isStringLiteralLike(name) ? name.text : undefined;
  };
  const visit = (node: ts.Node): void => {
    let names: Array<string | undefined> = [];
    if (ts.isObjectLiteralExpression(node)) names = node.properties.map((property) => key(property.name));
    else if (ts.isTypeLiteralNode(node) || ts.isInterfaceDeclaration(node)) names = node.members.map((member) => key(member.name));
    else if (ts.isArrayLiteralExpression(node)) names = node.elements.map(literal);
    else if (ts.isUnionTypeNode(node)) names = node.types.map(literal);
    if (names.some((name) => ENGINES.includes(name as Engine))) {
      const named = new Set(names.map((name) => (name ? (ALIASES[name] ?? name) : name)));
      const engines = ENGINES.filter((engine) => named.has(engine));
      if (engines.length > 1) found.push({ node, engines });
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
}

describe('engine coverage', () => {
  const parse = (path: string, text: string) => ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true);

  it('covers every engine in each engine-keyed map, list and union, or states why not', () => {
    let complete = 0;
    const undeclared: string[] = [];
    const unused = new Set(Object.keys(PARTIAL));
    for (const path of [...sourceFiles('api/src'), ...sourceFiles('frontend/src')]) {
      const text = readFileSync(resolve(root, path), 'utf8');
      if (!namesSeveral(text)) continue;
      const source = parse(path, text);
      for (const { node, engines } of engineCollections(source)) {
        // Console lists of engine names are search keywords, not enumerations.
        if (path.startsWith('frontend/') && !ts.isObjectLiteralExpression(node)) continue;
        if (engines.length === ENGINES.length) { complete += 1; continue; }
        const id = `${path}#${declarationName(node)}`;
        if (PARTIAL[id]?.engines.join() === engines.join()) { unused.delete(id); continue; }
        const line = source.getLineAndCharacterOfPosition(node.getStart()).line + 1;
        undeclared.push(`${id} (line ${line}) names only ${engines.join(', ')}`);
      }
    }
    expect(undeclared).toEqual([]);
    expect([...unused]).toEqual([]);
    // The scan itself still finds something to check.
    expect(complete).toBeGreaterThan(50);
  });

  it.each([
    ['an untyped map', 'const A = { codex: 1, claude: 2, grok: 3 } as const;'],
    ['a map keyed by constants', 'const A = { [ENGINE_CODEX]: 1, [ENGINE_CLAUDE]: 2, [ENGINE_GROK]: 3 };'],
    ['a list', "const A = ['codex', 'claude', 'grok'];"],
    ['a union', "type A = 'codex' | 'claude' | 'grok';"],
    ['a surface map', 'const A = { openai: 1, anthropic: 2, grok: 3 };'],
  ])('sees the missing engine in %s', (_kind, text) => {
    expect(engineCollections(parse('probe.ts', text)).map(({ engines }) => engines)).toEqual([['codex', 'claude', 'grok']]);
  });
});

describe('Kimi four-engine operator contracts', () => {
  it.each(['auth-retrieve', 'auth-store', 'sync-bootstrap', 'sync-status', 'versions'])('%s schema accepts every engine wherever engines are enumerated', name => {
    const schema: unknown = JSON.parse(readFileSync(resolve(root, `docs/contracts/${name}.schema.json`), 'utf8'));
    let found = 0;
    const visit = (value: unknown) => {
      if (!value || typeof value !== 'object') return;
      const row = value as Record<string, unknown>;
      if (Array.isArray(row.enum) && row.enum.includes('codex') && row.enum.includes('grok')) {
        expect(row.enum).toEqual(ENGINES);
        found++;
      }
      for (const child of Object.values(row)) visit(child);
    };
    visit(schema);
    expect(found).toBeGreaterThan(0);
  });
  it('verifies deployment publication for every compatibility key', () => {
    const script = readFileSync(resolve(root, 'scripts/deploy.sh'), 'utf8');
    const query = script.split('\n').find(line => line.includes('SELECT CONCAT(name'))!;
    const loop = script.split('\n').find(line => line.includes('for name in wrapper_version_'))!;
    for (const engine of ENGINES) {
      expect(query).toContain(`wrapper_version_${engine}`);
      expect(loop).toContain(`wrapper_version_${engine}`);
    }
  });
});
