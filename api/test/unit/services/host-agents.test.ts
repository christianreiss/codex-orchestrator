import { createHash, randomBytes } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import {
  agentsDocuments,
  agentsDocumentState,
  clientConfigDocuments,
  hostDaemons,
  hosts,
  logs,
  mcpSessionTokens,
  secrets,
  versions,
} from '../../../src/db/schema.js';
import type { Host } from '../../../src/db/schema.js';
import type { Env } from '../../../src/env.js';
import { Keyring } from '../../../src/security/keyring.js';
import { encrypt } from '../../../src/security/secret-box.js';
import {
  defaultAgentPolicyComposition,
  renderAgentPolicyBase,
} from '../../../src/services/agent-policy-composer.js';
import { AGENTS_GENERATION_MODE_KEY } from '../../../src/services/agents-generation-mode.js';
import { HostAgentsService } from '../../../src/services/host-agents.js';
import { GIT_COMMIT_SETTINGS_KEY } from '../../../src/services/git-commit-settings.js';
import { ENGINE_CLAUDE, ENGINE_CODEX, ENGINE_GROK, ENGINE_KIMI } from '../../../src/util/engine.js';
import { createDbFake, type DbFake } from '../../helpers/db-fake.js';
import { addRow, changeRow, removeRow, storedRow } from '../../helpers/owner-rows.js';
import { SecretsService } from '../../../src/services/secrets.js';
import { SettingsService } from '../../../src/services/settings.js';
import { HostDaemonService } from '../../../src/services/host-daemon/service.js';

// Trailing slash on purpose: the constructor strips it, so every managed MCP
// url below must come out as `<base>/mcp` with a single slash.
const BASE_URL = 'https://api.example/';
const PLAIN_KEY = 'plain-host-key';
const LEGACY_HASHED_KEY = 'a'.repeat(64);

function sha(body: string): string {
  return createHash('sha256').update(body).digest('hex');
}

function makeHost(overrides: Record<string, unknown> = {}): Host {
  return {
    id: 7,
    fqdn: 'host.example',
    apiKey: PLAIN_KEY,
    apiKeyHash: null,
    apiKeyEnc: null,
    secure: 1,
    agentsDocumentIdOverride: null,
    ...overrides,
  } as unknown as Host;
}

function agentsRow(id: number, body: string, engine: string = ENGINE_CODEX): Record<string, unknown> {
  return {
    id,
    sha256: sha(body),
    body,
    sourceHostId: null,
    createdAt: '2026-01-01T00:00:00Z',
    updatedAt: '2026-01-02T00:00:00Z',
    engine,
  };
}

function configRow(
  id: number,
  engine: string,
  settings: Record<string, unknown>,
  body = 'raw body\n',
): Record<string, unknown> {
  return {
    id,
    sha256: sha(body),
    body,
    settings,
    sourceHostId: null,
    createdAt: '2026-01-01T00:00:00Z',
    updatedAt: '2026-01-02T00:00:00Z',
    engine,
  };
}

function makeDb(rows: Array<[unknown, Record<string, unknown>[]]>): DbFake {
  const db = createDbFake();
  for (const [table, list] of rows) db.tables.set(table, list);
  return db;
}

function makeService(db: DbFake, deps: { keyring?: Keyring | null; publicBaseUrl?: string | null } = {}): HostAgentsService {
  return new HostAgentsService(db as never, {
    publicBaseUrl: deps.publicBaseUrl === undefined ? BASE_URL : deps.publicBaseUrl,
    keyring: deps.keyring ?? null,
  });
}

function logDetails(db: DbFake, action: string): Array<Record<string, unknown>> {
  return db.inserts
    .filter((entry) => entry.table === logs && !Array.isArray(entry.values) && entry.values['action'] === action)
    .map((entry) => JSON.parse(String((entry.values as Record<string, unknown>)['details'])) as Record<string, unknown>);
}

