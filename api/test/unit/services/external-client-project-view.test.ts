import { describe, expect, it } from 'vitest';
import { normalizeWorkspace, repositoryKeyForRemote } from '../../../src/services/agent-messaging/workspace.js';
import { projectRepositoryKey } from '../../../src/services/external-clients/index.js';
import { ExternalBridge } from '../../../src/services/external-clients/bridge.js';
import { externalErrorCode } from '../../../src/routes/external/index.js';
import type { Database } from '../../../src/db/client.js';
import type { ExternalClient } from '../../../src/db/schema.js';
import type { Env } from '../../../src/env.js';
import type { Keyring } from '../../../src/security/keyring.js';

/**
 * External-client project view (docs/external-clients.md → Project view): the
 * admin gives a Git remote, the server keeps only the repository key agent
 * workspaces carry, and `agents?scope=project` needs it.
 */
describe('external client project view', () => {
  const workspaceKey = (origin: string) =>
    normalizeWorkspace({ cwd: '/repo', git_status: 'repository', git_root: '/repo', git_common_dir: '/repo/.git', origin_url: origin })!
      .repository_key;

  it('derives the same key an agent workspace carries, for every spelling of the remote', () => {
    const expected = workspaceKey('ssh://git@git.example.org:2222/team/tower.git');
    expect(expected).toMatch(/^[a-f0-9]{64}$/);
    for (const remote of [
      'ssh://git@git.example.org:2222/team/tower.git',
      'ssh://git@git.example.org:2222/team/tower',
    ]) {
      expect(projectRepositoryKey(remote)).toBe(expected);
      expect(repositoryKeyForRemote(remote)).toBe(expected);
    }
    expect(projectRepositoryKey('git@example.org:team/repo.git')).toBe(workspaceKey('https://example.org/team/repo.git'));
    expect(projectRepositoryKey('git@example.org:team/other.git')).not.toBe(workspaceKey('git@example.org:team/repo.git'));
  });

  it('treats an empty value as no view and refuses local or non-string remotes', () => {
    expect(projectRepositoryKey(undefined)).toBeNull();
    expect(projectRepositoryKey(null)).toBeNull();
    expect(projectRepositoryKey('  ')).toBeNull();
    for (const local of ['/srv/repo', 'file:///srv/repo', '../repo'])
      expect(() => projectRepositoryKey(local)).toThrow(/network Git remote/);
    expect(() => projectRepositoryKey(42)).toThrow(/must be a string/);
  });

  it('refuses scope=project without a project view before touching the bus', async () => {
    const bridge = new ExternalBridge({} as Database, {} as Env, {} as Keyring);
    const client = { id: 'c1', projectRepositoryKey: null } as unknown as ExternalClient;
    await expect(bridge.agents(client, { scope: 'project' })).rejects.toMatchObject({
      status: 403,
      code: 'scope_not_granted',
    });
  });
});

describe('external error codes', () => {
  it('passes scope_not_granted through, as docs/external-clients.md promises', () => {
    expect(externalErrorCode(403, 'scope_not_granted')).toBe('scope_not_granted');
    expect(externalErrorCode(403, 'client_disabled')).toBe('client_disabled');
  });

  it('reports any other refusal as call_forbidden and maps the rest', () => {
    expect(externalErrorCode(403, 'agent_messaging_send_forbidden')).toBe('call_forbidden');
    expect(externalErrorCode(404, 'agent_messaging_message_not_found')).toBe('message_not_found');
  });
});
