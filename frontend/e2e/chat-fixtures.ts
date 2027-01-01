/**
 * Iris Chat behind mocks, shaped like docs/chat.md "Console API". `chatFixture` gives the read-only defaults every
 * spec sees; `chatServer` is a small stateful server for the chat specs, with the live stream in the test's hand.
 */
import type { Page, Route } from "@playwright/test";
import { readFileSync } from "node:fs";
import type { Action, AgentRef, ChatDocument, ChatModule, ChatStatus, DocumentRef, FileRef, Preview, Conversation, ConversationDetail, Message, Part, Selection, ImportedConversation, Memory, MessageHit, Project, ProjectDetail, ProjectFile, Task } from "../src/lib/api/chat";

export const CHAT_ID = "11111111-1111-4111-8111-111111111111";
export const OTHER_ID = "22222222-2222-4222-8222-222222222222";

export const STATUS: ChatStatus = {
  enabled: true, available: true, reason: null,
  // Off here: admin-chat-fleet.spec.ts switches it on.
  fleet_admin: false,
  engines: [
    {
      engine: "claude", available: true, reason: null, images: true, documents: true, web_search: true,
      models: [
        { id: "claude-sonnet", label: "Sonnet 5.6", efforts: ["low", "medium", "high"], default_effort: "medium" },
        { id: "claude-opus", label: "Opus 5.6", efforts: ["low", "medium", "high"], default_effort: "high" },
      ],
    },
    { engine: "codex", available: true, reason: null, images: true, documents: false, web_search: true, models: [{ id: "gpt-terra", label: "GPT Terra", efforts: [], default_effort: null }] },
  ],
  default: { engine: "claude", model: "claude-sonnet", effort: "medium" },
  // Off here: the other specs look at the composer without it. admin-chat-voice.spec.ts switches it on.
  voice: { state: "off", bytes: 0, done: 0, error: null, voices: [] },
  limits: { text_chars: 100_000, files: 5, file_bytes: 10 * 1024 * 1024, accept: ["image/png", "image/jpeg", "image/gif", "image/webp", "application/pdf", "text/plain"] },
};

const ago = (days: number) => new Date(Date.now() - days * 86_400_000).toISOString();
export const conversation = (id: string, title: string, extra: Partial<Conversation> = {}): Conversation => ({
  id, title, selection: null, pinned: false, archived: false, created_at: ago(0), updated_at: ago(0), running: false, unread: false, waiting_for: [], project_id: null, temporary_until: null, fleet_admin: false, memory_off: false, ...extra,
});
export const userMessage = (id: string, parent: string | null, text: string, extra: Partial<Message> = {}): Message => ({
  id, parent_id: parent, role: "user", created_at: ago(0), status: "complete", parts: [{ type: "text", text }], files: [], selection: null, usage: null, error: null, source: null, siblings: [id], from: null, ...extra,
});
export const answerMessage = (id: string, parent: string, parts: Part[], extra: Partial<Message> = {}): Message => ({
  id, parent_id: parent, role: "assistant", created_at: ago(0), status: "complete", parts, files: [],
  selection: { engine: "claude", model: "claude-sonnet", effort: "medium" },
  usage: { input_tokens: 1234, output_tokens: 321, cache_read_tokens: 1000, cache_write_tokens: null }, error: null, source: "subscription", siblings: [id], from: null, ...extra,
});

export const ANSWER_TEXT = [
  "A **systemd timer** is the usual choice: it survives reboots and logs to the journal.",
  "",
  "## The unit",
  "",
  "```ini",
  "# /etc/systemd/system/backup.timer",
  "[Timer]",
  "OnCalendar=*-*-* 03:00",
  "Persistent=true",
  "```",
  "",
  "| Option | Meaning |",
  "| --- | --- |",
  "| `OnCalendar` | when it runs |",
  "| `Persistent` | catches up a missed run |",
  "",
  "1. Enable it with `systemctl enable --now backup.timer`.",
  "2. Check it with `systemctl list-timers`.",
  "",
  "A run takes $t = \\frac{s}{r}$ for size $s$ and rate $r$.",
  "",
  "<img src=\"https://tracker.example/pixel\">![a chart](https://tracker.example/chart.png)",
].join("\n");

