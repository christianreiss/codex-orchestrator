/** The cards that send work out of a chat, and a document that goes along word for word instead of retold. */
import { ConflictError, ValidationError } from '../../http/errors.js';
import type { ActionDraft } from './actions.js';
import type { FoundAgent, StartHost } from './agents.js';
import type { DocumentView } from './contracts.js';

/** What a message to a running agent holds (`AGENT_MESSAGING_MAX_BODY_BYTES`), without the line the server puts before it. */
const MESSAGE_BYTES = 31_000;
/** What the first prompt of a new agent holds, likewise. */
const PROMPT_CHARS = 95_000;
type Carried = Pick<DocumentView, 'title' | 'version' | 'content'>;

const withDocument = (task: string, document?: Carried): string => (document ? `${task}\n\n--- "${document.title}", version ${document.version}, word for word ---\n\n${document.content}` : task);
const row = (document?: Carried) => (document ? [{ label: 'Document', value: `${document.title}, version ${document.version}` }] : []);

export function workCard(agent: FoundAgent, task: string, document?: Carried): ActionDraft {
  const text = withDocument(task, document);
  if (Buffer.byteLength(text) > MESSAGE_BYTES)
    throw new ConflictError('This is too long for a message to a running agent. A new agent can take it, or hand it over in parts.', 'chat_handover_long');
  return {
    kind: 'request_work', title: `Give ${agent.name} a task`, text, confirm: 'Send task', args: { to: agent.id },
    detail: [
      { label: 'Agent', value: `${agent.name} (${agent.engine})` }, { label: 'Host', value: agent.host }, ...(agent.task ? [{ label: 'Working on', value: agent.task }] : []),
      { label: 'Presence', value: agent.presence }, ...row(document),
    ],
  };
}
export function startCard(host: StartHost, input: { engine: string; title: string; task: string; directory?: string }, document?: Carried): ActionDraft {
  if (!host.engines.includes(input.engine)) throw new ValidationError(`${host.name} can start: ${host.engines.join(', ')}.`);
  const text = withDocument(input.task, document), directory = input.directory ?? host.directory;
  if (text.length > PROMPT_CHARS) throw new ConflictError('This is too long for one task. Hand it over in parts.', 'chat_handover_long');
  return {
    kind: 'start_agent', title: `Start an agent on ${host.name}`, text, confirm: 'Start agent',
    args: { hostId: host.id, engine: input.engine, directory: input.directory ?? null, title: input.title },
    detail: [
      { label: 'Host', value: host.name }, { label: 'Engine', value: input.engine }, { label: 'Title', value: input.title }, ...(directory ? [{ label: 'Directory', value: directory }] : []), ...row(document),
    ],
  };
}
