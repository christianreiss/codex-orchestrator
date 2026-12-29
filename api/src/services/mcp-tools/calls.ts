import { workflowToolSchema } from '../workflow-tool-schemas.js';
import type { ToolDeps } from '../mcp-tools.js';
import { callSayInput, callStartInput } from '../calls/service.js';
import type { RegistrationInput } from './shared.js';

const REQUEST = 'UUID; repeat an uncertain call with the same one, so it happens once.';

/** Phone calls to the operator: `call_*`. Listed only while they are on and a phone can be called. */
export function callTools(deps: Pick<ToolDeps, 'calls'>): RegistrationInput[] {
  const { calls } = deps;
  if (!calls) return [];
  return [
    {
      definition: {
        name: 'call_start',
        description:
          'Ring the operator\'s phone and talk. Only when something burns and waiting does damage: an outage, a maintenance window that is running, a step that cannot be undone and must happen now. Everything else is agent_portal_ask. Read skill://fleet-call first. The phone rings for 45 seconds; `text` is read out when somebody answers, and what the operator says comes back as `heard`. Nobody answers: the server puts your question in the portal, unless another one of yours is open there; `next` says which. At most one call in ten minutes. While `state` is `ringing` or `open`, go on with call_say.',
        inputSchema: described(callStartInput, {
          reason: 'What burns, in one short line. The phone shows it.',
          text: 'What you say first, for the ear: who you are, what happened, one question. Three short sentences at most, in the operator\'s language.',
          request_id: REQUEST,
          wait_seconds: 'How long to wait for an answer (default 25).',
        }),
      },
      handler: (args, host) => calls.start(args, host),
    },
    {
      definition: {
        name: 'call_say',
        description:
          'Go on with your call: say `text` and get back what the operator answers as `heard`. Without `text` you only listen. `wait_seconds` 0 returns at once, for "one moment, I am looking": the line stays open while you work, and what is said meanwhile comes with your next call. `not_heard` is what you said and the operator did not hear, because they spoke over it. `hang_up` ends the call after `text`; it does nothing while there are words you have not read. After three minutes without a call_say the line is cut.',
        inputSchema: described(callSayInput, {
          text: 'Two or three short sentences for the ear: no lists, no code, no paths, one question at a time.',
          hang_up: 'Hang up once this was said.',
          wait_seconds: 'How long to wait for an answer (default 25).',
          request_id: REQUEST,
        }),
      },
      handler: (args, host) => calls.say(args, host),
    },
  ];
}

function described(schema: typeof callStartInput | typeof callSayInput, texts: Record<string, string>): Record<string, unknown> {
  const out = workflowToolSchema(schema) as { properties: Record<string, Record<string, unknown>> };
  return { ...out, properties: Object.fromEntries(Object.entries(out.properties).map(([name, value]) => [name, { ...value, description: texts[name] }])) };
}