export const fileRef = (id: string, name: string, kind: FileRef["kind"], size = 2048, type = "application/octet-stream"): FileRef => ({ id, name, media_type: type, size_bytes: size, kind });
export const FILES: Array<{ ref: FileRef; preview: Preview }> = [
  { ref: fileRef("chart", "traffic.png", "image", 48_000, "image/png"), preview: { type: "image" } },
  { ref: fileRef("sheet", "costs.xlsx", "table", 12_300), preview: { type: "table", sheets: [
    { name: "2025", rows: [["Month", "Cost"], ...Array.from({ length: 60 }, (_, i) => [`Month ${i + 1}`, String(100 + i)])], more: true },
    { name: "Notes", rows: [["Note"], ["Prices without tax"]], more: false },
  ] } },
  { ref: fileRef("report", "report.pdf", "pdf", 220_000, "application/pdf"), preview: { type: "pages", count: 12 } },
  { ref: fileRef("script", "cleanup.py", "text", 900, "text/plain"), preview: { type: "text", text: "import os\n\nfor name in os.listdir('.'):\n    print(name)\n", truncated: false } },
  { ref: fileRef("blob", "firmware.bin", "other", 4_200_000), preview: { type: "none" } },
];
export const documentOf = (id: string, kind: ChatDocument["kind"], title: string, contents: string[], extra: Partial<ChatDocument> = {}): ChatDocument => ({
  id, title, kind, language: kind === "code" ? "python" : null, version: contents.length, content: contents.at(-1)!, trusted: true,
  versions: contents.map((_, i) => ({ version: i + 1, by: i ? "user" : "assistant", created_at: ago(0) })), ...extra,
});
export const refOf = ({ id, title, kind, language, version }: ChatDocument): DocumentRef => ({ id, title, kind, language, version });

export const DETAIL: ConversationDetail = {
  documents: [],
  conversation: conversation(CHAT_ID, "Nightly backups with systemd"),
  messages: [
    userMessage("m1", null, "How do I run a backup every night on Linux?"),
    answerMessage("m2", "m1", [
      { type: "thinking", text: "The user wants a nightly job.\nA timer is better than cron here." },
      { type: "search", id: "s1", query: "systemd timer persistent", results: [{ url: "https://www.freedesktop.org/software/systemd/man/systemd.timer.html", title: "systemd.timer" }, { url: "https://wiki.archlinux.org/title/Systemd/Timers", title: "systemd/Timers" }] },
      { type: "text", text: ANSWER_TEXT },
    ]),
  ],
  run: null,
};

const LIST = [
  conversation(CHAT_ID, "Nightly backups with systemd"),
  conversation(OTHER_ID, "A letter to the landlord about the broken heating in the stairwell", { updated_at: ago(3) }),
  conversation("33333333-3333-4333-8333-333333333333", "Trip to Lisbon", { pinned: true, updated_at: ago(8) }),
];
export const MEMORIES = { memories: [
  { id: "mem-1", text: "Works with Linux and prefers short answers.", source: "user", created_at: ago(2) },
  { id: "mem-2", text: "Lives in Hamburg.", source: "chat", created_at: ago(1) },
] };
export const RECAPS = { recaps: [
  { conversation_id: OTHER_ID, title: "A letter to the landlord about the broken heating in the stairwell", project_id: null, gist: "Wrote to the landlord because the heating in the stairwell is broken.", points: ["The landlord has until 15 January 2027.", "Wants to reduce the rent if nothing happens."], updated_at: ago(3) },
  { conversation_id: "33333333-3333-4333-8333-333333333333", title: "Trip to Lisbon", project_id: null, gist: "Plans a week in Lisbon in May.", points: [], updated_at: ago(8) },
], next_cursor: null };
export const SETTINGS = { instructions: "Answer briefly.", memory_enabled: true, recaps_enabled: true, selection: null as Selection | null, time_zone: Intl.DateTimeFormat().resolvedOptions().timeZone as string | null };

