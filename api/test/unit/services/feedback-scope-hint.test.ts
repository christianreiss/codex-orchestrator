import { describe, expect, it } from 'vitest';
import { feedbackScopeHint } from '../../../src/services/feedback/scope-hint.js';

// Operator decision 2026-12-04: orchestrator feedback is only for the orchestrator.
// The hint is advisory: it never rejects, and in-scope drafts get none.
describe('feedback scope hint', () => {
  it.each([
    [{ title: 'BrowserOS tab list hangs', component: 'browser' }, 'BrowserOS'],
    [{ title: 'Snapshot refs go stale', component: 'browseros' }, 'BrowserOS'],
    [{ title: 'Upstream CLI drops the session on resize', component: 'terminal' }, 'an upstream tool'],
    [{ title: 'Local hook blocks every Write', component: 'hooks' }, 'local hooks'],
    [{ title: 'Crashes on start', component: 'upstream' }, 'an upstream tool'],
    [{ title: 'Model picker misses a model', component: 'Claude Code CLI' }, 'an upstream CLI'],
    [{ title: 'Board columns wrong', component: 'project: kanban' }, 'another project'],
    [{ title: 'Steps out of date in skill://deploy-crane', component: 'docs' }, 'the Skill deploy-crane'],
    [{ title: 'Wrong host name', component: 'sipit skill' }, 'the Skill sipit'],
  ])('flags %j', (draft, reason) => {
    const hint = feedbackScopeHint(draft);
    expect(hint).toContain(`may concern ${reason}`);
    expect(hint).toContain('project_feedback_create');
    expect(hint).toContain('Nothing was rejected');
  });

  it.each([
    { title: 'Upstream source fallback sends twice', component: 'gateway' },
    { title: 'clx fails to install the Claude CLI pin', component: 'clx' },
    { title: 'cdx sync loses MCP tables', component: 'cdx' },
    { title: 'Served guidance omits the Skills pointer', component: 'managed-agents' },
    { title: 'skill://fleet-reflect pushes duplicate reports', component: 'skills' },
    { title: 'skill://wake-cron misses the recovery limit', component: 'skills' },
    { title: 'agent_chat_read drops next_before', component: 'fleet MCP' },
    { title: 'Fallback misfires', component: 'upstream source' },
    { title: 'Cards vanish after move', component: 'project board' },
    { title: 'project_memory_upsert loses the key', component: 'projects' },
  ])('stays quiet for in-scope %j', (draft) => {
    expect(feedbackScopeHint(draft)).toBeNull();
  });

  it('is deterministic, so a replayed submit returns the same hint', () => {
    const draft = { title: 'BrowserOS crash', component: 'other' };
    expect(feedbackScopeHint(draft)).toBe(feedbackScopeHint({ ...draft }));
  });
});
