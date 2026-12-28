/** What Iris Chat reads of the fleet's knowledge, through the console's own services. */
import type { RouteContext } from '../../routes/index.js';
import { ForbiddenError } from '../../http/errors.js';
import { HostProjectsService } from '../host-projects.js';
import { ProjectChangelogService } from '../project-changelog.js';
import { ProjectsService } from '../projects.js';
import { SettingsService } from '../settings.js';
import { SharedMemoriesService } from '../shared-memories.js';
import { HostSkillsService } from '../host-skills.js';
import { SkillsService } from '../skills.js';

const RECENT = 15;

export class ChatKnowledge {
  private readonly memories;
  private readonly projects;
  private readonly contents;
  private readonly changelog;
  private readonly skills;
  private readonly manifests;
  private readonly settings;
  constructor(ctx: RouteContext) {
    this.memories = new SharedMemoriesService(ctx.db);
    this.projects = new ProjectsService(ctx.db);
    this.contents = new HostProjectsService(ctx.db, { presenceFreshSeconds: ctx.env.AGENT_PORTAL_HEARTBEAT_FRESH_SECONDS });
    this.changelog = new ProjectChangelogService(ctx.db);
    this.skills = new SkillsService(ctx.db);
    this.manifests = new HostSkillsService(ctx.db);
    this.settings = new SettingsService(ctx.db);
  }

  search(query: string): Promise<unknown> {
    return this.memories.search({ query, limit: 12 });
  }
  read(slug: string, offset: number): Promise<unknown> {
    return this.memories.read({ slug, offset });
  }
  async exists(slug: string): Promise<{ title: string | null } | null> {
    const found = (await this.memories.read({ slug, max_chars: 1 })) as { memory: { title?: string | null } | null };
    return found.memory ? { title: found.memory.title ?? null } : null;
  }
  /** Adds to a document, or begins it. */
  async append(slug: string, title: string, content: string): Promise<void> {
    const known = await this.exists(slug);
    await this.memories.append({ slug, content, ...(known ? {} : { title }) });
  }

  private async projectsOn(): Promise<void> {
    if (!(await this.settings.getFlag('projects_module_enabled', false))) throw new ForbiddenError('Projects are switched off');
  }
  async listProjects(): Promise<unknown> {
    await this.projectsOn();
    return (await this.contents.listProjects({})).projects;
  }
  async project(slug: string, item: { memory?: string; note?: number; file?: string; offset: number }): Promise<unknown> {
    await this.projectsOn();
    if (item.memory) return this.contents.getMemory(slug, item.memory);
    if (item.file) return this.contents.readFile(slug, { storedName: item.file, offset: item.offset });
    const all = ((await this.contents.listNotes(slug)) as { notes: Array<{ id: number; header: string; body: string }> }).notes;
    if (item.note) return all.find((note) => note.id === item.note) ?? { status: 'missing' };
    const notes = all.map(({ id, header, body }) => ({ id, header, beginning: body.slice(0, 200) }));
    const [{ project }, memories, files, changelog] = await Promise.all([
      this.projects.summary(slug),
      this.contents.listMemories(slug, { limit: 50 }),
      this.contents.listFileSummaries(slug),
      this.changes(slug, ''),
    ]);
    return { about: project.about, counts: project.counts, archived_at: project.archived_at, notes, memories, files, recent_changes: changelog };
  }
  async searchProject(slug: string, query: string): Promise<unknown> {
    await this.projectsOn();
    const [memories, changes] = await Promise.all([this.contents.searchMemories(slug, { query, limit: RECENT }), this.changes(slug, query)]);
    return { memories, changelog: changes };
  }
  private async changes(slug: string, query: string): Promise<unknown> {
    if (!(await this.changelog.getEnabled())) return [];
    return (await this.changelog.search({ slug, query, limit: RECENT })).entries;
  }

  async listSkills(): Promise<unknown> {
    return (await this.skills.list()).map(({ slug, description }) => ({ slug, description }));
  }
  skill(slug: string): Promise<unknown> {
    return this.manifests.retrieve(slug, null);
  }
}