export const PROJECT: Project = { id: "99999999-9999-4999-8999-999999999999", name: "Home server", conversations: 1, files: 1, created_at: ago(5), updated_at: ago(1), fleet: null, writable: true };
export const projectFile = (ref: FileRef, host: string | null = null): ProjectFile => ({ ...ref, updated_at: ago(0.1), host });
const PROJECT_DETAIL: ProjectDetail = { project: { ...PROJECT, instructions: "The server runs Debian.", instructions_version: "v1" }, files: [projectFile(FILES[3]!.ref)], memories: [MEMORIES.memories[0]!] };
export const task = (extra: Partial<Task> = {}): Task => ({
  id: "task-1", name: "Morning news", prompt: "What happened overnight?", timing: { kind: "cron", at: null, cron: "0 7 * * 1-5", interval_minutes: null, time_zone: Intl.DateTimeFormat().resolvedOptions().timeZone },
  selection: null, web_search: true, mode: "chat", project_id: null, same_chat: false, enabled: true, next_at: "2027-01-04T06:00:00.000Z", last_at: "2027-01-01T06:00:00.000Z", conversation_id: CHAT_ID, created_at: ago(9), ...extra,
});

export const agentMessage = (id: string, parent: string | null, text: string, from: Partial<AgentRef> = {}): Message => ({
  id, parent_id: parent, role: "agent", created_at: ago(0), status: "complete", parts: [{ type: "text", text }], files: [], selection: null, usage: null, error: null, source: null, siblings: [id],
  from: { address: "agent:sabina", name: "Sabina", engine: "claude", kind: "reply", status: null, ...from },
});
export const action = (extra: Partial<Action> = {}): Action => ({
  id: "act-1", kind: "request_work", title: "Give Sabina a task", detail: [{ label: "Agent", value: "Sabina" }, { label: "Host", value: "web01.example.org" }],
  text: "Check why the backup on web01 failed last night and report the cause.", confirm: "Send task", state: "pending", result: null, ...extra,
});

export const TAKERS = {
  agents: [
    { id: "aaaaaaaa-0000-4000-8000-000000000001", name: "Sabina", engine: "claude", host: "web01.example.org", presence: "listening", task: "Watching the nightly backup", directory: "/srv/shop" },
    { id: "aaaaaaaa-0000-4000-8000-000000000002", name: "Theo", engine: "codex", host: "build.example.org", presence: "offline", task: null, directory: null },
  ],
  hosts: [
    { id: 1, name: "web01.example.org", engines: ["claude", "codex"], directory: "/home/deploy", recent: ["/srv/shop", "/srv/shop/worktrees/a-rather-long-branch-name-that-has-to-wrap-somewhere"] },
    { id: 2, name: "build.example.org", engines: ["grok"], directory: null, recent: [] },
  ],
};

export function chatFixture(pathname: string): unknown {
  if (pathname === "/admin/chat/status") return STATUS;
  if (pathname === "/admin/chat/conversations") return { conversations: LIST, next_cursor: null };
  if (pathname === `/admin/chat/conversations/${CHAT_ID}`) return DETAIL;
  if (pathname === "/admin/chat/memories") return MEMORIES;
  if (pathname === "/admin/chat/recaps") return RECAPS;
  if (pathname === "/admin/chat/projects") return { projects: [PROJECT], can_connect: true };
  if (pathname === `/admin/chat/projects/${PROJECT.id}`) return PROJECT_DETAIL;
  if (pathname === "/admin/chat/tasks") return { tasks: [task()] };
  if (pathname === "/admin/chat/settings") return SETTINGS;
  return undefined;
}

export const sse = (events: Array<[number, string, unknown]>) => events.map(([id, event, data]) => `id: ${id}\nevent: ${event}\ndata: ${JSON.stringify(data)}\n\n`).join("");

export interface ChatServer {
  status: ChatStatus;
  details: Record<string, ConversationDetail>;
  /** Every version's content of each document, oldest first. */
  documents: Record<string, { doc: ChatDocument; contents: string[] }>;
  /** Every change the page asked for, in order. */
  calls: Array<{ method: string; path: string; body: any }>;
  /** `Last-Event-ID` of every request for a live answer. */
  streams: Array<string | null>;
  projects: ProjectDetail[];
  tasks: Task[];
  search: { results: MessageHit[]; complete: boolean };
  /** Keys the server has from an earlier import, and what was sent now. */
  known: string[];
  imported: ImportedConversation[];
  timeZone: string | null;
  recaps: typeof RECAPS.recaps;
  credit: Pick<ChatModule, "credit" | "credit_state" | "credit_renews_at">;
  /** What deciding a card ends in; `failed` for a card the server could not carry out. */
  outcome: "done" | "failed";
  /** Refuses the next handover with this code and message. */
  refuse?: [string, string];
  /** Answers the next (or the waiting) request for the live answer with these events. */
  feed: (body: string) => Promise<void>;
  /** Forgets the requests of a page that is about to be left, so `feed` cannot answer one nobody reads. */
  leave: () => void;
}