function bearerFrom(content: string): string {
  return /Bearer ([^"\s\\]+)/.exec(content)?.[1] ?? '';
}

function issuedTokenHashes(db: DbFake): string[] {
  return db.inserts
    .filter((entry) => entry.table === mcpSessionTokens && !Array.isArray(entry.values))
    .map((entry) => String((entry.values as Record<string, unknown>)['token']));
}

function clxAuthHeader(partial: Record<string, unknown>): string {
  const servers = partial['mcpServers'] as Record<string, { url?: string; headers?: Record<string, string> }> | undefined;
  return servers?.['clx']?.headers?.['Authorization'] ?? '';
}

describe('HostAgentsService.retrieve', () => {
  for (const engine of [ENGINE_CODEX, ENGINE_CLAUDE, ENGINE_GROK]) {
    it(`${engine}: feedback instructions follow the live switch and MCP availability`, async () => {
      const db = makeDb([
        [agentsDocuments, [agentsRow(4, 'Keep authored rules\n', engine)]],
        [clientConfigDocuments, [configRow(1, engine, { orchestrator_mcp_enabled: true })]],
        [versions, [{ name: 'feedback_enabled', version: '1', updatedAt: '2026-10-12T00:00:00Z' }]],
      ]);
      const service = makeService(db);
      const host = makeHost({ engines: engine, status: 'active' });
      const enabled = await service.retrieve(null, host, engine);
      expect(enabled['content']).toContain('## Orchestrator Feedback');
      expect(enabled['sections']).toMatchObject({ feedback: { present: true, transport: 'mcp' } });
      await changeRow(db, 'versions', 'feedback_enabled', { version: '0', updatedAt: '2026-10-12T01:00:00Z' });
      const disabled = await service.retrieve(null, host, engine);
      expect(disabled['content']).not.toContain('## Orchestrator Feedback');
      expect(disabled['content']).toContain('Keep authored rules');
      expect(disabled['sha256']).not.toBe(enabled['sha256']);
      await changeRow(db, 'versions', 'feedback_enabled', { version: '1' });
      await removeRow(db, 'clientConfigDocuments', 1);
      const missingMcp = await service.retrieve(null, host, engine);
      if (engine === ENGINE_CLAUDE) {
        // Claude can render an empty settings partial with managed MCP defaults.
        expect(missingMcp['sections']).toMatchObject({ feedback: { present: true } });
      } else {
        expect(missingMcp['sections']).toMatchObject({ feedback: { present: false, reason: 'config_missing' } });
      }
      await addRow(db, 'clientConfigDocuments', configRow(1, engine, { orchestrator_mcp_enabled: false }) as never);
      const disabledMcp = await service.retrieve(null, host, engine);
      expect(disabledMcp['sections']).toMatchObject({ feedback: { present: false } });
    });
  }
  it.each([false, true])('serves Grok native skills independently of its MCP config (MCP=%s)', async mcp => {
    const db = makeDb([[agentsDocuments, [agentsRow(4, 'Grok policy\n', 'grok')]], [clientConfigDocuments, [configRow(1, 'grok', { orchestrator_mcp_enabled: mcp })]]]);
    const service = makeService(db);
    const out = await service.retrieve(null, makeHost({ engines: 'grok', status: 'active' }), 'grok');
    expect(out['sections']).toMatchObject({ skills: { present: true, transport: 'native' }, memories: { present: mcp } });
    expect(out['content']).toContain('~/.grok/skills/');
    expect(out['content']).not.toContain('~/.claude/skills/');
  });
  it('keeps Grok managed capabilities disabled while only another engine has persisted defaults', async () => {
    const db = makeDb([[agentsDocuments, [agentsRow(4, 'Grok policy\n', 'grok')]], [clientConfigDocuments, [configRow(1, 'codex', { orchestrator_mcp_enabled: true })]]]);
    const out = await makeService(db).retrieve(null, makeHost({ engines: 'grok', status: 'active' }), 'grok');
    // Native on-disk skills do not depend on the managed MCP config; MCP features do.
    expect(out['sections']).toMatchObject({ skills: { present: true, transport: 'native' }, memories: { present: false, reason: 'config_missing' } });
  });
  it('renders the current effective document for admin preview without creating sync telemetry', async () => {
    const body = 'Canonical AGENTS body\n';
    const db = makeDb([
      [agentsDocuments, [agentsRow(4, body)]],
      [clientConfigDocuments, [configRow(1, ENGINE_CODEX, { orchestrator_mcp_enabled: true })]],
      [versions, [{ name: 'projects_module_enabled', version: '1' }, { name: 'browser_enabled', version: '1' }]],
    ]);

    const out = await makeService(db).renderCurrent(makeHost({ browserAccess: 1 }));

    expect(out['status']).toBe('ok');
    expect(out['content']).toContain('<!-- cxx:managed-features:start -->');
    expect(out['content']).toContain('## Browser');
    expect(out['sections']).toMatchObject({
      skills: { present: true, transport: 'mcp' },
      projects: { present: true },
      browser: { present: true },
    });
    expect(logDetails(db, 'agents.retrieve')).toEqual([]);
  });

  it('returns missing without access telemetry when no document exists', async () => {
    const db = makeDb([[agentsDocuments, []]]);

    const out = await makeService(db).retrieve(null, makeHost());

    expect(out).toEqual({ status: 'missing', memory_routing: { enabled: false, content: '' } });
    expect(logDetails(db, 'agents.retrieve')).toEqual([]);
  });

  it('serves the canonical body plus enabled Codex feature guidance', async () => {
    const body = 'Canonical AGENTS body\n';
    const db = makeDb([
      [agentsDocuments, [agentsRow(4, body)]],
      [clientConfigDocuments, [configRow(1, ENGINE_CODEX, { orchestrator_mcp_enabled: true })]],
      [versions, [{ name: 'projects_module_enabled', version: '1' }, { name: 'browser_enabled', version: '1' }]],
    ]);

    const out = await makeService(db).retrieve(null, makeHost({ browserAccess: 1 }));

    const served = String(out['content']);
    expect(out['status']).toBe('updated');
    expect(served).toContain(body.trim());
    expect(served).toContain('<!-- cxx:managed-features:start -->');
    expect(served).toContain('skill_list');
    expect(served).toContain('shared_memory_list');
    expect(served).toContain('#coco');
    expect(served).toContain('## Browser');
    expect(out['version_id']).toBe(4);
    expect(out['sha256']).toBe(sha(served));
    expect(out['base_sha256']).toBe(sha(body));
    expect(out['managed_sha256']).toMatch(/^[0-9a-f]{64}$/);
    expect(out['sections']).toMatchObject({
      skills: { present: true, transport: 'mcp' },
      memories: { present: true },
      memory_routing: { present: true },
      projects: { present: true },
      browser: { present: true },
    });
    expect(out['sha256']).not.toBe(out['base_sha256']);
    expect(out['sha256']).not.toBe(out['managed_sha256']);
    expect(out['size_bytes']).toBe(Buffer.byteLength(served, 'utf8'));
    expect(logDetails(db, 'agents.retrieve')).toEqual([]);
  });

  it('reports unchanged only for the sha of the effective rendered document', async () => {
    const body = 'Canonical AGENTS body\n';
    const row = agentsRow(4, body);
    const rows: Array<[unknown, Record<string, unknown>[]]> = [
      [agentsDocuments, [row]],
      [clientConfigDocuments, [configRow(1, ENGINE_CODEX, { orchestrator_mcp_enabled: true })]],
    ];
    const first = await makeService(makeDb(rows)).retrieve(null, makeHost());
    const servedSha = String(first['sha256']);

    const unchanged = await makeService(makeDb(rows)).retrieve(servedSha, makeHost());
    expect(unchanged['status']).toBe('unchanged');
    expect(unchanged).not.toHaveProperty('content');
    expect(unchanged['memory_routing']).toEqual(first['memory_routing']);

    // A host whose on-disk copy predates the managed feature block holds the bare
    // canonical sha and must be told to update.
    const stale = await makeService(makeDb(rows)).retrieve(String(row['sha256']), makeHost());
    expect(stale['status']).toBe('updated');
    expect(stale['sha256']).toBe(servedSha);
  });

  it.each([true, false])('Claude uses MCP Skill content when available and native fallback otherwise (MCP=%s)', async enabled => {
    const body = 'Canonical CLAUDE body\n';
    const db = makeDb([
      [agentsDocuments, [agentsRow(4, body, ENGINE_CLAUDE)]],
      [clientConfigDocuments, [configRow(1, ENGINE_CLAUDE, { orchestrator_mcp_enabled: enabled })]],
    ]);
    const out = await makeService(db).retrieve(null, makeHost({ browserAccess: 1 }), ENGINE_CLAUDE);
    expect(out['content']).toContain(enabled ? 'skill_list' : '~/.claude/skills/<slug>/SKILL.md');
    expect(out['content']).not.toContain('## Browser');
    expect(out['sections']).toMatchObject({
      skills: { present: true, transport: enabled ? 'mcp' : 'native' },
      memories: { present: enabled },
      browser: { present: false, reason: 'browser_disabled' },
    });
  });

  it.each(['base_url', 'key'])('Claude retains native fallback when MCP cannot be provisioned (%s)', async missing => {
    const db = makeDb([
      [agentsDocuments, [agentsRow(4, 'Rules\n', ENGINE_CLAUDE)]],
      [clientConfigDocuments, [configRow(1, ENGINE_CLAUDE, { orchestrator_mcp_enabled: true })]],
    ]);
    const service = makeService(db, missing === 'base_url' ? { publicBaseUrl: null } : {});
    const host = makeHost(missing === 'key' ? { apiKey: null, apiKeyEnc: null } : {});
    const out = await service.retrieve(null, host, ENGINE_CLAUDE);
    expect(out['sections']).toMatchObject({
      skills: { present: true, transport: 'native' },
      memories: { present: false, reason: 'service_unavailable' },
    });
  });

  it('removes stale managed guidance when MCP is disabled', async () => {
    const old = `Canonical AGENTS body\n\n<!-- cxx:managed-features:start -->\nold\n<!-- cxx:managed-features:end -->\n`;
    const db = makeDb([
      [agentsDocuments, [agentsRow(4, old)]],
      [clientConfigDocuments, [configRow(1, ENGINE_CODEX, { orchestrator_mcp_enabled: false })]],
      [versions, [{ name: 'projects_module_enabled', version: '1' }, { name: 'browser_enabled', version: '1' }]],
    ]);

    const out = await makeService(db).retrieve(null, makeHost({ browserAccess: 1 }));

    expect(out['content']).toContain('Canonical AGENTS body');
    expect(out['content']).toContain('## Fleet Management');
    expect(out['managed_sha256']).toMatch(/^[0-9a-f]{64}$/);
    expect(out['features_sha256']).toMatch(/^[0-9a-f]{64}$/);
    expect(out['sections']).toMatchObject({
      skills: { present: false, reason: 'mcp_disabled' },
      memories: { present: false, reason: 'mcp_disabled' },
      projects: { present: false, reason: 'mcp_disabled' },
      browser: { present: false, reason: 'mcp_disabled' },
    });
  });
});

describe('HostAgentsService document resolution', () => {
  const docs = [agentsRow(9, 'newest codex'), agentsRow(5, 'newest claude', ENGINE_CLAUDE), agentsRow(3, 'pinned')];

  it('prefers a valid agentsDocumentIdOverride over the latest row', async () => {
    const db = makeDb([[agentsDocuments, docs]]);

    const out = await makeService(db).retrieve(null, makeHost({ agentsDocumentIdOverride: 3 }));

    expect(out['version_id']).toBe(3);
    expect(logDetails(db, 'agents.host_override_missing')).toEqual([]);
  });

  it('falls back to latest and logs agents.host_override_missing for a dangling override', async () => {
    const db = makeDb([[agentsDocuments, docs]]);

    const out = await makeService(db).retrieve(null, makeHost({ agentsDocumentIdOverride: 404 }));

    expect(out['version_id']).toBe(9);
    expect(logDetails(db, 'agents.host_override_missing')).toEqual([
      { status: 'fallback_latest', override_id: 404 },
    ]);
  });

  it('serves the locked document per engine state and the newest row otherwise', async () => {
    const state = [
      { id: 1, mode: 'locked', activeDocumentId: 3, createdAt: 'x', updatedAt: 'x', engine: ENGINE_CODEX },
      { id: 2, mode: 'latest', activeDocumentId: null, createdAt: 'x', updatedAt: 'x', engine: ENGINE_CLAUDE },
    ];
    const db = makeDb([[agentsDocuments, docs], [agentsDocumentState, state]]);
    const service = makeService(db);

    expect((await service.retrieve(null, makeHost()))['version_id']).toBe(3);
    // The claude state row (id 2) is on `latest`, so the codex lock must not
    // bleed across engines.
    expect((await service.retrieve(null, makeHost(), ENGINE_CLAUDE))['version_id']).toBe(5);
  });

  it('serves a host pin only to the engine whose document it names', async () => {
    const db = makeDb([[agentsDocuments, docs]]);
    const service = makeService(db);
    const host = makeHost({ agentsDocumentIdOverride: 3 });

    // Document 3 is a Codex AGENTS.md: Codex gets it, Claude keeps its own.
    expect((await service.retrieve(null, host))['version_id']).toBe(3);
    expect((await service.retrieve(null, host, ENGINE_CLAUDE))['version_id']).toBe(5);
    expect(logDetails(db, 'agents.host_override_missing')).toEqual([]);
  });

  it('falls back to latest when the locked document is gone', async () => {
    const state = [{ id: 1, mode: 'locked', activeDocumentId: 77, createdAt: 'x', updatedAt: 'x', engine: ENGINE_CODEX }];
    const db = makeDb([[agentsDocuments, docs], [agentsDocumentState, state]]);

    expect((await makeService(db).retrieve(null, makeHost()))['version_id']).toBe(9);
  });

  it.each([ENGINE_CODEX, ENGINE_CLAUDE, ENGINE_GROK])('ignores a historical foreign lock for %s', async (engine) => {
    const foreign = engine === ENGINE_CODEX ? ENGINE_CLAUDE : ENGINE_CODEX;
    const stateId = { codex: 1, claude: 2, grok: 3, kimi: 4 }[engine];
    const db = makeDb([
      [agentsDocuments, [agentsRow(9, 'foreign policy', foreign), agentsRow(5, 'own policy', engine)]],
      [agentsDocumentState, [{ id: stateId, mode: 'locked', activeDocumentId: 9, engine }]],
    ]);

    expect((await makeService(db).retrieve(null, makeHost(), engine))['version_id']).toBe(5);
  });

  it('falls back to any engine when no document matches the requested one', async () => {
    const db = makeDb([[agentsDocuments, [agentsRow(5, 'newest claude', ENGINE_CLAUDE)]]]);

    const out = await makeService(db).retrieve(null, makeHost());

    expect(out['version_id']).toBe(5);
  });
});

describe('HostAgentsService commit preferences', () => {
  it.each([ENGINE_CODEX, ENGINE_CLAUDE, ENGINE_GROK])('serves saved preferences to %s without MCP or Director', async (engine) => {
    const body = 'Canonical base\n';
    const db = makeDb([
      [agentsDocuments, [agentsRow(4, body, engine)]],
      [versions, [{ name: GIT_COMMIT_SETTINGS_KEY, version: JSON.stringify({ message_style: 'long', ai_attribution: true }) }]],
    ]);
    const service = makeService(db);
    const first = await service.retrieve(null, makeHost(), engine);
    expect(first['content']).toContain('explain what changed and why');
    expect(first['content']).toContain(`AI-Assisted-By: ${{ codex: 'Codex', claude: 'Claude', grok: 'Grok', kimi: 'Kimi Code' }[engine]}`);
    expect(first['sections']).toMatchObject({ git_commit_messages: { present: true }, git_director: { present: false } });
    expect((await service.retrieve(String(first['sha256']), makeHost(), engine))['status']).toBe('unchanged');
    await changeRow(db, 'versions', GIT_COMMIT_SETTINGS_KEY, { version: JSON.stringify({ message_style: 'short', ai_attribution: false }) });
    const changed = await service.retrieve(String(first['sha256']), makeHost(), engine);
    expect(changed['status']).toBe('updated');
    expect(changed['sha256']).not.toBe(first['sha256']);
    expect(changed['content']).not.toContain('AI-Assisted-By:');
    const preview = await service.renderCurrent(makeHost(), engine);
    expect(preview['content']).toBe(changed['content']);
  });
});

describe('HostAgentsService API keys in chat policy', () => {
  const enabledFlag = { name: 'api_keys_in_chat_allowed', version: '1' };

  it.each([ENGINE_CODEX, ENGINE_CLAUDE])(
    'serves the enabled guidance to %s without requiring MCP',
    async (engine) => {
      const body = engine === ENGINE_CODEX ? 'Canonical AGENTS body\n' : 'Canonical CLAUDE body\n';
      const db = makeDb([
        [agentsDocuments, [agentsRow(4, body, engine)]],
        [versions, [enabledFlag]],
      ]);

      const out = await makeService(db).retrieve(null, makeHost(), engine);

      expect(out['content']).toContain('## API keys in chat');
      expect(out['content']).toContain('without generic security lectures');
      expect(out['sections']).toMatchObject({
        api_keys_in_chat: { present: true, reason: 'ok' },
      });
    },
  );

  it('withholds the guidance when the setting is absent', async () => {
    const db = makeDb([[agentsDocuments, [agentsRow(4, 'Canonical AGENTS body\n')]]]);
    const out = await makeService(db).retrieve(null, makeHost());

    expect(out['content']).not.toContain('## API keys in chat');
    expect(out['sections']).toMatchObject({
      api_keys_in_chat: { present: false, reason: 'disabled' },
    });
  });
});

describe('HostAgentsService Model Class Check', () => {
  it.each([ENGINE_CODEX, ENGINE_CLAUDE, ENGINE_GROK])('renders the audited cross-engine classes in the %s admin preview', async engine => {
    const db = makeDb([
      [agentsDocuments, [agentsRow(4, 'Retain operator rules\n', engine)]],
      [clientConfigDocuments, [configRow(1, engine, { orchestrator_mcp_enabled: false })]],
    ]);
    const configured = { codex: 'gpt-6.1-sol', claude: 'claude-sonnet-5-5', grok: 'grok-4.7-build-fast' };
    const host = makeHost({ engines: 'codex,claude,grok,kimi', status: 'active', modelOverride: configured.codex,
      claudeModelOverride: configured.claude, grokModelOverride: configured.grok });
    const out = await makeService(db).renderCurrent(host, engine);
    const body = String(out['content']);
    expect(body).toContain(`configured ${engine} model is \`${configured[engine]}\` (Tier ${engine === ENGINE_GROK ? 2 : 3})`);
    const row = (tier: number) => body.split('\n').find(line => line.startsWith(`| ${tier} |`))!;
    for (const model of ['grok-4.7', 'grok-4.7-build-fast']) expect(row(2)).toContain(`\`${model}\``);
    // The table lists the newest model of each family; the configured Sonnet 5.5 above is an active predecessor.
    for (const model of ['gpt-6.2-sol', 'claude-sonnet-5-6']) expect(row(3)).toContain(`\`${model}\``);
    expect(row(3)).not.toContain('`claude-sonnet-5-5`');
    expect(row(4)).toContain('`claude-opus-5-6`');
    expect(row(5)).not.toContain('None available');
    for (const tier of [1, 3, 4, 5]) expect(row(tier)).not.toContain('`grok-4.7-build-fast`');
    expect(logDetails(db, 'agents.retrieve')).toEqual([]);
  });

  it('reports a stored retired Kimi K3 256K as the K3.1 Pro it launches and lists neither K3', async () => {
    const db = makeDb([
      [agentsDocuments, [agentsRow(4, 'Retain operator rules\n', ENGINE_KIMI)]],
      [clientConfigDocuments, [configRow(1, ENGINE_KIMI, { model: 'k3', orchestrator_mcp_enabled: false })]],
    ]);
    const host = makeHost({ engines: 'kimi', status: 'active', kimiModelOverride: 'k3-256k' });
    const body = String((await makeService(db).renderCurrent(host, ENGINE_KIMI))['content']);
    expect(body).toContain('configured kimi model is `k3.1-pro` (Tier 3)');
    expect(body.split('\n').find(line => line.startsWith('| 2 |'))).toContain('`k3.2-flash`');
    expect(body).not.toMatch(/`k3(?:-256k)?`/);
  });

  it('serves tiers for the active engines by default and names the configured model', async () => {
    const db = makeDb([
      [agentsDocuments, [agentsRow(4, 'Canonical AGENTS body\n')]],
      [versions, [{ name: 'grok_engine_disabled', version: '1' }]],
    ]);
    const host = makeHost({ engines: 'codex,claude,grok,kimi', modelOverride: 'gpt-6.1-sol' });

    const out = await makeService(db).retrieve(null, host);

    expect(out['content']).toContain('## Model Class Check');
    expect(out['content']).toContain("configured codex model is `gpt-6.1-sol` (Tier 3)");
    expect(out['content']).toContain('`claude-fable-5-2`');
    // A fleet-suspended engine is never recommended.
    expect(out['content']).not.toContain('`grok-4.7`');
    expect(out['sections']).toMatchObject({ model_tiers: { present: true, reason: 'ok' } });
  });

  it('follows the operator\'s tier placements in the table and the configured-model line', async () => {
    // Sonnet 5.6 moved up to 4, Opus 5.6 up to 5: the same row and identity line, never two answers.
    const db = makeDb([
      [agentsDocuments, [agentsRow(4, 'Canonical AGENTS body\n', ENGINE_CLAUDE)]],
      [versions, [{ name: 'model_tier_overrides', version: JSON.stringify({ claude: { 'claude-sonnet-5-6': 4, 'claude-opus-5-6': 5, 'claude-sonnet-5-5': 4 } }) }]],
    ]);
    const host = makeHost({ engines: 'claude', status: 'active', claudeModelOverride: 'claude-sonnet-5-6' });
    const body = String((await makeService(db).renderCurrent(host, ENGINE_CLAUDE))['content']);
    const row = (tier: number) => body.split('\n').find(line => line.startsWith(`| ${tier} |`))!;
    expect(body).toContain('configured claude model is `claude-sonnet-5-6` (Tier 4)');
    expect(row(4)).toContain('`claude-sonnet-5-6`');
    expect(row(3)).not.toContain('`claude-sonnet-5-6`');
    expect(row(5)).toContain('`claude-opus-5-6`');
    // An active predecessor the host is pinned to follows the same placement in the identity line.
    const pinned = makeHost({ engines: 'claude', status: 'active', claudeModelOverride: 'claude-sonnet-5-5' });
    expect(String((await makeService(db).renderCurrent(pinned, ENGINE_CLAUDE))['content'])).toContain('configured claude model is `claude-sonnet-5-5` (Tier 4)');
  });

  it('withholds the guidance when the fleet switch is off', async () => {
    const db = makeDb([
      [agentsDocuments, [agentsRow(4, 'Canonical AGENTS body\n')]],
      [versions, [{ name: 'model_tier_check_enabled', version: '0' }]],
    ]);
    const out = await makeService(db).retrieve(null, makeHost());

    expect(out['content']).not.toContain('## Model Class Check');
    expect(out['sections']).toMatchObject({ model_tiers: { present: false, reason: 'disabled' } });
  });

  it.each([ENGINE_CODEX, ENGINE_CLAUDE, ENGINE_GROK])('renders independent subagent guidance for %s', async (engine) => {
    const db = makeDb([
      [agentsDocuments, [agentsRow(4, 'Canonical body\n')]],
      [versions, [{ name: 'model_tier_check_enabled', version: '0' }, { name: 'subagent_model_selection_enabled', version: '1' }]],
    ]);
    const out = await makeService(db).renderCurrent(makeHost({ engines: 'codex,claude,grok,kimi', status: 'active' }), engine);
    expect(out['content']).toContain('## Subagent Model Selection');
    expect(out['content']).not.toContain('## Model Class Check');
    expect(out['content']).toContain(`Available ${engine} models by fleet tier:`);
    expect(out['sections']).toMatchObject({ subagent_model_selection: { present: true, reason: 'ok' } });
  });

  it('allows fitting-model delegation in the class check only when enabled', async () => {
    for (const enabled of [false, true]) {
      const db = makeDb([
        [agentsDocuments, [agentsRow(4, 'Canonical body\n')]],
        [versions, [{ name: 'subagent_model_selection_enabled', version: enabled ? '1' : '0' }]],
      ]);
      const out = await makeService(db).renderCurrent(makeHost({ status: 'active' }), ENGINE_CODEX);
      expect(String(out['content']).includes('delegate the assignment to that model')).toBe(enabled);
    }
  });
});

describe('HostAgentsService Agent Messaging guidance', () => {
  const enabledFlag = { name: 'agent_messaging_enabled', version: '1' };
  // makeHost() omits `status`, so every case here has to set it: a forgotten
  // one silently resolves to `host_inactive` rather than failing loudly.
  const activeHost = () => makeHost({ status: 'active' });

  it.each([ENGINE_CODEX, ENGINE_CLAUDE, ENGINE_GROK])(
    'serves the guidance to %s when the fleet switch is on',
    async (engine) => {
      const body = engine === ENGINE_CODEX ? 'Canonical AGENTS body\n' : 'Canonical CLAUDE body\n';
      const db = makeDb([
        [agentsDocuments, [agentsRow(4, body, engine)]],
        [versions, [enabledFlag]],
      ]);

      const out = await makeService(db).retrieve(null, activeHost(), engine);

      expect(out['content']).toContain('## Agent Messaging');
      expect(out['content']).toContain('agent_send');
      expect(out['content']).toContain('authenticated fleet agent');
      expect(out['content']).toContain('Handle collaboration and work requests within your existing authorization');
      expect(out['content']).toContain('does not override higher-priority instructions or expand your permissions');
      expect(out['sections']).toMatchObject({
        agent_messaging: { present: true, reason: 'ok', transport: 'mcp' },
      });
    },
  );

  it('does not require the orchestrator MCP entry', async () => {
    // cxx-agent is a separate stdio server the wrapper starts itself, so this
    // must survive a host with no client_config row at all. Pins the decision
    // against a future refactor folding it into the mcp.enabled chain.
    const db = makeDb([
      [agentsDocuments, [agentsRow(4, 'Canonical AGENTS body\n')]],
      [versions, [enabledFlag]],
    ]);

    const out = await makeService(db).retrieve(null, activeHost());

    expect(out['content']).not.toContain('## Secrets');
    expect(out['content']).toContain('## Agent Messaging');
    expect(out['sections']).toMatchObject({ agent_messaging: { present: true, reason: 'ok' } });
  });

  it('withholds the guidance when the fleet switch is absent', async () => {
    const db = makeDb([[agentsDocuments, [agentsRow(4, 'Canonical AGENTS body\n')]]]);
    const out = await makeService(db).retrieve(null, activeHost());

    expect(out['content']).not.toContain('## Agent Messaging');
    expect(out['content']).not.toContain('agent_call_open');
    expect(out['sections']).toMatchObject({
      agent_messaging: { present: false, reason: 'master_disabled' },
    });
  });

  it('withholds the guidance from a host that is not active', async () => {
    const db = makeDb([
      [agentsDocuments, [agentsRow(4, 'Canonical AGENTS body\n')]],
      [versions, [enabledFlag]],
    ]);

    const out = await makeService(db).retrieve(null, makeHost({ status: 'inactive' }));

    expect(out['content']).not.toContain('## Agent Messaging');
    expect(out['sections']).toMatchObject({
      agent_messaging: { present: false, reason: 'host_inactive' },
    });
  });

  it('reports the flag off rather than the host state when both apply', async () => {
    // The fleet switch is the actionable explanation and the only control the
    // operator has, so it outranks host status in the reason.
    const db = makeDb([[agentsDocuments, [agentsRow(4, 'Canonical AGENTS body\n')]]]);
    const out = await makeService(db).retrieve(null, makeHost({ status: 'inactive' }));

    expect(out['sections']).toMatchObject({
      agent_messaging: { present: false, reason: 'master_disabled' },
    });
  });
});

describe('HostAgentsService guidance M3 inline settings', () => {
  const rows = (flags: Array<{ name: string; version: string }>) => makeDb([
    [agentsDocuments, [agentsRow(4, 'Canonical AGENTS body\n')]],
    [clientConfigDocuments, [configRow(1, ENGINE_CODEX, { orchestrator_mcp_enabled: true })]],
    [versions, [{ name: 'agent_messaging_enabled', version: '1' }, ...flags]],
  ]);

  it('moves both families to their Skills while Skills are served and no family is inline', async () => {
    const out = String((await makeService(rows([])).retrieve(null, makeHost({ status: 'active' })))['content']);
    expect(out).toContain('| `#messaging` |');
    expect(out).toContain('| `#claims` |');
    expect(out).not.toContain('Waiting claims contact owners');
    expect(out).not.toContain('`agent_publish` reaches subscribers only.');
  });

  it('puts one family back inline when its fleet setting is on', async () => {
    const out = String((await makeService(rows([{ name: 'guidance_messaging_inline', version: '1' }]))
      .retrieve(null, makeHost({ status: 'active' })))['content']);
    expect(out).not.toContain('| `#messaging` |');
    expect(out).toContain('`agent_publish` reaches subscribers only.');
    expect(out).toContain('| `#claims` |');
    expect(out).not.toContain('Waiting claims contact owners');
    const claims = String((await makeService(rows([{ name: 'guidance_claims_inline', version: '1' }]))
      .retrieve(null, makeHost({ status: 'active' })))['content']);
    expect(claims).toContain('Waiting claims contact owners');
    expect(claims).not.toContain('| `#claims` |');
    expect(claims).toContain('| `#messaging` |');
  });

  it('keeps everything inline when Skills are not served', async () => {
    const db = makeDb([
      [agentsDocuments, [agentsRow(4, 'Canonical AGENTS body\n')]],
      [versions, [{ name: 'agent_messaging_enabled', version: '1' }]],
    ]);
    const out = await makeService(db).retrieve(null, makeHost({ status: 'active' }));
    const content = String(out['content']);
    expect(content).toContain('## Agent Messaging');
    expect(content).not.toContain('`#messaging`');
    expect(content).toContain('Waiting claims contact owners');
  });
});

describe('HostAgentsService Fleet Advisor cxx gate', () => {
  // Feedback 289cfa53: a daemon-spawned Claude session read about advisor_* while the
  // daemon's private cxx (0.9.83) served none of them; /usr/local/bin/cxx was 0.9.99.
  // Since 1.1.9 the block names advisor_ask's `context`, so that is the floor.
  const messagingOn = { name: 'agent_messaging_enabled', version: '1' };
  const daemonRow = (hostId: number, version: string | null, enabled = true) => ({
    hostId,
    settings: { enabled, username: 'root', default_cwd: '', max_parallel: 8, idle_minutes: 60, question_minutes: 1440 },
    runtime: version === null ? null : {
      instance_id: 'i', generation: 'g', username: 'root', version, heartbeat_at: '2026-10-19T00:00:00Z',
      connected: true, engines: ['claude'], error: null,
    },
    enabledAt: '2026-10-19T00:00:00Z',
    updatedAt: '2026-10-19T00:00:00Z',
  });
  const advisorHostRow = { id: 99, fqdn: 'advisor.internal', internalRole: 'advisor', status: 'active', engines: 'claude' };
  // `stored` is what the API finds in MySQL at boot. `hello` connects the daemon to this process.
  const fixture = (hostOverrides: Record<string, unknown>, stored: Record<string, unknown>[]) => {
    const host = makeHost({ status: 'active', engines: 'claude', ...hostOverrides });
    const db = makeDb([
      [agentsDocuments, [agentsRow(4, 'Canonical CLAUDE body\n', ENGINE_CLAUDE)]],
      [versions, [messagingOn]],
      [hosts, [advisorHostRow, host as unknown as Record<string, unknown>]],
      [hostDaemons, [daemonRow(99, '1.1.10'), ...stored]],
    ]);
    const daemon = new HostDaemonService({ db } as never);
    return {
      retrieve: () => makeService(db).retrieve(null, host, ENGINE_CLAUDE),
      hello: (version: string) => daemon.connect(7, { instance_id: 'i', username: 'root', version, engines: ['claude'], error: null }),
      disconnect: (generation: string) => daemon.disconnect(7, generation),
    };
  };
  const serve = (hostOverrides: Record<string, unknown>, stored: Record<string, unknown>[]) => fixture(hostOverrides, stored).retrieve();

  it('serves the block when the installed cxx and the executing daemon both carry the tools', async () => {
    const f = fixture({ claudeWrapperVersion: '1.1.10' }, [daemonRow(7, null)]);
    await f.hello('1.1.9');
    const out = await f.retrieve();
    expect(out['content']).toContain('## Fleet Advisor');
    expect(out['sections']).toMatchObject({ advisor: { present: true, reason: 'ok' } });
  });

  it('withholds it while the daemon that spawns sessions runs an older private cxx', async () => {
    const out = await serve({ claudeWrapperVersion: '1.1.8' }, [daemonRow(7, '0.9.83')]);
    expect(out['content']).not.toContain('advisor_ask');
    expect(out['sections']).toMatchObject({ advisor: { present: false, reason: 'advisor_wrapper_outdated' } });
    const f = fixture({ claudeWrapperVersion: '1.1.10' }, [daemonRow(7, null)]);
    const { generation } = await f.hello('1.1.8');
    const lagging = await f.retrieve();
    expect(lagging['content']).not.toContain('advisor_ask');
    expect(lagging['sections']).toMatchObject({ advisor: { present: false, reason: 'advisor_daemon_outdated' } });
    // A dropped connection does not make the private copy any newer.
    await f.disconnect(generation);
    expect((await f.retrieve())['sha256']).toBe(lagging['sha256']);
  });

  it('serves the same document before and after the daemon reconnects to a restarted API', async () => {
    // Feedback 50cceee9: connects are memory-only, so MySQL keeps a runtime from long ago.
    // Every deploy judged the host by that version until its daemon was back.
    const f = fixture({ claudeWrapperVersion: '1.1.25' }, [daemonRow(7, '0.9.83')]);
    const booted = await f.retrieve();
    expect(booted['sections']).toMatchObject({ advisor: { present: true, reason: 'ok' } });
    const { generation } = await f.hello('1.1.25');
    expect((await f.retrieve())['sha256']).toBe(booted['sha256']);
    await f.disconnect(generation);
    expect((await f.retrieve())['sha256']).toBe(booted['sha256']);
  });

  it('ignores a daemon that is switched off and reads the version any engine reported', async () => {
    // One cxx binary serves every engine, so a peer column is a valid report.
    const out = await serve({ wrapperVersion: '1.1.9' }, [daemonRow(7, '0.9.83', false)]);
    expect(out['sections']).toMatchObject({ advisor: { present: true, reason: 'ok' } });
  });

  it('withholds it from a host that never reported a cxx version', async () => {
    const out = await serve({}, []);
    expect(out['sections']).toMatchObject({ advisor: { present: false, reason: 'advisor_wrapper_outdated' } });
  });
});

describe('HostAgentsService config surfaces', () => {
  const codexConfig = configRow(1, ENGINE_CODEX, { model: 'gpt-5.6-terra' });

  it('does not serve Codex settings through the full Claude config endpoint', async () => {
    const db = makeDb([[clientConfigDocuments, [codexConfig]]]);

    const out = await makeService(db).retrieveConfig(null, makeHost(), ENGINE_CLAUDE);

    expect(out).toEqual({ status: 'missing' });
    expect(logDetails(db, 'config.retrieve')).toEqual([]);
  });

  it('serves and deduplicates the selected engine full config when both exist', async () => {
    const db = makeDb([[clientConfigDocuments, [
      configRow(2, ENGINE_CLAUDE, { model: 'claude-opus-5' }),
      codexConfig,
    ]]]);
    const service = makeService(db);

    const out = await service.retrieveConfig(null, makeHost(), ENGINE_CLAUDE);
    expect(out['status']).toBe('updated');
    expect(out['version_id']).toBe(2);
    expect(JSON.parse(String(out['content']))).toMatchObject({ model: 'claude-opus-5' });
    expect(String(out['content'])).not.toContain('gpt-5.6-terra');
    const unchanged = await service.retrieveConfig(String(out['sha256']), makeHost(), ENGINE_CLAUDE);
    expect(unchanged['status']).toBe('unchanged');
    expect(unchanged).not.toHaveProperty('content');
  });

  it('never borrows the codex model for the Claude settings partial', async () => {
    const db = makeDb([[clientConfigDocuments, [codexConfig]]]);

    const out = await makeService(db).retrieveClaudeSettings(makeHost());

    const partial = out['partial'] as Record<string, unknown>;
    const ownedPaths = out['owned_paths'] as string[];
    expect(out['status']).toBe('updated');
    expect(JSON.stringify(partial)).not.toContain('gpt-5.6-terra');
    expect(partial).not.toHaveProperty('model');
    expect(ownedPaths).not.toContain('model');
    // Rendered from an EMPTY base, so the managed clx block still lands.
    expect(ownedPaths).toContain('mcpServers.clx');
    expect(clxAuthHeader(partial)).toBe(`Bearer ${PLAIN_KEY}`);
    expect(logDetails(db, 'claude_settings.retrieve')).toHaveLength(0);
  });

  it('projects default-on Claude voice on compatible clients', async () => {
    const db = makeDb([[clientConfigDocuments, []]]);
    const out = await makeService(db).retrieveClaudeSettings({ ...makeHost(), claudeClientVersion: '2.1.100' });
    expect(out['partial']).toMatchObject({ voice: { enabled: true } });
    expect(out['owned_paths']).toContain('voice.enabled');
  });

  it('uses the claude client_config when one exists', async () => {
    const db = makeDb([[clientConfigDocuments, [configRow(2, ENGINE_CLAUDE, { model: 'claude-opus-5' }), codexConfig]]]);

    const out = await makeService(db).retrieveClaudeSettings(makeHost());

    expect(out['partial']).toMatchObject({ model: 'claude-opus-5' });
    expect(out['owned_paths']).toContain('model');
  });

  it('reports missing config when no client_config row exists', async () => {
    const db = makeDb([[clientConfigDocuments, []]]);

    const out = await makeService(db).retrieveConfig(null, makeHost());

    expect(out).toEqual({ status: 'missing' });
    expect(logDetails(db, 'config.retrieve')).toEqual([]);
  });
});

describe('HostAgentsService api key resolution', () => {
  const codexConfig = configRow(1, ENGINE_CODEX, { model: 'gpt-5.6-terra' });

  it('treats a 64-char api_key equal to its hash as absent', async () => {
    const host = makeHost({ apiKey: LEGACY_HASHED_KEY, apiKeyHash: LEGACY_HASHED_KEY });
    const db = makeDb([[clientConfigDocuments, [codexConfig]]]);
    const service = makeService(db);

    const config = await service.retrieveConfig(null, host);
    expect(config['content']).toBe(codexConfig['body']);
    expect(config['sha256']).toBe(codexConfig['sha256']);

    const settings = await service.retrieveClaudeSettings(host);
    expect(settings).toEqual({ status: 'missing', owned_paths: [], partial: {} });
  });

  it('resolves the keyring-encrypted key', async () => {
    const keyring = Keyring.fromEnv({
      ENCRYPTION_ACTIVE_KEY: randomBytes(32).toString('base64'),
    } as unknown as Env);
    const host = makeHost({
      apiKey: LEGACY_HASHED_KEY,
      apiKeyHash: LEGACY_HASHED_KEY,
      apiKeyEnc: encrypt('keyring-key', keyring),
    });
    const db = makeDb([[clientConfigDocuments, [codexConfig]]]);

    const out = await makeService(db, { keyring }).retrieveConfig(null, host);

    expect(bearerFrom(String(out['content']))).toBe('keyring-key');
  });

  it('leaves the config unrendered without a public base url', async () => {
    const db = makeDb([[clientConfigDocuments, [codexConfig]]]);

    const out = await makeService(db, { publicBaseUrl: null }).retrieveConfig(null, makeHost());

    expect(out['content']).toBe(codexConfig['body']);
  });
});

describe('HostAgentsService managed MCP token', () => {
  const codexConfig = configRow(1, ENGINE_CODEX, { model: 'gpt-5.6-terra' });

  it('bakes the api key and issues no session token for a secure host', async () => {
    const db = makeDb([[clientConfigDocuments, [codexConfig]]]);

    const out = await makeService(db).retrieveConfig(null, makeHost({ secure: 1 }));

    expect(bearerFrom(String(out['content']))).toBe(PLAIN_KEY);
    expect(issuedTokenHashes(db)).toEqual([]);
  });

  it.each([null, new Date(Date.now() - 1000)])('issues no token while the window of an insecure host is closed (%s)', async (until) => {
    const db = makeDb([[clientConfigDocuments, [codexConfig]]]);
    const host = makeHost({ secure: 0, insecureEnabledUntil: until });
    const service = makeService(db);

    const config = await service.retrieveConfig(null, host);
    expect(String(config['content'])).toContain('gpt-5.6-terra');
    expect(String(config['content'])).not.toContain('Bearer');
    const settings = await service.retrieveClaudeSettings(host);
    expect(JSON.stringify(settings['partial'])).not.toContain('Bearer');
    expect(JSON.stringify([config, settings])).not.toContain(PLAIN_KEY);
    expect(issuedTokenHashes(db)).toEqual([]);
  });

  it('issues a session token for an insecure host on both surfaces', async () => {
    const host = storedRow(hosts, makeHost({ secure: 0, insecureEnabledUntil: new Date(Date.now() + 60_000) }));
    const db = makeDb([[hosts, [host]], [clientConfigDocuments, [codexConfig]]]);
    const service = makeService(db);

    const config = await service.retrieveConfig(null, host);
    const token = bearerFrom(String(config['content']));
    expect(token).not.toBe(PLAIN_KEY);
    expect(issuedTokenHashes(db)).toEqual([sha(token)]);

    const settings = await service.retrieveClaudeSettings(host);
    const claudeToken = clxAuthHeader(settings['partial'] as Record<string, unknown>).replace('Bearer ', '');
    expect(claudeToken).not.toBe(PLAIN_KEY);
    expect(issuedTokenHashes(db)).toEqual([sha(token), sha(claudeToken)]);
  });

  it('points the managed server at a single-slash /mcp url', async () => {
    const db = makeDb([[clientConfigDocuments, []]]);

    const out = await makeService(db).retrieveClaudeSettings(makeHost());
    const servers = (out['partial'] as Record<string, unknown>)['mcpServers'] as Record<string, { url?: string }>;

    expect(servers['clx']?.url).toBe('https://api.example/mcp');
  });
});

/**
 * The Secrets guidance gate. `resolveManagedFeatureContext` runs on every host
 * bootstrap, so two things matter beyond "does the text appear": the served
 * digest has to cover the augmented body (or hosts are told `unchanged` and
 * never write the block), and a failing secrets read has to degrade to a missing
 * section rather than a 500 on every sync in the fleet.
 */
describe('HostAgentsService secrets guidance', () => {
  const body = 'Canonical AGENTS body\n';
  const rowsFor = (
    versionRows: Array<Record<string, unknown>>,
    secretRows: Array<Record<string, unknown>>,
    engine: string = ENGINE_CODEX,
  ): Array<[unknown, Record<string, unknown>[]]> => [
    [agentsDocuments, [agentsRow(4, body, engine)]],
    [clientConfigDocuments, [configRow(1, engine, { orchestrator_mcp_enabled: true })]],
    [versions, versionRows],
    [secrets, secretRows],
  ];

  const liveSecret = {
    id: 1,
    slug: 'gh-pat',
    name: 'GitHub PAT',
    description: null,
    valueEnc: 'sbox:v1:kid=legacy:aaaa',
    engine: null,
    tags: null,
    tagsText: null,
    createdAt: '2026-07-01T09:00:00Z',
    updatedAt: '2026-07-01T09:00:00Z',
    lastRotatedAt: null,
    deletedAt: null,
  };
  const ON = { name: 'secrets_module_enabled', version: '1' };

  it('serves the block and covers it with the served digest', async () => {
    const db = makeDb(rowsFor([ON], [liveSecret]));
    const out = await makeService(db).retrieve(null, makeHost());
    const served = String(out['content']);

    expect(served).toContain('## Secrets');
    expect(served).toContain('secret_list');
    // The digest must be of the augmented body, not the canonical one, or a
    // host holding the canonical sha would be told `unchanged` forever.
    expect(out['sha256']).toBe(sha(served));
    expect(out['sha256']).not.toBe(out['base_sha256']);
    expect(out['size_bytes']).toBe(Buffer.byteLength(served, 'utf8'));
    expect(out['sections']).toMatchObject({ secrets: { present: true, reason: 'ok', count: 1 } });
  });

  it('serves the identical block to Claude', async () => {
    const db = makeDb(rowsFor([ON], [liveSecret], ENGINE_CLAUDE));
    const out = await makeService(db).retrieve(null, makeHost(), ENGINE_CLAUDE);

    expect(out['content']).toContain('## Secrets');
    expect(out['sections']).toMatchObject({ secrets: { present: true, reason: 'ok', count: 1 } });
  });

  it('serves the block for an empty enabled store so an agent can create the first secret', async () => {
    const db = makeDb(rowsFor([ON], []));
    const out = await makeService(db).retrieve(null, makeHost());

    expect(out['content']).toContain('secret_store');
    expect(out['sections']).toMatchObject({ secrets: { present: true, reason: 'ok', count: 0 } });
  });

  it.each([
    ['the flag row is absent entirely', [] as Array<Record<string, unknown>>, [liveSecret], 'secrets_disabled'],
    ['the flag is off', [{ name: 'secrets_module_enabled', version: '0' }], [liveSecret], 'secrets_disabled'],
  ])('withholds the block when %s', async (_label, versionRows, secretRows, reason) => {
    const db = makeDb(rowsFor(versionRows, secretRows));
    const out = await makeService(db).retrieve(null, makeHost());

    expect(String(out['content'])).not.toContain('## Secrets');
    expect(String(out['content'])).not.toContain('secret_get');
    expect(out['sections']).toMatchObject({ secrets: { present: false, reason } });
  });

  it('withholds the block when MCP itself is off, since the tools are unreachable', async () => {
    const db = makeDb([
      [agentsDocuments, [agentsRow(4, body)]],
      [clientConfigDocuments, [configRow(1, ENGINE_CODEX, { orchestrator_mcp_enabled: false })]],
      [versions, [ON]],
      [secrets, [liveSecret]],
    ]);
    const out = await makeService(db).retrieve(null, makeHost());
    expect(out['sections']).toMatchObject({ secrets: { present: false, reason: 'mcp_disabled' } });
  });

  it('still serves the document when the secrets cannot be read', async () => {
    // One failing store must not 500 every host's bootstrap over a guidance paragraph.
    const read = vi.spyOn(SecretsService.prototype, 'availableCount').mockRejectedValue(new Error('unavailable'));
    try {
      const out = await makeService(makeDb(rowsFor([ON], [liveSecret]))).retrieve(null, makeHost());
      expect(out['status']).toBe('updated');
      expect(String(out['content'])).toContain('Canonical AGENTS body');
      expect(out['sections']).toMatchObject({
        secrets: { present: false, reason: 'service_unavailable' },
      });
    } finally {
      read.mockRestore();
    }
  });
});

describe('HostAgentsService generation mode', () => {
  const MODE = (mode: string) => ({ name: AGENTS_GENERATION_MODE_KEY, version: mode });
  const MCP_ON = { orchestrator_mcp_enabled: true };

  function builderRow(id: number, customInstructions: string): Record<string, unknown> {
    const composition = { ...defaultAgentPolicyComposition(), custom_instructions: customInstructions };
    return { ...agentsRow(id, renderAgentPolicyBase(composition).content), builderState: composition };
  }

  function rowsWith(doc: Record<string, unknown>[], settings: Record<string, unknown>[]): Array<[unknown, Record<string, unknown>[]]> {
    return [
      [agentsDocuments, doc],
      [clientConfigDocuments, [configRow(1, ENGINE_CODEX, MCP_ON)]],
      [versions, settings],
    ];
  }

  it('serves the composed modules by default', async () => {
    const db = makeDb(rowsWith([builderRow(4, 'house rules')], []));

    const out = await makeService(db).retrieve(null, makeHost());

    expect(String(out['content'])).toContain('## Operating Contract (FAST)');
    expect(String(out['content'])).toContain('house rules');
  });

  // The whole point of the switch: hosts keep the fleet rules and the live
  // capability guidance, and lose only what the builder generated.
  it('drops the generated modules at off but keeps policy, custom instructions, and features', async () => {
    const db = makeDb(rowsWith([builderRow(4, 'house rules')], [MODE('off')]));

    const out = await makeService(db).retrieve(null, makeHost({ browserAccess: 1 }));
    const content = String(out['content']);

    expect(content).not.toContain('## Operating Contract (FAST)');
    expect(content).not.toContain('## The Fast Loop');
    expect(content).toContain('# Fleet Agent Policy');
    expect(content).toContain('## Hard Stop Lines');
    expect(content).toContain('## Custom Instructions\n\nhouse rules');
    expect(content).toContain('## Skills');
    expect(content).toContain('## Memory');
    expect(out['sections']).toMatchObject({ skills: { present: true }, memories: { present: true } });
  });

  it('leaves a hand-written document alone at off, because none of it was generated', async () => {
    const body = 'Hand-written fleet doc\n';
    const db = makeDb(rowsWith([agentsRow(4, body)], [MODE('off')]));

    const out = await makeService(db).retrieve(null, makeHost());

    expect(String(out['content'])).toContain('Hand-written fleet doc');
  });

  it('serves a manual document byte-identically to the default mode', async () => {
    const body = 'Hand-written fleet doc\n';
    const managed = await makeService(makeDb(rowsWith([agentsRow(4, body)], []))).retrieve(null, makeHost());
    const manual = await makeService(makeDb(rowsWith([agentsRow(4, body)], [MODE('manual')]))).retrieve(null, makeHost());

    expect(manual['content']).toBe(managed['content']);
    expect(manual['sha256']).toBe(managed['sha256']);
    expect(manual['base_sha256']).toBe(managed['base_sha256']);
  });

  // The switch changes what a stored document contributes, not what a fleet
  // with no document at all bootstraps.
  it('still reports missing at off when nothing has ever been stored', async () => {
    const db = makeDb(rowsWith([], [MODE('off')]));

    expect(await makeService(db).retrieve(null, makeHost())).toMatchObject({ status: 'missing', memory_routing: { enabled: true } });
  });

  it('reports base_sha256 for the base it actually served, not the stored row', async () => {
    const row = builderRow(4, 'house rules');
    const db = makeDb(rowsWith([row], [MODE('off')]));

    const out = await makeService(db).retrieve(null, makeHost());

    expect(out['base_sha256']).not.toBe(row['sha256']);
    expect(out['base_sha256']).toBe(sha('## Custom Instructions\n\nhouse rules\n'));
  });

  // The dangerous direction. One unreadable settings row must not strip the
  // canonical base from every host in the fleet at once.
  it('serves the full document when the settings lookup fails', async () => {
    const read = vi.spyOn(SettingsService.prototype, 'getRaw').mockRejectedValue(new Error('unavailable'));
    try {
      const db = makeDb(rowsWith([builderRow(4, 'house rules')], [MODE('off')]));
      const out = await makeService(db).retrieve(null, makeHost());
      expect(String(out['content'])).toContain('## Operating Contract (FAST)');
    } finally {
      read.mockRestore();
    }
  });

  it('renders the admin preview at the fleet mode, so it matches what the host gets', async () => {
    const db = makeDb(rowsWith([builderRow(4, 'house rules')], [MODE('off')]));
    const service = makeService(db);

    const served = await service.renderCurrent(makeHost());

    expect(String(served['content'])).not.toContain('## Operating Contract (FAST)');
    expect(await service.generationMode()).toBe('off');
  });
});

describe('HostAgentsService per-host instructions', () => {
  const EXTRA = 'Only deploy from the release branch.\nNever touch /srv/legacy.';

  for (const engine of [ENGINE_CODEX, ENGINE_CLAUDE, ENGINE_GROK]) {
    it(`${engine}: appends the host's instructions last and changes only the served digest`, async () => {
      const body = `Fleet ${engine} rules\n`;
      const db = makeDb([
        [agentsDocuments, [agentsRow(4, body, engine)]],
        [clientConfigDocuments, [configRow(1, engine, { orchestrator_mcp_enabled: true })]],
      ]);
      const service = makeService(db);
      const plain = makeHost({ engines: engine, status: 'active' });
      const before = await service.retrieve(null, plain, engine);
      const withExtra = await service.retrieve(null, makeHost({ engines: engine, status: 'active', agentsExtra: EXTRA }), engine);

      const served = String(withExtra['content']);
      const heading = '## Host-specific instructions (host.example)';
      expect(served.startsWith(String(before['content']).trimEnd())).toBe(true);
      expect(served.endsWith(`\n\n${heading}\n\n${EXTRA}\n`)).toBe(true);
      expect(served.indexOf(heading)).toBeGreaterThan(served.lastIndexOf('<!-- cxx:managed-features:end -->'));
      expect(withExtra['sha256']).toBe(sha(served));
      expect(withExtra['sha256']).not.toBe(before['sha256']);
      expect(withExtra['size_bytes']).toBe(Buffer.byteLength(served, 'utf8'));
      expect(withExtra['host_instructions_sha256']).toBe(sha(EXTRA));
      // The canonical and managed layers are untouched.
      expect(withExtra['base_sha256']).toBe(before['base_sha256']);
      expect(withExtra['managed_sha256']).toBe(before['managed_sha256']);

      // A host whose on-disk file predates the edit is told to rewrite it...
      const stale = await service.retrieve(String(before['sha256']), makeHost({ engines: engine, status: 'active', agentsExtra: EXTRA }), engine);
      expect(stale['status']).toBe('updated');
      // ...and one that already has it is not.
      const current = await service.retrieve(String(withExtra['sha256']), makeHost({ engines: engine, status: 'active', agentsExtra: EXTRA }), engine);
      expect(current['status']).toBe('unchanged');
      expect(current).not.toHaveProperty('content');
    });
  }

  it('serves a byte-identical document without the host_instructions key when none are set', async () => {
    const body = 'Fleet rules\n';
    const seed = (): DbFake =>
      makeDb([
        [agentsDocuments, [agentsRow(4, body)]],
        [clientConfigDocuments, [configRow(1, ENGINE_CODEX, { orchestrator_mcp_enabled: true })]],
      ]);
    const absent = await makeService(seed()).retrieve(null, makeHost({ status: 'active' }));
    for (const agentsExtra of [null, '', '   \n']) {
      const out = await makeService(seed()).retrieve(null, makeHost({ status: 'active', agentsExtra }));
      expect(out).toEqual(absent);
      expect(out).not.toHaveProperty('host_instructions_sha256');
    }
  });

  it('includes the instructions in the current and draft admin previews', async () => {
    const db = makeDb([
      [agentsDocuments, [agentsRow(4, 'Fleet rules\n')]],
      [clientConfigDocuments, [configRow(1, ENGINE_CODEX, { orchestrator_mcp_enabled: true })]],
    ]);
    const service = makeService(db);
    const host = makeHost({ status: 'active', agentsExtra: EXTRA });
    const current = await service.renderCurrent(host);
    const served = await service.retrieve(null, host);
    expect(current['content']).toBe(served['content']);
    expect(current['sha256']).toBe(served['sha256']);
    const draft = await service.renderDraft(host, 'Draft rules\n');
    expect(String(draft['content'])).toContain('Draft rules');
    expect(String(draft['content']).endsWith(`## Host-specific instructions (host.example)\n\n${EXTRA}\n`)).toBe(true);
    expect(draft['sha256']).toBe(sha(String(draft['content'])));
    expect(draft['host_instructions_sha256']).toBe(sha(EXTRA));
  });
});

describe('HostAgentsService.retrieveChild (native-child document, card #8)', () => {
  const messagingOn = { name: 'agent_messaging_enabled', version: '1' };
  const EXTRA = 'Run heavy builds through the load guard.';

  it.each([ENGINE_CODEX, ENGINE_CLAUDE, ENGINE_GROK, ENGINE_KIMI])('%s: serves the short document with the host text and the digest protocol', async (engine) => {
    const db = makeDb([
      [agentsDocuments, [agentsRow(4, `Fleet ${engine} rules\n`, engine)]],
      [versions, [messagingOn]],
    ]);
    const service = makeService(db);
    const host = makeHost({ engines: engine, status: 'active', agentsExtra: EXTRA });
    const main = await service.retrieve(null, host, engine);
    const out = await service.retrieveChild(null, host, engine);

    const served = String(out['content']);
    expect(out['status']).toBe('updated');
    expect(out['sha256']).toBe(sha(served));
    expect(out['size_bytes']).toBe(Buffer.byteLength(served, 'utf8'));
    expect(served).toContain('## Native subagent');
    expect(served).toContain('It reads `agent_self` and follows its brief.');
    expect(served).toContain('## Instruction Precedence and Safety Floor');
    expect(served.trimEnd().endsWith(EXTRA)).toBe(true);
    expect(served).not.toContain('## Agent Messaging');
    expect(served).not.toContain(`Fleet ${engine} rules`);
    expect(Buffer.byteLength(served, 'utf8')).toBeLessThan(Number(main['size_bytes']));

    const unchanged = await service.retrieveChild(String(out['sha256']), host, engine);
    expect(unchanged['status']).toBe('unchanged');
    expect(unchanged).not.toHaveProperty('content');
  });

  it('is missing without a served document and not applicable without work lanes', async () => {
    const host = makeHost({ status: 'active' });
    expect(await makeService(makeDb([[agentsDocuments, []], [versions, [messagingOn]]])).retrieveChild(null, host)).toEqual({ status: 'missing' });
    expect(await makeService(makeDb([[agentsDocuments, [agentsRow(4, 'Canonical AGENTS body\n')]]])).retrieveChild(null, host)).toEqual({ status: 'not_applicable' });
  });
});
