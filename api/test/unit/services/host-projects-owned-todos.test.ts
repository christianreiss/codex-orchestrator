import { describe, expect, it, vi } from 'vitest';
import * as schema from '../../../src/db/schema.js';
import { HostProjectsService } from '../../../src/services/host-projects.js';
import { wsPublisher } from '../../../src/ws/publisher.js';
import { memoryOwner } from '../../helpers/memory-owner.js';

function fixture(failAudit = false) {
  const now = new Date().toISOString();
  const project = (id: number, slug: string) => ({ id, slug, aboutJson: {}, rosterMarkdown: '',
    latestEventSeq: 0, recentEvents: [], archivedAt: null, createdAt: now, updatedAt: now });
  const memory = memoryOwner({ coordProjects: [project(1, 'audit-todos'), project(2, 'other')] });
  const insert = memory.fake.insert.bind(memory.fake);
  memory.fake.insert = (table) => {
    if (failAudit && table === schema.logs) throw new Error('audit persistence failed');
    return insert(table);
  };
  return { ...memory, service: new HostProjectsService(memory.db), commits: () => Number(memory.state.revision().sequence) };
}

describe('host todo facade under the exclusive owner', () => {
  it('creates, updates, completes and reopens todos with one audit per command', async () => {
    const h = fixture();
    try {
      const host = { id: 7 } as schema.Host;
      const created = await h.service.createTodo('audit-todos', { title: 'probe' }, host) as { todo: { id: number } };
      const id = created.todo.id;
      await h.service.updateTodo('audit-todos', id, { title: 'updated' }, host);
      await h.service.setTodoDone('audit-todos', id, true, host);
      await h.service.setTodoDone('audit-todos', id, false, host);
      expect(h.commits()).toBe(4);
      expect((h.fake.tables.get(schema.logs) ?? []).map(row => row.action)).toEqual([
        'project.todo.create', 'project.todo.update', 'project.todo.done', 'project.todo.done',
      ]);
      const { todos } = await h.service.projectDetail('audit-todos');
      expect(todos).toMatchObject([{ id, title: 'updated', done: false }]);
    } finally { h.close(); }
  });

  it('rejects a todo without a title and names the field', async () => {
    const h = fixture();
    try {
      const host = { id: 7 } as schema.Host;
      for (const call of [
        h.service.createTodo('audit-todos', { detail: 'd' }, host),
        h.service.updateTodo('audit-todos', 1, { title: '  ' }, host),
      ]) await expect(call).rejects.toMatchObject({ status: 422, extra: { errors: { title: ['title is required'] } } });
      expect(h.commits()).toBe(0);
    } finally { h.close(); }
  });

  it('reports todo_not_found for a todo of another project', async () => {
    const h = fixture();
    try {
      const host = { id: 7 } as schema.Host;
      const { todo: { id } } = await h.service.createTodo('audit-todos', { title: 'probe' }, host) as { todo: { id: number } };
      for (const call of [
        h.service.updateTodo('other', id, { title: 'stolen' }, host),
        h.service.setTodoDone('other', id, true, host),
      ]) await expect(call).rejects.toMatchObject({ status: 404, code: 'todo_not_found' });
      expect((await h.service.projectDetail('audit-todos')).todos).toMatchObject([{ id, title: 'probe', done: false }]);
    } finally { h.close(); }
  });

  it('does not commit a card or publish success when its audit fails', async () => {
    const h = fixture(true), publish = vi.spyOn(wsPublisher, 'publish');
    try {
      await expect(h.service.createTodo('audit-todos', { title: 'probe' }, { id: 7 } as schema.Host))
        .rejects.toThrow('audit persistence failed');
      expect(h.commits()).toBe(0);
      expect(h.state.snapshot().table('coordProjectCards').all()).toEqual([]);
      expect(publish).not.toHaveBeenCalled();
    } finally { publish.mockRestore(); h.close(); }
  });
});