export async function chatServer(page: Page, initial: { details?: Record<string, ConversationDetail>; status?: ChatStatus; documents?: ChatDocument[] } = {}): Promise<ChatServer> {
  const waiting: Route[] = [];
  const ready: string[] = [];
  const answer = (route: Route, body: string) => route.fulfill({ contentType: "text/event-stream", body }).catch(() => {});
  let next = 0;
  const server: ChatServer = {
    status: initial.status ?? STATUS,
    details: structuredClone(initial.details ?? { [CHAT_ID]: DETAIL }),
    calls: [],
    outcome: "done",
    projects: [structuredClone(PROJECT_DETAIL)],
    tasks: [task()],
    search: { results: [], complete: true },
    known: [],
    imported: [],
    timeZone: SETTINGS.time_zone,
    recaps: structuredClone(RECAPS.recaps),
    credit: { credit: false, credit_state: "none", credit_renews_at: null },
    documents: Object.fromEntries((initial.documents ?? []).map((doc) => [doc.id, { doc: structuredClone(doc), contents: doc.versions.map((v) => (v.version === doc.version ? doc.content : `${doc.content}\n(version ${v.version})`)) }])),
    streams: [],
    leave: () => { waiting.length = 0; },
    async feed(body) {
      // Like the server: what `done` carries is stored before anyone reads the conversation again.
      const done = /event: done\ndata: (.*)/.exec(body);
      if (done) {
        const message = JSON.parse(done[1]!).message as Message;
        const detail = Object.values(server.details).find((d) => d.run);
        if (detail) {
          detail.messages = detail.messages.map((m) => (m.id === detail.run!.message_id ? { ...message, id: m.id, parent_id: m.parent_id, siblings: m.siblings } : m));
          detail.run = null;
        }
      }
      const route = waiting.shift();
      if (route) await answer(route, body);
      else ready.push(body);
    },
  };
  await page.route("**/admin/chat/runs/*/events", async (route) => {
    server.streams.push(route.request().headers()["last-event-id"] ?? null);
    const body = ready.shift();
    if (body !== undefined) await answer(route, body);
    else waiting.push(route);
  });
  const PNG = readFileSync("static/chat-icon-180.png");
  // The isolated preview is a navigation of the frame, not an API read.
  await page.route("**/admin/chat/documents/*/view*", (route) => route.fulfill({ contentType: "text/html", headers: { "content-security-policy": "sandbox allow-scripts; default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'", "connection-allowlist": "()" }, body: "<!doctype html><html><body style='font-family:sans-serif'><h1>Preview runs</h1><button onclick=\"this.textContent='clicked'\">Press</button></body></html>" }));
  await page.route("**/admin/chat/files/*/pages/*", (route) => route.fulfill({ contentType: "image/png", body: PNG }));
  await page.route("**/admin/chat/files/*", (route) => (route.request().method() === "DELETE" ? route.fallback() : route.fulfill({ contentType: "image/png", body: PNG })));
  await page.route("**/admin/chat/conversations/*/export*", (route) => route.fulfill({ contentType: "text/markdown", body: "# Export\n" }));
  await page.route(/\/admin\/chat\/(?!runs\/[^/]+\/events)[^?]*(\?.*)?$/, async (route) => {
    const request = route.request();
    if (!request.headers().accept?.includes("application/json")) return route.fallback();
    const url = new URL(request.url());
    const path = url.pathname.replace("/admin/chat", "");
    const method = request.method();
    const ok = (data: unknown, status = 200) => route.fulfill({ status, contentType: "application/json", body: JSON.stringify(data) });
    const fail = (status: number, code: string, message: string) => ok({ status: "error", code, message }, status);
    let body: any;
    try { body = request.postDataJSON(); } catch { body = undefined; }
    if (method !== "GET") server.calls.push({ method, path, body });
    if (path === "/status") return ok(server.status);
    if (path === "/module") {
      if (body?.credit !== undefined) server.credit.credit = body.credit;
      return ok({ enabled: true, voice: body?.voice ?? server.status.voice.state !== "off", ...server.credit });
    }
    if (path === "/voice/prepare") {
      server.status = { ...server.status, voice: { ...server.status.voice, state: "downloading", done: server.status.voice.bytes / 4, error: null } };
      return ok(server.status.voice);
    }
    if (path === "/search") return ok(server.search);
    if (path === "/import/known") return ok({ keys: body.keys.filter((key: string) => server.known.includes(key)) });
    if (path === "/import") {
      server.imported.push(...body.conversations);
      return ok({ imported: body.conversations.length, skipped: 0 });
    }
    if (path === "/projects") {
      if (method === "GET") return ok({ projects: server.projects.map((p) => p.project), can_connect: true });
      const made = { ...PROJECT, id: "88888888-8888-4888-8888-888888888888", name: body.name, instructions: "", instructions_version: "", conversations: 0, files: 0 };
      server.projects.push({ project: made, files: [], memories: [] });
      return ok(made);
    }
    const sharing = /^\/projects\/([^/]+)\/fleet$/.exec(path);
    if (sharing) {
      const { project } = server.projects.find((p) => p.project.id === sharing[1])!;
      project.fleet = method === "DELETE" ? null : { slug: body.slug ?? "home-server", title: body.slug ? "Fleet console" : project.name, state: "connected" };
      return ok({ project, renamed: body?.slug ? [{ from: "cleanup.py", to: "cleanup (chat).py" }] : [] });
    }
    const kept = /^\/documents\/([^/]+)\/project$/.exec(path);
    if (kept) {
      const entry = server.projects[0]!, there = entry.files.find((f) => f.name === "Backup plan.md");
      if (there && body.replaces !== there.id) return ok({ status: "error", code: "chat_project_file_exists", message: "Backup plan.md is in the project already", file: { id: there.id, name: there.name } }, 409);
      entry.files = [...entry.files.filter((f) => f !== there), projectFile(fileRef(`file-${++next}`, "Backup plan.md", "text"))];
      return ok({ name: "Backup plan.md", project_id: entry.project.id, project: entry.project.name });
    }
    const inProject = /^\/projects\/([^/]+)(?:\/files\/([^/]+))?$/.exec(path);
    if (inProject) {
      const entry = server.projects.find((p) => p.project.id === inProject[1]);
      if (!entry) return fail(404, "not_found", "Project not found");
      if (inProject[2]) entry.files = entry.files.filter((f) => f.id !== inProject[2]);
      else if (method === "PATCH") {
        if (body.instructions !== undefined && body.instructions_version !== entry.project.instructions_version) return fail(409, "chat_project_changed", "The instructions have changed meanwhile");
        Object.assign(entry.project, body, body.instructions === undefined ? {} : { instructions_version: `v${++next}` });
      }
      else if (method === "DELETE") server.projects = server.projects.filter((p) => p !== entry);
      return ok(method === "GET" ? entry : entry.project);
    }
    if (path === "/tasks/preview") return body.kind === "cron" && body.cron === "nonsense" ? fail(422, "validation_failed", "Invalid five-field cron expression") : ok({ next: ["2027-01-04T06:00:00.000Z", "2027-01-05T06:00:00.000Z"] });
    if (path === "/tasks") {
      if (method === "GET") return ok({ tasks: server.tasks });
      const made = task({ ...body, id: `task-new-${++next}`, last_at: null, conversation_id: null });
      server.tasks.push(made);
      return ok(made);
    }
    const oneTask = /^\/tasks\/([^/]+)(\/run)?$/.exec(path);
    if (oneTask) {
      if (oneTask[2]) return ok({ conversation_id: CHAT_ID });
      if (method === "DELETE") server.tasks = server.tasks.filter((t) => t.id !== oneTask[1]);
      else server.tasks = server.tasks.map((t) => (t.id === oneTask[1] ? { ...t, ...body } : t));
      return ok({});
    }
    if (path === "/push") return ok({ key: "BEl62iUYgUivxIkv69yViEuiBIa-Ib9-SkvMeAtA3LFgDzkrxZJjSgSnfckjBJuBkr3qBUYIHBQFLXYp5Nksh8U", devices: method === "POST" ? 1 : 0 });
    if (path === "/push/test") return ok({ sent: 1 });
    const preview = /^\/files\/([^/]+)\/preview$/.exec(path);
    if (preview) return ok(FILES.find((f) => f.ref.id === preview[1])?.preview ?? { type: "none" });
    const document = /^\/documents\/([^/]+)$/.exec(path);
    if (document) {
      const entry = server.documents[document[1]!];
      if (!entry) return fail(404, "not_found", "Not found");
      if (method === "PUT") {
        if (body.base_version !== entry.contents.length) return fail(409, "chat_document_changed", "The document changed");
        entry.contents.push(body.content);
        entry.doc = { ...entry.doc, version: entry.contents.length, content: body.content, versions: [...entry.doc.versions, { version: entry.contents.length, by: "user", created_at: new Date().toISOString() }] };
        for (const detail of Object.values(server.details)) detail.documents = detail.documents.map((d) => (d.id === entry.doc.id ? refOf(entry.doc) : d));
        return ok(entry.doc);
      }
      const version = Number(url.searchParams.get("version")) || entry.contents.length;
      return ok({ ...entry.doc, version, content: entry.contents[version - 1] });
    }
    if (path === "/conversations" && method === "GET") {
      const query = url.searchParams.get("query")?.toLowerCase() ?? "";
      const archived = url.searchParams.get("archived") === "1";
      const known = Object.values(server.details).map((d) => d.conversation);
      const project = url.searchParams.get("project");
      return ok({ conversations: known.filter((c) => c.archived === archived && !c.temporary_until && (!project || c.project_id === project) && c.title.toLowerCase().includes(query)), next_cursor: null });
    }
    if (path === "/conversations") {
      server.details[body.id] ??= { conversation: conversation(body.id, "", { selection: body.selection ?? null, project_id: body.project_id ?? null, temporary_until: body.temporary ? "2027-01-02T12:00:00.000Z" : null, fleet_admin: body.fleet_admin ?? false, memory_off: body.memory_off ?? false }), messages: [], run: null, documents: [] };
      return ok(server.details[body.id].conversation);
    }
    if (path === "/agents") return ok(TAKERS);
    const handover = /^\/documents\/([^/]+)\/handover$/.exec(path);
    if (handover) {
      if (server.refuse) { const [code, message] = server.refuse; server.refuse = undefined; return fail(409, code, message); }
      const doc = server.documents[handover[1]!]!.doc;
      const card = action({
        id: body.id, kind: body.to ? "request_work" : "start_agent", title: body.to ? "Give Sabina a task" : "Start an agent on web01.example.org",
        detail: [{ label: "Document", value: `${doc.title}, version ${body.version}` }], text: `${body.task}\n\n${"A long step of the plan.\n".repeat(60)}`,
        confirm: "Send task", state: server.outcome, result: server.outcome === "done" ? "Sabina has the task." : "Sabina is not running any more.",
      });
      const detail = Object.values(server.details).find((d) => d.documents.some((entry) => entry.id === doc.id))!;
      detail.messages.findLast((m) => m.role === "assistant" && m.status === "complete")!.parts.push({ type: "action", action: card });
      return ok(card);
    }
    const decision = /^\/actions\/([^/]+)\/decision$/.exec(path);
    if (decision) {
      for (const detail of Object.values(server.details)) for (const message of detail.messages) for (const part of message.parts) {
        if (part.type !== "action" || part.action.id !== decision[1]) continue;
        // Only the first decision counts.
        if (part.action.state === "pending") {
          part.action.state = body.approve ? server.outcome : "declined";
          part.action.result = !body.approve ? null : server.outcome === "done" ? "Sabina has the task." : "Sabina is not running any more.";
        }
        return ok(part.action);
      }
      return fail(404, "not_found", "Not found");
    }
    const match = /^\/conversations\/([^/]+)(\/.*)?$/.exec(path);
    if (match) {
      const detail = server.details[match[1]];
      if (!detail) return fail(404, "not_found", "Not found");
      const rest = match[2] ?? "";
      if (!rest && method === "GET") return ok(detail);
      if (!rest && method === "PATCH") {
        const { temporary, ...change } = body;
        Object.assign(detail.conversation, change, temporary === false ? { temporary_until: null } : {});
        return ok(detail.conversation);
      }
      if (!rest && method === "DELETE") { delete server.details[match[1]]; return ok({ deleted: true }); }
      const running = (parent: string, selection: Selection) => {
        const run = `run-${++next}`;
        const reply = answerMessage(`a-${next}`, parent, [], { status: "running", selection, usage: null });
        return { run: { id: run, message_id: reply.id, status: "running" as const, started_at: new Date().toISOString() }, reply };
      };
      if (rest === "/messages") {
        // A research answers with its progress first; the test feeds what follows.
        const question = userMessage(`u-${next + 1}`, body.parent_id, body.text, { files: body.files.map((id: string) => ({ id, name: "photo.png", media_type: "image/png", size_bytes: 10, kind: "image" as const })) });
        const replaced = detail.messages.findIndex((m) => m.parent_id === body.parent_id);
        if (replaced >= 0) question.siblings = [detail.messages[replaced].id, question.id];
        const { run, reply } = running(question.id, body.selection);
        detail.messages = [...(replaced >= 0 ? detail.messages.slice(0, replaced) : detail.messages), question, reply];
        detail.run = run;
        detail.conversation.title ||= body.text.slice(0, 40);
        return ok({ message: question, answer: reply, run }, 202);
      }
      const retry = /^\/messages\/([^/]+)\/retry$/.exec(rest);
      if (retry) {
        const index = detail.messages.findIndex((m) => m.id === retry[1]);
        const old = detail.messages[index];
        const { run, reply } = running(old.parent_id!, body.selection);
        reply.siblings = [old.id, reply.id];
        detail.messages = [...detail.messages.slice(0, index), reply];
        detail.run = run;
        return ok({ answer: reply, run }, 202);
      }
      if (rest === "/seen") { detail.conversation.unread = false; return ok({}); }
      if (rest === "/branch") {
        const index = detail.messages.findIndex((m) => m.siblings.includes(body.message_id));
        const current = detail.messages[index];
        const other = userMessage(body.message_id, current.parent_id, "How do I run a backup every night on Linux?", { siblings: current.siblings });
        detail.messages = [...detail.messages.slice(0, index), other, answerMessage(`old-${other.id}`, other.id, [{ type: "text", text: "The first answer." }])];
        return ok(detail);
      }
    }
    if (/^\/runs\/[^/]+\/stop$/.test(path)) return ok({ stopped: true });
    const forProject = path === "/files" ? server.projects.find((p) => p.project.id === url.searchParams.get("project")) : undefined;
    if (forProject) {
      const name = url.searchParams.get("name")!, there = forProject.files.find((f) => f.name === name);
      if (there && url.searchParams.get("replaces") !== there.id) return ok({ status: "error", code: "chat_project_file_exists", message: `${name} is in the project already`, file: { id: there.id, name } }, 409);
      const made = projectFile(fileRef(`file-${++next}`, name, "text", 10, "text/plain"));
      forProject.files = [...forProject.files.filter((f) => f !== there), made];
      return ok(made);
    }
    if (path === "/files" && url.searchParams.get("name")?.endsWith(".zip")) return fail(422, "unsupported_file", "The chat cannot read this kind of file.");
    if (path === "/files") return ok({ id: `file-${++next}`, name: url.searchParams.get("name"), media_type: request.headers()["content-type"], size_bytes: 10, kind: request.headers()["content-type"]?.startsWith("image/") ? "image" : "other" });
    if (path === "/memories" || path.startsWith("/memories/")) return ok(MEMORIES);
    if (path === "/recaps") return ok({ recaps: server.recaps, next_cursor: null });
    if (path.startsWith("/recaps/")) {
      server.recaps = server.recaps.filter((recap) => !path.endsWith(recap.conversation_id));
      return ok({ deleted: true });
    }
    if (path === "/settings") {
      if (method === "PUT") server.timeZone = body.time_zone;
      return ok({ ...SETTINGS, time_zone: server.timeZone });
    }
    return ok({});
  });
  return server;
}
